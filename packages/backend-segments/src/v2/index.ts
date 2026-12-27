/**
 * `@edge-search/segments` Format v2 public index class (`SegmentsV2Index<D>`), implementing the full
 * `@edge-search/core` `SearchIndex<D>` contract over immutable 1–2 file R2/CDN segments.
 *
 * @module
 */
import {
  docId,
  resolveSchema,
  SearchError,
  storedPart,
  type Doc,
  type ResolvedSchema,
  type SearchIndex,
  type SearchRequest,
  type SearchResponse,
  type SearchSchema,
  type SortKey,
  type WriteResult,
} from '@edge-search/core';
import type { Compressor } from '../deflate.js';
import {
  appendDeltaV2,
  clearIndexV2,
  compactV2,
  gcV2,
  loadManifestV2,
  type CompactV2Options,
  type CompactV2Result,
  type CompactionPolicyV2,
  type GcV2Options,
  type GcV2Result,
} from './builder.js';
import {
  createDocLoaderV2,
  EngineCacheV2,
  executeSearchV2,
  loadSegmentsV2,
  locateIdsV2,
  type DocumentSourceV2,
  type SearchEngineOptionsV2,
} from './engine.js';
import type { InlineManifestV2 } from './format.js';
import type { KernelV2 } from './kernel.js';
import {
  PageReaderV2,
  SharedPageCacheV2,
  type PageReaderV2Options,
  type PageStatsV2,
  type SegmentStoreV2,
  type StoreStatsV2,
} from './store.js';

export interface SegmentsV2IndexOptions<D extends Doc = Doc> {
  store: SegmentStoreV2;
  name: string;
  schema: SearchSchema<D>;
  /**
   * Supplies document fields that `schema.stored` leaves out, by id: phrase checks, highlights, `hit.doc` and `get` see
   * them. Stored fields win. Keep it in step with the index: re-upsert a document when its text changes.
   */
  documents?: DocumentSourceV2;
  /** Key prefix in the store (default: `name`). */
  prefix?: string;
  /** Primary sort order for segment docIDs `0..N-1` (default: first sortable field DESC, else stamp DESC). */
  primarySort?: readonly SortKey[];
  /** Optional secondary sort orders precomputed as `ord.<key>` permutation tables for O(K) broad sorts. */
  secondaryOrders?: readonly (readonly SortKey[])[];
  /** Auto-inline `.docs` threshold for small delta segments (default 2048 -> 2 R2 PUTs per delta). */
  inlineDocsMaxDocs?: number;
  /** Inline tombstone byte threshold before spilling to `.del` (default 16 KiB). */
  inlineTombstoneMaxBytes?: number;
  /**
   * Bits per document of each new segment's `ids_filter` (default 18: ~0.02 % false positives, 2.25 B/doc; `0` =
   * no filter). ID lookups skip segments whose filter rules an ID out.
   */
  idFilterBitsPerId?: number;
  /** Page reader & cache options (`pageSize`, `budget`, `maxGet`, `coalesceGap`, `shared`, `cache`, `waitUntil`). */
  pages?: PageReaderV2Options;
  /** Isolate-wide shared LRU page cache (created automatically if `pages.shared` is not supplied and `sharedCacheBytes !== 0`). */
  sharedCacheBytes?: number;
  /** Isolate-wide parsed Hot Header + dictionary leaf cache. */
  engineCache?: EngineCacheV2;
  /** Manifest cache TTL in ms (default 2,000 ms; set `0` for strict fresh checks on every call). */
  manifestTtlMs?: number;
  /** Matches counted exactly per segment before BMW skips low-scoring blocks (default 50,000). */
  countLimit?: number;
  /** Matches over which text-query facets are counted exactly per segment (default 50,000). */
  facetWindow?: number;
  /** Max prefix completions per query word (default 50). */
  maxPrefixExpansions?: number;
  /** Shortest last word that is prefix-completed (default 3). */
  minPrefixLength?: number;
  /** Optional custom compressor (e.g. Node `zlib.deflateRawSync` for faster offline builds). */
  compress?: Compressor;
  /** Optional custom synchronous kernel (defaults to Pure-JS TypedArray kernel). */
  kernel?: KernelV2;
}

