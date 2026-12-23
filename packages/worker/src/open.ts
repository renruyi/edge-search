/**
 * Builds index objects from the worker config and bindings, once per isolate.
 *
 * @module
 */
import {
  DualWriteIndex,
  readNdjsonObject,
  SearchError,
  shardOf,
  type BlobStore,
  type Doc,
  type SearchIndex,
} from '@edge-search/core';
import { HybridIndex, workersAiEmbedder, type AiLike, type VectorStore } from '@edge-search/hybrid';
import { openMemoryIndex } from '@edge-search/memory';
import { ShardedIndex, type Shard } from '@edge-search/sharded';
import { d1Driver, SqliteIndex, type D1Like, type MovePair } from '@edge-search/sqlite';
import type { HybridConfig, IndexConfig, MemoryIndexConfig, SearchWorkerEnv, SegmentsIndexConfig } from './config.js';
import {
  loadDocsV2,
  loadSegmentsV2,
  loadTombstonesV2,
  r2Store,
  r2StoreV2,
  SegmentsIndex,
  SegmentsV2Index,
  SharedPageCache,
  SharedPageCacheV2,
  type CacheLike,
  type CacheLikeV2,
  type R2Like,
  type R2LikeV2,
} from '@edge-search/segments';
import type { SearchShard, ShardSpec } from './shard.js';

/** Format v2 tuning options accepted under `segments` (with `version: 2`) or `backend: 'segments-v2'`. */
export interface SegmentsV2WorkerTuning {
  version?: 2;
  format?: 2;
  pageSize?: number;
  budget?: number;
  maxGet?: number;
  coalesceGap?: number;
  sharedCache?: number;
  cacheApi?: boolean;
  manifestTtlMs?: number;
  countLimit?: number;
  facetWindow?: number;
  maxPrefixExpansions?: number;
  minPrefixLength?: number;
  inlineDocsMaxDocs?: number;
  inlineTombstoneMaxBytes?: number;
  /** Max live docs in a single Worker-side compaction output segment (default 100,000). */
  maxMergeDocs?: number;
}

/** Explicit Format v2 segments config accepted by `openConfigured`. */
export interface SegmentsV2IndexConfig extends Omit<SegmentsIndexConfig, 'backend' | 'segments'> {
  backend: 'segments-v2';
  segments?: SegmentsV2WorkerTuning;
}

/** Union of all worker index configs supported by `openConfigured`. */
export type OpenableIndexConfig = IndexConfig | SegmentsV2IndexConfig;

/** An index plus the admin operations the HTTP API and cron need, whatever the backend. */
export interface OpenedIndex {
  name: string;
  config: OpenableIndexConfig;
  index: SearchIndex<Doc>;
  shardCount: number;
  stats(): Promise<Record<string, unknown>>;
  maintain(what: { terms?: boolean; facets?: boolean }): Promise<unknown>;
  /** Streams every stored document, shard by shard. */
  exportPages(): AsyncGenerator<{ shard: number; docs: Doc[] }>;
  /** One page of stored documents of one shard after position `after` (resumable scans: vector backfill). */
  exportPage(shard: number, after: number, limit: number): Promise<{ docs: Doc[]; next: number | null }>;
  /** The hybrid wrapper (same object as `index`) when the index config has `hybrid`. */
  hybrid?: HybridIndex<Doc>;
  /** Shard moves (D1 indexes with a `move` config). */
  move?: MoveLayout;
}

/** The two layouts of a D1 index being moved, and the copy / prune work between them. */
export interface MoveLayout {
  mode: 'off' | 'dual' | 'new';
  readFrom: 'old' | 'new';
  oldCount: number;
  newCount: number;
  /** The old and the new layout as whole indexes (compare searches). */
  old: SearchIndex<Doc>;
  new: SearchIndex<Doc>;
  /** Each new shard that receives documents, with its source shard (`target mod oldCount`). */
  pairs: Array<{ source: number; target: number; pair: MovePair<Doc> }>;
  /** In-place resharding: old shards that are also new shards, and the documents they keep. */
  prune: Array<{ shard: number; index: SqliteIndex<Doc>; keep: (id: string) => boolean }>;
}

interface DONamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): unknown;
}

const cache = new Map<string, { key: string; opened: OpenedIndex; at: number }>();

function binding<T>(env: SearchWorkerEnv, name: string, what: string): T {
  const b = env[name];
  if (!b) throw new SearchError('backend_error', `missing ${what} binding ${name}`);
  return b as T;
}

/** Drops a cached index (e.g. after a memory snapshot was rebuilt). */
export function forget(name: string): void {
  cache.delete(name);
}

/**
 * Opens (or reuses) an index. Durable Object stubs and D1 sessions belong to the request that created them, so
 * those layouts are rebuilt per call (cheap: no I/O); D1 and memory indexes are kept per isolate.
 */
export async function openConfigured(
  env: SearchWorkerEnv,
  name: string,
  config: OpenableIndexConfig,
): Promise<OpenedIndex> {
  if (config.backend === 'durable-object') return build(env, name, config);
  const key = JSON.stringify(config);
  const hit = cache.get(name);
  const memoryFresh = config.backend !== 'memory' || (hit && Date.now() - hit.at < 10_000);
  if (hit && hit.key === key && memoryFresh && !(config.backend === 'd1' && config.readReplicas)) return hit.opened;
  const opened = await build(env, name, config);
  cache.set(name, { key, opened, at: Date.now() });
  return opened;
}

async function build(env: SearchWorkerEnv, name: string, config: OpenableIndexConfig): Promise<OpenedIndex> {
  const opened = await buildKeyword(env, name, config);
  if (!config.hybrid) return opened;
  const hybrid = hybridIndex(env, opened.index, config.hybrid);
  return { ...opened, index: hybrid, hybrid };
}

/** Wraps a keyword index with the configured vector spaces (Vectorize + Workers AI bindings). */
export function hybridIndex(env: SearchWorkerEnv, keyword: SearchIndex<Doc>, h: HybridConfig): HybridIndex<Doc> {
  return new HybridIndex<Doc>({
    keyword,
    spaces: h.spaces.map((s) => ({
      name: s.name,
      store: binding<VectorStore>(env, s.vectorize, 'Vectorize'),
      embedder: s.ai
        ? workersAiEmbedder(binding<AiLike>(env, s.ai, 'Workers AI'), {
            model: s.model,
            dimensions: s.dimensions,
            queryPrefix: s.queryPrefix,
            documentPrefix: s.documentPrefix,
          })
        : undefined,
      embed: s.embed,
      vectorField: s.vectorField,
      dimensions: s.dimensions,
      weight: s.weight,
      minScore: s.minScore,
      onMissing: s.onMissing,
    })),
    tenant: h.tenant,
    metadata: h.metadata,
    fusion: h.fusion,
    defaultMode: h.defaultMode,
  });
}