export interface SegmentsV2Stats {
  backend: 'segments-v2';
  name: string;
  version: string;
  generation: number;
  docs: number;
  segments: Array<{
    id: string;
    docs: number;
    deleted: number;
    esegSize: number;
    docsSize: number;
    inlineDocs: boolean;
    hotHeaderLen: number;
  }>;
  totalBytes: number;
  store: StoreStatsV2;
}

function canonicalJson(doc: Doc): string {
  const keys = Object.keys(doc)
    .filter((k) => doc[k] !== undefined)
    .sort();
  const obj: Record<string, unknown> = {};
  for (const k of keys) obj[k] = doc[k];
  return JSON.stringify(obj);
}

/**
 * Format v2 R2/CDN immutable segments index implementing the full `@edge-search/core` `SearchIndex<D>` contract.
 */
export class SegmentsV2Index<D extends Doc = Doc> implements SearchIndex<D> {
  readonly backend = 'segments' as const;
  readonly name: string;
  readonly schema: SearchSchema<D>;
  readonly resolved: ResolvedSchema<D>;
  readonly prefix: string;
  readonly store: SegmentStoreV2;
  readonly sharedCache: SharedPageCacheV2 | undefined;
  readonly engineCache: EngineCacheV2;
  version = '0';
  /** Page statistics from the most recent search call. */
  lastStats: PageStatsV2 | null = null;

  private cachedManifest: { m: InlineManifestV2; etag: string | null; at: number } | null = null;

  constructor(private readonly o: SegmentsV2IndexOptions<D>) {
    this.name = o.name;
    this.schema = o.schema;
    this.resolved = resolveSchema(o.schema);
    this.prefix = o.prefix ?? o.name;
    this.store = o.store;
    this.sharedCache =
      o.pages?.shared ?? (o.sharedCacheBytes === 0 ? undefined : new SharedPageCacheV2(o.sharedCacheBytes ?? 32 << 20));
    this.engineCache = o.engineCache ?? new EngineCacheV2();
  }

  /** Loads `<prefix>/CURRENT` in 1 single store GET (cached for `manifestTtlMs`). */
  async manifest(fresh = false): Promise<InlineManifestV2> {
    const ttl = this.o.manifestTtlMs ?? 2000;
    if (!fresh && ttl > 0 && this.cachedManifest && Date.now() - this.cachedManifest.at < ttl) {
      return this.cachedManifest.m;
    }
    const loaded = await loadManifestV2(this.store, this.prefix, this.name, this.resolved.fingerprint);
    this.cachedManifest = { m: loaded.manifest, etag: loaded.etag, at: Date.now() };
    this.version = String(loaded.manifest.generation);
    return loaded.manifest;
  }

  /** Creates a bounded `PageReaderV2` wired to this index's store and shared cache. */
  createReader(override: PageReaderV2Options = {}): PageReaderV2 {
    return new PageReaderV2(this.store, {
      ...this.o.pages,
      shared: override.shared !== undefined ? override.shared : this.sharedCache,
      namespace: this.o.pages?.namespace ?? this.prefix,
      ...override,
    });
  }

  /** Clears isolate-level manifest, Hot Header, dict-leaf, and page caches (useful for strict cold benchmarks). */
  clearCaches(): void {
    this.cachedManifest = null;
    this.sharedCache?.clear();
    this.engineCache.clear();
  }

  storeStats(): StoreStatsV2 {
    return { ...this.store.stats };
  }

  resetStoreStats(): void {
    this.store.resetStats();
  }

  async count(): Promise<number> {
    return (await this.manifest()).docs;
  }

  async get(ids: readonly string[]): Promise<D[]> {
    return this.load(ids, this.o.documents);
  }

  /** Live documents by id; stored fields only without a `source`. */
  private async load(ids: readonly string[], source?: DocumentSourceV2): Promise<D[]> {
    if (ids.length === 0) return [];
    const m = await this.manifest();
    if (m.segments.length === 0) return [];
    const pages = this.createReader();
    const segs = await loadSegmentsV2(m, this.prefix, pages, this.engineCache);
    const located = await locateIdsV2(segs, ids, pages);
    if (located.size === 0) return [];

    const hits: Array<{ o: number; d: number }> = [];
    for (const [, [o, d]] of located) hits.push({ o, d });
    const docsMap = await createDocLoaderV2(this.resolved, source)(segs, hits, pages);

    const out: D[] = [];
    for (const rawId of ids) {
      const loc = located.get(String(rawId));
      if (!loc) continue;
      const doc = docsMap.get(`${loc[0]}:${loc[1]}`);
      if (doc) out.push(doc as D);
    }
    return out;
  }