async function buildKeyword(env: SearchWorkerEnv, name: string, config: OpenableIndexConfig): Promise<OpenedIndex> {
  if (config.backend === 'd1') {
    const table = config.table ?? name;
    const shardIndex = (b: string, t: string) => {
      let db = binding<D1Like & { withSession?: (c: string) => D1Like }>(env, b, 'D1');
      if (config.readReplicas && db.withSession) db = db.withSession('first-unconstrained') as typeof db;
      return new SqliteIndex<Doc>({ driver: d1Driver(db), name: t, schema: config.schema, ...(config.sqlite ?? {}) });
    };
    const layoutOf = (shards: readonly SearchIndex<Doc>[]): SearchIndex<Doc> =>
      shards.length === 1
        ? shards[0]!
        : new ShardedIndex({ name, schema: config.schema, shards, timeoutMs: config.timeoutMs });
    const oldShards = config.d1.map((b) => shardIndex(b, table));
    let shards = oldShards; // the layout reads come from
    let maintained = oldShards; // every shard written (refreshed by maintain)
    let index = layoutOf(oldShards) as SearchIndex<Doc>;
    let move: MoveLayout | undefined;
    const mv = config.move;
    if (mv) {
      const newTable = mv.table ?? table;
      // a shard on the same binding and table in both layouts is the same index: not copied, not written twice
      const newShards = mv.d1.map((b, j) =>
        b === config.d1[j] && newTable === table ? oldShards[j]! : shardIndex(b, newTable),
      );
      const readFrom = mv.readFrom ?? 'old';
      const N = oldShards.length;
      const M = newShards.length;
      const reading = mv.mode === 'new' || (mv.mode === 'dual' && readFrom === 'new') ? newShards : oldShards;
      shards = reading;
      if (mv.mode === 'new') {
        index = layoutOf(newShards);
        maintained = newShards;
      } else if (mv.mode === 'dual') {
        maintained = [...new Set([...oldShards, ...newShards])];
        index =
          M === N // moving shards: dual-write per moved shard only
            ? layoutOf(
                oldShards.map((s, i) =>
                  newShards[i] === s ? s : new DualWriteIndex({ old: s, new: newShards[i]!, mode: 'dual', readFrom }),
                ),
              )
            : new DualWriteIndex({ old: layoutOf(oldShards), new: layoutOf(newShards), mode: 'dual', readFrom });
      }
      move = {
        mode: mv.mode,
        readFrom,
        oldCount: N,
        newCount: M,
        old: layoutOf(oldShards),
        new: layoutOf(newShards),
        pairs: newShards.flatMap((target, j) => {
          const source = oldShards[j % N]!;
          if (target === source) return [];
          const filter = M === N ? undefined : (id: string) => shardOf(id, M) === j;
          return [{ source: j % N, target: j, pair: { source, target, ...(filter ? { filter } : {}) } }];
        }),
        prune:
          M === N
            ? []
            : oldShards.flatMap((s, i) =>
                newShards[i] === s ? [{ shard: i, index: s, keep: (id: string) => shardOf(id, M) === i }] : [],
              ),
      };
    }
    return {
      name,
      config,
      index,
      shardCount: shards.length,
      ...(move ? { move } : {}),
      async stats() {
        const per = await Promise.all(shards.map((s) => s.stats()));
        const out: Record<string, unknown> = {
          backend: 'd1',
          shards: per,
          docs: per.reduce((a, s) => a + s.docs, 0),
        };
        if (move) out.move = { mode: move.mode, readFrom: move.readFrom, old: move.oldCount, new: move.newCount };
        return out;
      },
      async maintain(what) {
        return Promise.all(
          maintained.map(async (s) => ({
            ...(what.terms ? { terms: await s.refreshTerms() } : {}),
            ...(what.facets ? { facets: await s.refreshStats() } : {}),
          })),
        );
      },
      async *exportPages() {
        for (let i = 0; i < shards.length; i++)
          for await (const docs of shards[i]!.export(1000)) yield { shard: i, docs };
      },
      async exportPage(shard, after, limit) {
        const s = shards[shard];
        if (!s) return { docs: [], next: null };
        const page = await s.exportRows(after, limit);
        return { docs: page.rows.map((x) => JSON.parse(x.body) as Doc), next: page.next };
      },
    };
  }

  if (config.backend === 'durable-object') {
    const ns = binding<DONamespaceLike>(env, config.binding, 'Durable Object namespace');
    const spec: ShardSpec = { name, schema: config.schema, sqlite: config.sqlite };
    const stubs = Array.from(
      { length: config.shards },
      (_, i) => ns.get(ns.idFromName(`${name}:${i}`)) as unknown as Rpc<SearchShard>,
    );
    const shards: Shard<Doc>[] = stubs.map((s) => ({
      search: (req) => s.search(spec, req ?? {}),
      upsert: (docs) => s.upsert(spec, [...docs]),
      remove: (ids) => s.remove(spec, [...ids]),
      get: (ids) => s.get(spec, [...ids]),
      count: () => s.count(spec),
    }));
    const index: SearchIndex<Doc> =
      shards.length === 1
        ? {
            backend: 'sqlite',
            name,
            schema: config.schema,
            version: '0',
            ...shards[0]!,
          }
        : new ShardedIndex({ name, schema: config.schema, shards, timeoutMs: config.timeoutMs });
    return {
      name,
      config,
      index,
      shardCount: shards.length,
      async stats() {
        const per = await Promise.all(stubs.map((s) => s.stats(spec)));
        return { backend: 'durable-object', shards: per, docs: per.reduce((a, s) => a + s.docs, 0) };
      },
      maintain: (what) => Promise.all(stubs.map((s) => s.maintain(spec, what))),
      async *exportPages() {
        for (let i = 0; i < stubs.length; i++) {
          let after: number | null = 0;
          while (after !== null) {
            const page: { docs: Doc[]; next: number | null } = await stubs[i]!.exportPage(spec, after, 1000);
            if (page.docs.length) yield { shard: i, docs: page.docs };
            after = page.next;
          }
        }
      },
      exportPage: (shard, after, limit) =>
        stubs[shard] ? stubs[shard]!.exportPage(spec, after, limit) : Promise.resolve({ docs: [], next: null }),
    };
  }

  if (config.backend === 'segments-v2') return openSegmentsV2(env, name, config);
  if (config.backend === 'segments') {
    const segOpts = config.segments as SegmentsV2WorkerTuning | undefined;
    if (segOpts?.version === 2 || segOpts?.format === 2) return openSegmentsV2(env, name, config);
    return openSegments(env, name, config);
  }
  return openMemory(env, name, config);
}