  async search(req: SearchRequest = {}): Promise<SearchResponse<D>> {
    const m = await this.manifest();
    const pages = this.createReader();
    this.lastStats = pages.stats;
    const engineOpts: SearchEngineOptionsV2 = {
      countLimit: this.o.countLimit,
      facetWindow: this.o.facetWindow,
      maxPrefixExpansions: this.o.maxPrefixExpansions,
      minPrefixLength: this.o.minPrefixLength,
      kernel: this.o.kernel,
      cache: this.engineCache,
      documents: this.o.documents,
    };
    return executeSearchV2(m, this.prefix, this.resolved, req, pages, engineOpts);
  }

  async upsert(docs: Iterable<D>): Promise<WriteResult> {
    this.assertWritable();
    const list = Array.isArray(docs) ? docs : [...docs];
    if (list.length === 0) return { count: 0 };
    const r = await appendDeltaV2({
      schema: this.resolved,
      store: this.store,
      prefix: this.prefix,
      name: this.name,
      upserts: list,
      primarySort: this.o.primarySort,
      secondaryOrders: this.o.secondaryOrders,
      inlineDocsMaxDocs: this.o.inlineDocsMaxDocs,
      inlineTombstoneMaxBytes: this.o.inlineTombstoneMaxBytes,
      compress: this.o.compress,
      idFilterBitsPerId: this.o.idFilterBitsPerId,
    });
    this.updateCachedManifest(r.manifest);
    return { count: r.upserted };
  }

  /**
   * Upserts only documents whose stored representation actually differs from what the index currently holds,
   * eliminating redundant delta segments & tombstones on unchanged re-crawls.
   */
  async upsertChanged(docs: Iterable<D>): Promise<{ written: number; skipped: number; count: number }> {
    this.assertWritable();
    const list = Array.isArray(docs) ? docs : [...docs];
    if (list.length === 0) return { written: 0, skipped: 0, count: 0 };

    // Deduplicate incoming batch (last wins)
    const byId = new Map<string, D>();
    for (const d of list) byId.set(docId(this.resolved, d), d);
    const ids = [...byId.keys()];

    const existing = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 1000) {
      const got = await this.load(ids.slice(i, i + 1000));
      for (const d of got) existing.set(docId(this.resolved, d), canonicalJson(d));
    }

    const changed: D[] = [];
    for (const [id, d] of byId) {
      const candidate = storedPart(this.resolved, d) as Doc;
      if (existing.get(id) !== canonicalJson(candidate)) changed.push(d);
    }