const sharedPages = new Map<number, SharedPageCache>();
const sharedPagesV2 = new Map<number, SharedPageCacheV2>();

function openSegmentsV2(
  env: SearchWorkerEnv,
  name: string,
  config: SegmentsIndexConfig | SegmentsV2IndexConfig,
): OpenedIndex {
  const o = (config.segments ?? {}) as SegmentsV2WorkerTuning;
  const sharedBytes = o.sharedCache ?? 32 << 20;
  const shared = sharedBytes === 0 ? undefined : (sharedPagesV2.get(sharedBytes) ?? new SharedPageCacheV2(sharedBytes));
  if (shared) sharedPagesV2.set(shared.maxBytes, shared);
  const cache =
    o.cacheApi !== false && typeof caches !== 'undefined'
      ? (caches as unknown as { default: CacheLikeV2 }).default
      : undefined;
  const index = new SegmentsV2Index<Doc>({
    store: r2StoreV2(binding<R2LikeV2>(env, config.bucket, 'R2')),
    name,
    schema: config.schema,
    prefix: config.prefix ?? name,
    pages: {
      pageSize: o.pageSize,
      budget: o.budget,
      maxGet: o.maxGet,
      coalesceGap: o.coalesceGap,
      shared,
      cache,
      namespace: `${config.bucket}/${config.prefix ?? name}`,
    },
    sharedCacheBytes: shared ? undefined : 0,
    manifestTtlMs: o.manifestTtlMs,
    countLimit: o.countLimit,
    facetWindow: o.facetWindow,
    maxPrefixExpansions: o.maxPrefixExpansions,
    minPrefixLength: o.minPrefixLength,
    inlineDocsMaxDocs: o.inlineDocsMaxDocs,
    inlineTombstoneMaxBytes: o.inlineTombstoneMaxBytes,
  });

  const exportSlice = async (after: number, limit: number): Promise<{ docs: Doc[]; next: number | null }> => {
    const m = await index.manifest(true);
    if (m.segments.length === 0 || limit <= 0) return { docs: [], next: null };
    const pages = index.createReader();
    const segs = await loadSegmentsV2(m, index.prefix, pages, index.engineCache);
    const totalLive = segs.reduce((a, s) => a + Math.max(0, s.n - s.entry.deleted), 0);
    if (after >= totalLive) return { docs: [], next: null };

    const batch: Array<{ o: number; d: number }> = [];
    let seen = 0;
    for (let si = 0; si < segs.length && batch.length < limit; si++) {
      const seg = segs[si]!;
      const live = Math.max(0, seg.n - seg.entry.deleted);
      if (seen + live <= after) {
        seen += live;
        continue;
      }
      const deleted = seg.entry.deleted > 0 ? await loadTombstonesV2(index.store, index.prefix, seg.entry) : null;
      for (let d = 0; d < seg.n && batch.length < limit; d++) {
        if (deleted?.has(d)) continue;
        if (seen >= after) batch.push({ o: si, d });
        seen++;
      }
    }
    if (batch.length === 0) return { docs: [], next: null };
    const loaded = await loadDocsV2(segs, batch, pages);
    const docs = batch.map((x) => loaded.get(`${x.o}:${x.d}`)).filter((d): d is Doc => d !== undefined);
    const nextPos = after + batch.length;
    return { docs, next: nextPos < totalLive ? nextPos : null };
  };

  return {
    name,
    config,
    index,
    shardCount: 1,
    async stats() {
      return (await index.stats()) as unknown as Record<string, unknown>;
    },
    async maintain() {
      const compacted = await index.compact({
        maxSteps: 16,
        maxWallMs: 25_000,
        policy: { maxSegmentDocs: o.maxMergeDocs ?? 100_000 },
      });
      return { ...compacted, gc: await index.gc({ minAgeMs: 60_000 }) };
    },
    async *exportPages() {
      let from = 0;
      for (;;) {
        const page = await exportSlice(from, 1000);
        if (page.docs.length) yield { shard: 0, docs: page.docs };
        if (page.next === null) return;
        from = page.next;
      }
    },
    async exportPage(shard, after, limit) {
      return shard === 0 ? exportSlice(after, limit) : { docs: [], next: null };
    },
  };
}