    if (changed.length > 0) await this.upsert(changed);
    return { written: changed.length, skipped: byId.size - changed.length, count: changed.length };
  }

  async remove(ids: Iterable<string>): Promise<WriteResult> {
    this.assertWritable();
    const list = [...new Set([...ids].map(String))];
    if (list.length === 0) return { count: 0 };
    const r = await appendDeltaV2({
      schema: this.resolved,
      store: this.store,
      prefix: this.prefix,
      name: this.name,
      removes: list,
      inlineTombstoneMaxBytes: this.o.inlineTombstoneMaxBytes,
    });
    this.updateCachedManifest(r.manifest);
    return { count: r.tombstoned };
  }

  /** Resets the index manifest to empty and clears isolate caches. Call `gc()` to delete old segment files. */
  async clear(): Promise<void> {
    this.assertWritable();
    const m = await clearIndexV2(this.store, this.prefix, this.name, this.resolved.fingerprint);
    this.clearCaches();
    this.updateCachedManifest(m);
  }

  /**
   * Merges segments according to tiered compaction policy (or `forceAll: true` into 1 clean base segment).
   * Pass `maxSteps > 1` (and optional `maxWallMs`) to drain multiple compaction groups in one call.
   */
  async compact(
    opts: {
      forceAll?: boolean;
      segmentIds?: readonly string[];
      policy?: CompactionPolicyV2;
      inlineDocs?: boolean;
      /** Max compaction steps to run in this call (default 1; ignored for `forceAll` / `segmentIds`). */
      maxSteps?: number;
      /** Soft wall-clock budget in ms when `maxSteps > 1` (stops starting new steps once reached). */
      maxWallMs?: number;
    } = {},
  ): Promise<CompactV2Result & { steps?: number }> {
    this.assertWritable();
    const cOpts: CompactV2Options = {
      schema: this.resolved,
      store: this.store,
      prefix: this.prefix,
      name: this.name,
      forceAll: opts.forceAll,
      segmentIds: opts.segmentIds,
      policy: opts.policy,
      primarySort: this.o.primarySort,
      secondaryOrders: this.o.secondaryOrders,
      inlineDocs: opts.inlineDocs,
      inlineDocsMaxDocs: this.o.inlineDocsMaxDocs,
      inlineTombstoneMaxBytes: this.o.inlineTombstoneMaxBytes,
      compress: this.o.compress,
      idFilterBitsPerId: this.o.idFilterBitsPerId,
    };
    const maxSteps = opts.forceAll || opts.segmentIds?.length ? 1 : Math.max(1, Math.floor(opts.maxSteps ?? 1));
    if (maxSteps <= 1) {
      const r = await compactV2(cOpts);
      this.updateCachedManifest(r.manifest);
      return r;
    }
    const deadline = opts.maxWallMs ? Date.now() + opts.maxWallMs : Infinity;
    const removed: string[] = [];
    let last: CompactV2Result | null = null;
    let steps = 0;
    for (; steps < maxSteps; steps++) {
      if (steps > 0 && Date.now() >= deadline) break;
      const r = await compactV2(cOpts);
      this.updateCachedManifest(r.manifest);
      last = r;
      if (!r.compacted) break;
      removed.push(...r.removedSegmentIds);
    }
    const manifest = last ? last.manifest : await this.manifest(true);
    return {
      compacted: removed.length > 0,
      manifest,
      segment: last?.segment ?? null,
      removedSegmentIds: removed,
      steps,
    };
  }

  /** Deletes unreferenced old segment files under `<prefix>/seg/`. */
  async gc(opts: Omit<GcV2Options, 'store' | 'prefix' | 'name' | 'fingerprint'> = {}): Promise<GcV2Result> {
    this.assertWritable();
    return gcV2({
      store: this.store,
      prefix: this.prefix,
      name: this.name,
      fingerprint: this.resolved.fingerprint,
      ...opts,
    });
  }

  async stats(): Promise<SegmentsV2Stats> {
    const m = await this.manifest(true);
    let totalBytes = 0;
    const segments = m.segments.map((s) => {
      const sz = s.esegSize + s.docsSize + (s.deletesSize ?? 0);
      totalBytes += sz;
      return {
        id: s.id,
        docs: s.docs,
        deleted: s.deleted,
        esegSize: s.esegSize,
        docsSize: s.docsSize,
        inlineDocs: s.inlineDocs,
        hotHeaderLen: s.hotHeaderLen,
      };
    });
    return {
      backend: 'segments-v2',
      name: this.name,
      version: String(m.generation),
      generation: m.generation,
      docs: m.docs,
      segments,
      totalBytes,
      store: this.storeStats(),
    };
  }

  private assertWritable(): void {
    if (this.store.readOnly) {
      throw new SearchError('invalid_request', `index ${this.name} is read-only`);
    }
  }

  private updateCachedManifest(m: InlineManifestV2): void {
    this.cachedManifest = { m, etag: null, at: Date.now() };
    this.version = String(m.generation);
  }
}

// Re-export v2 building blocks for consumers & worker integration
export * from './format.js';
export * from './inflate.js';
export * from './bp128.js';
export * from './roaring.js';
export * from './dict.js';
export * from './columns.js';
export * from './store.js';
export * from './s3.js';
export * from './builder.js';
export * from './kernel.js';
export * from './engine.js';
export * from './client.js';
export * from './rollup.js';
export * from './blob-pack.js';
export * from './idfilter.js';