function openSegments(env: SearchWorkerEnv, name: string, config: SegmentsIndexConfig): OpenedIndex {
  const o = config.segments ?? {};
  const shared =
    o.sharedCache === 0
      ? undefined
      : (sharedPages.get(o.sharedCache ?? 16 << 20) ?? new SharedPageCache(o.sharedCache ?? 16 << 20));
  if (shared) sharedPages.set(shared.maxBytes, shared);
  const cache =
    o.cacheApi !== false && typeof caches !== 'undefined'
      ? (caches as unknown as { default: CacheLike }).default
      : undefined;
  const index = new SegmentsIndex<Doc>({
    store: r2Store(binding<R2Like>(env, config.bucket, 'R2')),
    name,
    schema: config.schema,
    prefix: config.prefix ?? name,
    pages: {
      pageSize: o.pageSize,
      budget: o.budget,
      shared,
      cache,
      namespace: `${config.bucket}/${config.prefix ?? name}`,
    },
    window: o.window,
    countLimit: o.countLimit,
    sortScanLimit: o.sortScanLimit,
    rankWindow: o.rankWindow,
    maxWriteDocs: o.maxWriteDocs,
  });
  return {
    name,
    config,
    index,
    shardCount: 1,
    async stats() {
      const m = await index.manifest(true);
      return {
        backend: 'segments',
        version: String(m.generation),
        docs: m.docs,
        segments: m.segments.map((x) => ({
          id: x.id,
          docs: x.docs,
          deleted: x.deleted,
          bytes: Object.values(x.sizes).reduce((a, b) => a + b, 0),
        })),
      };
    },
    async maintain() {
      const compacted = await index.compact({ maxDocs: o.maxMergeDocs ?? 200_000 });
      return { ...compacted, gc: await index.gc() };
    },
    async *exportPages() {
      let from = 0;
      for (;;) {
        const page = await index.exportPage(from, 1000);
        if (page.docs.length) yield { shard: 0, docs: page.docs };
        if (page.next === null) return;
        from = page.next;
      }
    },
    async exportPage(shard, after, limit) {
      // positions are stamps: `after` is the first stamp of the page
      return shard === 0 ? index.exportPage(after, limit) : { docs: [], next: null };
    },
  };
}

/** Key of the pointer object naming the current snapshot version of a memory index. */
export const currentKey = (name: string): string => `${name}/CURRENT`;

async function openMemory(env: SearchWorkerEnv, name: string, config: MemoryIndexConfig): Promise<OpenedIndex> {
  const bucket = binding<BlobStore>(env, config.bucket, 'R2');
  const ptr = await bucket.get(currentKey(name));
  const version = ptr ? new TextDecoder().decode(await ptr.arrayBuffer()).trim() : 'empty';
  const index = await openMemoryIndex<Doc>(
    { version, store: bucket, load: () => loadSource(bucket, config.source) },
    name,
    config.schema,
  );
  return {
    name,
    config,
    index,
    shardCount: 1,
    async stats() {
      return { backend: 'memory', version, docs: await index.count() };
    },
    async maintain() {
      return { skipped: 'memory indexes have nothing to maintain' };
    },
    async *exportPages() {
      for await (const docs of index.export(1000)) yield { shard: 0, docs };
    },
    async exportPage(shard, after, limit) {
      const docs = shard === 0 ? index.toSnapshot().docs.slice(after, after + limit) : [];
      return { docs, next: docs.length === limit ? after + limit : null };
    },
  };
}

/**
 * Reads every NDJSON (or .ndjson.gz) object under a prefix, in key order, streaming each object (gunzip + line split
 * as bytes arrive): only the parsed documents are held, which the memory index needs anyway.
 */
export async function loadSource(bucket: BlobStore, prefix: string): Promise<Doc[]> {
  if (!bucket.list) throw new SearchError('backend_error', 'memory source needs a listable bucket');
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    keys.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const docs: Doc[] = [];
  for (const key of keys.sort()) {
    if (!/\.ndjson(\.gz)?$/.test(key)) continue;
    for await (const d of readNdjsonObject<Doc>(bucket, key)) docs.push(d);
  }
  return docs;
}

type Rpc<T> = {
  [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never;
};
