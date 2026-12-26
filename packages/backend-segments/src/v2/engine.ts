/**
 * Format v2 Decoupled 3-Phase Query Execution Engine.
 *
 * - **Phase 1 (Parallel Meta & Dict)**: Loads `.eseg` Hot Headers (`[0, hotHeaderLen)`) once per segment into
 *   pinned isolate cache → 1 parallel wave for `dict_leaves` → synchronous binary `TypoVocabV2` correction (0 RTTs).
 * - **Phase 2 (Coalesced Batch Prefetch → 100% Synchronous Kernel)**: Prefetches all needed postings, Roaring
 *   filter bitmaps, and columnar slices in 1 coalesced `PageReaderV2.prefetchMany` wave → runs `KernelV2`
 *   synchronously with ZERO Promises and ZERO per-block allocations (Block-Max WAND, exact bitset facets,
 *   adaptive 100% exact sorts, tight `f32` geo, boost re-scoring on strictly positive BM25 scores).
 * - **Phase 3 (Parallel `.docs` Fetch & Highlight)**: Coalesced `readExactMany` of only the distinct 32-doc
 *   compressed blocks for the final page → inflate, project, highlight, and encode stable stamp cursors.
 *
 * @module
 */
import {
  annotate,
  boostMultiplier,
  checkCollapse,
  checkFacets,
  checkNear,
  checkSort,
  collapseValue,
  coverCells,
  decodeCursor,
  DEFAULT_FACET_LIMIT,
  disjunctiveFields,
  distanceKm,
  docId,
  encodeCursor,
  FIRST_LETTER_MIN_LENGTH,
  idf,
  makeMatcher,
  MAX_COLLAPSE_DEPTH,
  ms,
  normalize,
  normalizeFilters,
  now,
  paging,
  parseQuery,
  project,
  queryKey,
  resolveRanking,
  scaleFacets,
  SearchError,
  surfaceForm,
  textOf,
  topValues,
  typoBudget,
  typoWeight,
  withoutField,
  type Doc,
  type ParsedQuery,
  type ResolvedSchema,
  type SearchHit,
  type SearchRequest,
  type SearchResponse,
  type SortKey,
} from '@edge-search/core';
import { readU32, utf8 } from '../bytes.js';
import {
  decodeEdocHeader,
  decodeFacetValueTablesLazy,
  decodeLazyDocBlockSync,
  decodeOrderTable,
  decodeStringTable,
  GeoColumnView,
  idHashes,
  IdIndexView,
  ID_PAGE_BYTES,
  LazyDocBlock,
  readDocxRange,
  readPackedFacetOrd,
  readWideFacetDoc,
  searchIdPage,
  SortColumnView,
  ZoneMapView,
  type FacetValueTable,
} from './columns.js';
import { SkipTableView } from './bp128.js';
import { DictIndexV2, DictLeafCache, lookupInLeaf, scanLeafPrefix, TypoVocabV2, type DictEntryV2 } from './dict.js';
import {
  delKeyV2,
  docsKeyV2,
  EDOC_HEADER_SIZE,
  esegKeyV2,
  geoTermV2,
  kwTermV2,
  SEC_COL_FACETS,
  SEC_COL_GEO,
  SEC_COL_STAMP,
  SEC_DICT_IDX,
  SEC_DICT_LEAVES,
  SEC_DOCS,
  SEC_DOCX,
  SEC_FV,
  SEC_IDS,
  SEC_IDS_FILTER,
  SEC_IDS_IDX,
  SEC_POST,
  SEC_TYPO,
  SEC_ZONES,
  secColFacet,
  secColFacetMulti,
  secColSort,
  secOrder,
  secSortStrings,
  sortOrderKey,
  STORED_BLOCK_V2,
  TermKind,
  unpackHotHeader,
  type InlineManifestV2,
  type SectionEntry,
  type SegmentManifestEntryV2,
  type SegmentMetaV2,
  type UnpackedHotHeader,
} from './format.js';
import {
  Bp128TermView,
  createJsKernel,
  createKernelScratch,
  makeHitCompare,
  TopKHeap,
  type ClauseV2,
  type KernelHit,
  type KernelScratch,
  type KernelSegmentResult,
  type KernelV2,
  type RangeFilter,
  type SegmentColumnViews,
} from './kernel.js';
import { IdFilterView } from './idfilter.js';
import { RoaringBitmap } from './roaring.js';
import type { ByteRange, PageReaderV2 } from './store.js';

const MAX_DEPTH = 10_000;
const PREFIX_WEIGHT = 0.8;
const SYNONYM_WEIGHT = 0.8;
const MAX_TYPO_CANDIDATES = 24;
/** Terms with postings <= 512 KiB are prefetched in full in 1 coalesced wave; larger lists prefetch skip tables first. */
const FULL_POST_PREFETCH_CAP = 512 << 10;
/**
 * Times the synchronous kernel phase is re-run after fetching ranges it found missing from the page cache (postings
 * evicted under a small page budget, or blocks of very large lists that were not prefetched). After that a query that
 * still misses fails with `too_large` rather than returning incomplete results.
 */
const MAX_MISS_RETRIES = 2;

type CursorStateV2 = {
  s: number;
  v: Array<number | string | null> | null;
  st: number;
  f?: 1;
  t?: number;
  d?: number;
  g?: number;
};

interface ParsedSegmentSharedState {
  typoBuf: Uint8Array | null;
  typoVocab: TypoVocabV2 | null;
  edocDocxOffset: number | null;
  edocDocxLength: number | null;
}

/** Parsed immutable Hot Header metadata cached per segment ID across queries in the same isolate. */
export class ParsedSegmentV2 {
  readonly esegKey: string;
  readonly docsKey: string;
  readonly meta: SegmentMetaV2;
  readonly sections: Map<string, SectionEntry>;
  readonly dictIdx: DictIndexV2;
  readonly zones: ZoneMapView | null;
  readonly facetTables: Map<string, FacetValueTable>;
  /** Hot-Header embedded `docx` block offset table (`Float64Array(blockCount + 1)`), eliminating cold `.docs` header/docx RTTs. */
  readonly hotDocx: Uint8Array | null;
  private readonly shared: ParsedSegmentSharedState;

  constructor(
    readonly entry: SegmentManifestEntryV2,
    readonly prefix: string,
    readonly hot: UnpackedHotHeader,
    existing?: ParsedSegmentV2,
  ) {
    if (existing) {
      this.esegKey = existing.esegKey;
      this.docsKey = existing.docsKey;
      this.meta = existing.meta;
      this.sections = existing.sections;
      this.dictIdx = existing.dictIdx;
      this.zones = existing.zones;
      this.facetTables = existing.facetTables;
      this.hotDocx = existing.hotDocx;
      this.shared = existing.shared;
      return;
    }

    this.esegKey = esegKeyV2(prefix, entry.id);
    this.docsKey = entry.inlineDocs ? this.esegKey : docsKeyV2(prefix, entry.id);
    this.meta = hot.meta;
    this.sections = hot.sections;

    const dictIdxSlice = hot.hotSlice(SEC_DICT_IDX);
    this.dictIdx = dictIdxSlice ? new DictIndexV2(dictIdxSlice) : new DictIndexV2(new Uint8Array(4));

    const zonesSlice = hot.hotSlice(SEC_ZONES);
    this.zones =
      zonesSlice && this.meta.zoneFields.length > 0 ? new ZoneMapView(this.meta.zoneFields, zonesSlice) : null;

    const fvSlice = hot.hotSlice(SEC_FV);
    this.facetTables = fvSlice ? decodeFacetValueTablesLazy(fvSlice) : new Map();

    const docxSlice = hot.hotSlice(SEC_DOCX);
    this.hotDocx = docxSlice && docxSlice.byteLength >= 16 ? docxSlice.slice() : null;

    // Copy hot typo slice only if present in hot header so decoded lazily on first fuzzy miss.
    const typoSlice = hot.hotSlice(SEC_TYPO);
    this.shared = {
      typoBuf: typoSlice ? typoSlice.slice() : null,
      typoVocab: null,
      edocDocxOffset: null,
      edocDocxLength: null,
    };
  }

  /**
   * Returns `this` (0 allocations!) when the manifest entry's tombstone metadata is unchanged, or a lightweight
   * wrapper sharing all parsed Hot Header structures (`dictIdx`, `zones`, `facetTables`, `hotDocx`, `typoVocab`).
   */
  withEntry(entry: SegmentManifestEntryV2): ParsedSegmentV2 {
    if (
      this.entry === entry ||
      (this.entry.deleted === entry.deleted &&
        this.entry.deletesKey === entry.deletesKey &&
        this.entry.deletesSize === entry.deletesSize &&
        this.entry.inlineDeletes === entry.inlineDeletes)
    ) {
      return this;
    }
    return new ParsedSegmentV2(entry, this.prefix, this.hot, this);
  }

  get n(): number {
    return this.meta.docs;
  }

  /** Returns the already-decoded typo vocabulary if warm in RAM (0 decode cost on cold exact queries). */
  getDecodedTypoVocabSync(): TypoVocabV2 | null {
    return this.shared.typoVocab;
  }

  /** Lazily decodes the compact binary typo vocabulary on first fuzzy query (0 ms cost for non-typo queries). */
  getTypoVocabSync(): TypoVocabV2 | null {
    if (this.shared.typoVocab) return this.shared.typoVocab;
    if (!this.shared.typoBuf) return null;
    this.shared.typoVocab = new TypoVocabV2(this.shared.typoBuf);
    this.shared.typoBuf = null;
    return this.shared.typoVocab;
  }

  /** Loads external typo section if it was placed outside the Hot Header (10M+ corpora). */
  async ensureTypoVocab(pages: PageReaderV2): Promise<TypoVocabV2 | null> {
    const existing = this.getTypoVocabSync();
    if (existing) return existing;
    const sec = this.sections.get(SEC_TYPO);
    if (!sec || sec.length === 0) return null;
    const buf = await pages.read(this.esegKey, sec.offset, sec.length);
    this.shared.typoVocab = new TypoVocabV2(buf);
    return this.shared.typoVocab;
  }

  /** Returns byte range of the `docx` offset table inside `this.docsKey` (reading 32B `EDOC2` header once if standalone). */
  async getDocxSection(pages: PageReaderV2): Promise<{ key: string; offset: number; length: number }> {
    if (this.meta.inlineDocs) {
      const sec = this.sections.get(SEC_DOCX);
      if (!sec) throw new SearchError('backend_error', `segment ${this.entry.id} missing inline docx`);
      return { key: this.esegKey, offset: sec.offset, length: sec.length };
    }
    if (this.shared.edocDocxOffset === null || this.shared.edocDocxLength === null) {
      const hdrBuf = await pages.read(this.docsKey, 0, EDOC_HEADER_SIZE);
      const hdr = decodeEdocHeader(hdrBuf, 0);
      this.shared.edocDocxOffset = hdr.docxOffset;
      this.shared.edocDocxLength = hdr.docxLength;
    }
    return { key: this.docsKey, offset: this.shared.edocDocxOffset, length: this.shared.edocDocxLength };
  }

  /** Base offset of the compressed `.docs` blocks inside `this.docsKey`. */
  docsDataBaseOffset(): number {
    if (this.meta.inlineDocs) return this.sections.get(SEC_DOCS)?.offset ?? 0;
    return 0; // Standalone `.docs` offsets in `docx` are already absolute file offsets!
  }
}

/** Isolate-wide cache of parsed Hot Headers + dictionary leaves so warm queries do ZERO header parsing. */
export class EngineCacheV2 {
  readonly segments = new Map<string, ParsedSegmentV2>();
  readonly dictLeaves: DictLeafCache;

  constructor(dictLeafCacheBytes = 4 << 20) {
    this.dictLeaves = new DictLeafCache(dictLeafCacheBytes);
  }

  clear(): void {
    this.segments.clear();
    this.dictLeaves.clear();
  }
}

/**
 * Documents kept outside the index (a database, object storage, an HTTP API), looked up by document id. Lets
 * `schema.stored` leave out long text fields while phrase checks, highlights and `hit.doc` still see them.
 */
export interface DocumentSourceV2 {
  /**
   * Returns the documents for `ids` (distinct, in no particular order), keyed by id. Every id must be present: a
   * missing one fails the call with a `backend_error`.
   */
  get(ids: readonly string[]): Promise<ReadonlyMap<string, Doc>>;
}

export interface SearchEngineOptionsV2 {
  /** Matches counted exactly per segment before BMW skips low-scoring blocks (default 50,000). */
  countLimit?: number;
  /** Matches over which text-query facets are counted exactly per segment (default 50,000). */
  facetWindow?: number;
  /** Max prefix completions per query word (default 50, most frequent first). */
  maxPrefixExpansions?: number;
  /** Shortest last word that is prefix-completed (default 3). */
  minPrefixLength?: number;
  /** Pluggable synchronous kernel (defaults to zero-alloc Pure-JS TypedArray kernel). */
  kernel?: KernelV2;
  /** Isolate-wide parsed segment & dict-leaf cache. */
  cache?: EngineCacheV2;
  /** Supplies document fields that the index doesn't store. */
  documents?: DocumentSourceV2;
}

/** Loads (or returns cached) `ParsedSegmentV2` instances for every segment in `manifest` in 1 parallel wave. */
export async function loadSegmentsV2(
  manifest: InlineManifestV2,
  prefix: string,
  pages: PageReaderV2,
  cache?: EngineCacheV2,
): Promise<ParsedSegmentV2[]> {
  const results = new Array<ParsedSegmentV2>(manifest.segments.length);
  const missing: Array<{ idx: number; entry: SegmentManifestEntryV2; key: string }> = [];

  for (let i = 0; i < manifest.segments.length; i++) {
    const entry = manifest.segments[i]!;
    const ek = esegKeyV2(prefix, entry.id);
    pages.setSize(ek, entry.esegSize);
    if (!entry.inlineDocs && entry.docsSize > 0) pages.setSize(docsKeyV2(prefix, entry.id), entry.docsSize);
    if (entry.deletesKey && entry.deletesSize)
      pages.setSize(delKeyV2(prefix, entry.id, entry.deletesKey), entry.deletesSize);

    const cacheKey = `${prefix}|${entry.id}`;
    const hit = cache?.segments.get(cacheKey);
    if (hit && hit.entry.hotHeaderLen === entry.hotHeaderLen && hit.entry.esegSize === entry.esegSize) {
      // Reuse parsed Hot Header + TypoVocabV2/SymSpell tables directly (0 re-decode, 0 slice copies!).
      const refreshed = hit.withEntry(entry);
      if (refreshed !== hit) cache?.segments.set(cacheKey, refreshed);
      results[i] = refreshed;
    } else {
      missing.push({ idx: i, entry, key: ek });
    }
  }

  if (missing.length > 0) {
    const bufs = await pages.readHotRanges(
      missing.map((m) => ({ key: m.key, offset: 0, length: m.entry.hotHeaderLen })),
      true,
    );
    for (let i = 0; i < missing.length; i++) {
      const m = missing[i]!;
      const hot = unpackHotHeader(bufs[i]!);
      const parsed = new ParsedSegmentV2(m.entry, prefix, hot);
      cache?.segments.set(`${prefix}|${m.entry.id}`, parsed);
      results[m.idx] = parsed;
    }
  }

  return results;
}

/** Decodes tombstones for one segment (cached in bounded `SharedPageCacheV2`; 0 R2 reads when inline in manifest!). */
function decodeDeletesSync(
  seg: ParsedSegmentV2,
  pages: PageReaderV2,
  tryRead: (key: string, offset: number, length: number) => Uint8Array | null,
): RoaringBitmap | null {
  const e = seg.entry;
  if (e.deleted === 0) return null;
  if (e.inlineDeletes && e.inlineDeletes.length > 0) {
    const ck = `${seg.esegKey}#del:in:${e.deleted}:${e.inlineDeletes[0]}:${e.inlineDeletes[e.inlineDeletes.length - 1]}`;
    const cached = pages.getDecoded<RoaringBitmap>(ck);
    if (cached) return cached;
    const bm = RoaringBitmap.fromSorted(e.inlineDeletes);
    pages.setDecoded(ck, bm, Math.max(128, e.inlineDeletes.length * 4));
    return bm;
  }
  if (e.deletesKey && e.deletesSize) {
    const ck = `${seg.esegKey}#del:${e.deletesKey}`;
    const cached = pages.getDecoded<RoaringBitmap>(ck);
    if (cached) return cached;
    const key = delKeyV2(seg.prefix, e.id, e.deletesKey);
    const buf = tryRead(key, 0, e.deletesSize);
    if (!buf || buf.byteLength === 0) return null;
    // Detect Roaring header vs raw sorted u32 array: external `.del` uses RoaringBitmap.encode()!
    const bm = RoaringBitmap.decode(buf, 0);
    pages.setDecoded(ck, bm, Math.max(256, e.deletesSize * 2));
    return bm;
  }
  return null;
}

/** Checks if `sort` matches `primarySort` exactly (meaning docIDs `0..n-1` are ALREADY in sort order!). */
function matchesPrimarySort(sort: readonly SortKey[], primarySort: readonly SortKey[]): boolean {
  if (sort.length === 0 || sort.length > primarySort.length) return false;
  for (let i = 0; i < sort.length; i++) {
    if (sort[i]!.field !== primarySort[i]!.field || sort[i]!.dir !== primarySort[i]!.dir) return false;
  }
  return true;
}

/** Looks up multiple terms across multiple segments in ONE coalesced parallel wave (optionally coalescing extra column/prefix ranges). */
async function lookupTermsBatch(
  segs: readonly ParsedSegmentV2[],
  terms: readonly string[],
  pages: PageReaderV2,
  leafCache: DictLeafCache | undefined,
  entries: Map<ParsedSegmentV2, Map<string, DictEntryV2 | null>>,
  globalDf: Map<string, number>,
  extraRanges: readonly ByteRange[] = [],
): Promise<void> {
  const unique = [...new Set(terms)];
  if ((unique.length === 0 && extraRanges.length === 0) || segs.length === 0) return;

  const utf8Map = new Map<string, Uint8Array>();
  for (const t of unique) utf8Map.set(t, utf8(t));

  // Plan exact leaf byte ranges across all segments
  const toFetch: ByteRange[] = extraRanges.length > 0 ? [...extraRanges] : [];
  const plan: Array<{
    seg: ParsedSegmentV2;
    term: string;
    termUtf8: Uint8Array;
    li: number;
    leafKey: string;
    absOff: number;
    len: number;
  }> = [];

  for (const seg of segs) {
    let map = entries.get(seg);
    if (!map) entries.set(seg, (map = new Map()));
    const leavesSec = seg.sections.get(SEC_DICT_LEAVES);
    if (!leavesSec || seg.dictIdx.leafCount === 0) {
      for (const t of unique) if (!map.has(t)) map.set(t, null);
      continue;
    }
    const queuedLeaf = new Set<number>();
    for (const t of unique) {
      if (map.has(t)) continue;
      const tb = utf8Map.get(t)!;
      const li = seg.dictIdx.leafFor(tb);
      if (li < 0) {
        map.set(t, null);
        continue;
      }
      const absOff = leavesSec.offset + seg.dictIdx.offsets[li]!;
      const len = seg.dictIdx.lengths[li]!;
      const leafKey = `${seg.esegKey}#dl:${li}`;
      plan.push({ seg, term: t, termUtf8: tb, li, leafKey, absOff, len });
      if (!leafCache?.get(leafKey) && !pages.tryGet(seg.esegKey, absOff, len) && !queuedLeaf.has(li)) {
        queuedLeaf.add(li);
        toFetch.push({ key: seg.esegKey, offset: absOff, length: len });
      }
    }
  }

  if (toFetch.length > 0) await pages.prefetchMany(toFetch);
  if (unique.length === 0) return;

  // Synchronous restart-point binary search directly on UTF-8 bytes
  for (const item of plan) {
    const map = entries.get(item.seg)!;
    let leaf = leafCache?.get(item.leafKey);
    if (!leaf) {
      const raw =
        pages.tryGet(item.seg.esegKey, item.absOff, item.len) ??
        (await pages.read(item.seg.esegKey, item.absOff, item.len));
      leaf = raw;
      leafCache?.set(item.leafKey, raw.slice());
    }
    map.set(item.term, lookupInLeaf(leaf, item.term, item.termUtf8));
  }

  for (const t of unique) {
    let sum = 0;
    for (const seg of segs) sum += entries.get(seg)!.get(t)?.df ?? 0;
    globalDf.set(t, sum);
  }
}

/**
 * Loads stored documents for a list of `(segOrder, localDocId)` hits:
 * - Hits unified bounded decoded-block cache (`pages.getDecoded<LazyDocBlock>`) first (0 I/O, 0 inflate!).
 * - Resolves block offsets synchronously from `seg.hotDocx` (0 RTTs! falls back to `.docs` header only if absent).
 * - Fetches cache-miss compressed blocks via page-aligned `pages.readAlignedMany` (98%+ Cache API & CDN PoP hits!).
 * - Inflates via pure-JS `inflateRawSync` into a `LazyDocBlock` and `JSON.parse`s ONLY the requested doc slot(s)!
 */
export async function loadDocsV2(
  segs: readonly ParsedSegmentV2[],
  hits: ReadonlyArray<{ o: number; d: number }>,
  pages: PageReaderV2,
): Promise<Map<string, Doc>> {
  const out = new Map<string, Doc>();
  if (hits.length === 0) return out;

  // Group hits by segment -> distinct 32-doc blocks, checking bounded decoded cache first!
  const decodedBlocks = new Map<string, LazyDocBlock>();
  const missBySeg = new Map<number, Set<number>>();
  for (const h of hits) {
    const blk = Math.floor(h.d / STORED_BLOCK_V2);
    const dk = `${h.o}:${blk}`;
    if (decodedBlocks.has(dk)) continue;
    const seg = segs[h.o]!;
    const cacheKey = `${seg.docsKey}#lb:${blk}`;
    const cached = pages.getDecoded<LazyDocBlock>(cacheKey);
    if (cached) {
      decodedBlocks.set(dk, cached);
      continue;
    }
    let set = missBySeg.get(h.o);
    if (!set) missBySeg.set(h.o, (set = new Set()));
    set.add(blk);
  }

  if (missBySeg.size > 0) {
    // Step 1: resolve `[start, end]` byte ranges — synchronous via `seg.hotDocx` (0 RTTs!), fallback only if absent
    const blockJobs: Array<{ o: number; blk: number; cacheKey: string; a: number; b: number }> = [];
    const fallbackSegs: number[] = [];
    const fallbackJobs: Array<{ o: number; blk: number; cacheKey: string }> = [];

    for (const [o, blks] of missBySeg) {
      const seg = segs[o]!;
      const hotDocx = seg.hotDocx;
      let segNeedsFallback = false;
      for (const blk of blks) {
        const cacheKey = `${seg.docsKey}#lb:${blk}`;
        if (hotDocx && (blk + 2) * 8 <= hotDocx.byteLength) {
          const [a, b] = readDocxRange(hotDocx, blk);
          blockJobs.push({ o, blk, cacheKey, a, b });
        } else {
          segNeedsFallback = true;
          fallbackJobs.push({ o, blk, cacheKey });
        }
      }
      if (segNeedsFallback) fallbackSegs.push(o);
    }

    if (fallbackJobs.length > 0) {
      const docxSections = new Map<number, { key: string; offset: number; length: number }>();
      await Promise.all(
        fallbackSegs.map(async (o) => {
          docxSections.set(o, await segs[o]!.getDocxSection(pages));
        }),
      );
      const docxRanges: ByteRange[] = fallbackJobs.map((j) => {
        const dsec = docxSections.get(j.o)!;
        return { key: dsec.key, offset: dsec.offset + j.blk * 8, length: 16 };
      });
      const docxBufs = await pages.readMany(docxRanges);
      for (let i = 0; i < fallbackJobs.length; i++) {
        const j = fallbackJobs[i]!;
        const [a, b] = readDocxRange(docxBufs[i]!, 0);
        blockJobs.push({ o: j.o, blk: j.blk, cacheKey: j.cacheKey, a, b });
      }
    }

    // Step 2: fetch all compressed 32-doc blocks in 1 coalesced wave via page-aligned `readAlignedMany`!
    const dataRanges: ByteRange[] = new Array(blockJobs.length);
    for (let i = 0; i < blockJobs.length; i++) {
      const job = blockJobs[i]!;
      const seg = segs[job.o]!;
      const base = seg.docsDataBaseOffset();
      dataRanges[i] = { key: seg.docsKey, offset: base + job.a, length: job.b - job.a };
    }
    const compBlocks = await pages.readAlignedMany(dataRanges);

    // Step 3: inflate via pure-JS `inflateRawSync` into lazy per-doc blocks & cache inside bounded `SharedPageCacheV2`
    for (let i = 0; i < blockJobs.length; i++) {
      const job = blockJobs[i]!;
      const seg = segs[job.o]!;
      const lazy = decodeLazyDocBlockSync(compBlocks[i]!, seg.meta.docSchemaKeys);
      decodedBlocks.set(`${job.o}:${job.blk}`, lazy);
      pages.setDecoded(job.cacheKey, lazy, lazy.byteSize);
    }
  }

  for (const h of hits) {
    const blk = Math.floor(h.d / STORED_BLOCK_V2);
    const lazy = decodedBlocks.get(`${h.o}:${blk}`);
    const doc = lazy?.getDoc(h.d - blk * STORED_BLOCK_V2);
    if (doc) out.set(`${h.o}:${h.d}`, doc);
  }
  return out;
}

/**
 * Returns a `loadDocsV2` that also reads each document from `source`. Stored fields win over the source's, so they agree
 * with the index. Documents are remembered for the loader's lifetime (one call): phrase checks and the result page
 * share them.
 */
export function createDocLoaderV2(schema: ResolvedSchema, source: DocumentSourceV2 | undefined): typeof loadDocsV2 {
  if (!source) return loadDocsV2;
  const seen = new Map<string, Doc>();
  return async (segs, hits, pages) => {
    const out = await loadDocsV2(segs, hits, pages);
    const missing = new Set<string>();
    for (const stored of out.values()) {
      const id = docId(schema, stored);
      if (!seen.has(id)) missing.add(id);
    }
    if (missing.size > 0) {
      const found = await source.get([...missing]);
      for (const id of missing) {
        const doc = found.get(id);
        if (!doc)
          throw new SearchError('backend_error', `the document source returned nothing for id ${JSON.stringify(id)}`);
        seen.set(id, doc);
      }
    }
    for (const [key, stored] of out) out.set(key, { ...seen.get(docId(schema, stored)), ...stored });
    return out;
  };
}

/** Reads global stamps for a list of hits (0 I/O when segment is dense!). */
async function loadStampsV2(
  segs: readonly ParsedSegmentV2[],
  hits: ReadonlyArray<{ o: number; d: number }>,
  pages: PageReaderV2,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const nonDense: Array<{ o: number; d: number; key: string; off: number }> = [];
  for (const h of hits) {
    const seg = segs[h.o]!;
    if (seg.meta.dense) {
      out.set(`${h.o}:${h.d}`, seg.meta.stampMin + (seg.n - 1 - h.d));
    } else {
      const sec = seg.sections.get(SEC_COL_STAMP);
      if (sec) nonDense.push({ o: h.o, d: h.d, key: seg.esegKey, off: sec.offset + h.d * 4 });
      else out.set(`${h.o}:${h.d}`, seg.meta.stampMin + (seg.n - 1 - h.d));
    }
  }
  if (nonDense.length > 0) {
    const bufs = await pages.readMany(nonDense.map((x) => ({ key: x.key, offset: x.off, length: 4 })));
    for (let i = 0; i < nonDense.length; i++) {
      const x = nonDense[i]!;
      out.set(`${x.o}:${x.d}`, segs[x.o]!.meta.stampMin + readU32(bufs[i]!, 0));
    }
  }
  return out;
}

/** Finds live `(segIndex, localDocId)` for document IDs (newest segment shadows older copies; skips tombstones). */
export async function locateIdsV2(
  segs: readonly ParsedSegmentV2[],
  ids: readonly string[],
  pages: PageReaderV2,
): Promise<Map<string, [number, number]>> {
  const out = new Map<string, [number, number]>();
  let remaining = [...new Set(ids.map(String))];
  if (remaining.length === 0 || segs.length === 0) return out;

  // Prefetch external tombstones & ids_idx for all segments in 1 parallel wave
  const preRanges: ByteRange[] = [];
  for (const seg of segs) {
    const idxSec = seg.sections.get(SEC_IDS_IDX);
    if (idxSec && idxSec.length > 0) preRanges.push({ key: seg.esegKey, offset: idxSec.offset, length: idxSec.length });
    const filterSec = seg.sections.get(SEC_IDS_FILTER);
    if (filterSec && filterSec.length > 0)
      preRanges.push({ key: seg.esegKey, offset: filterSec.offset, length: filterSec.length });
    if (seg.entry.deleted > 0 && !seg.entry.inlineDeletes && seg.entry.deletesKey && seg.entry.deletesSize) {
      preRanges.push({
        key: delKeyV2(seg.prefix, seg.entry.id, seg.entry.deletesKey),
        offset: 0,
        length: seg.entry.deletesSize,
      });
    }
  }
  if (preRanges.length > 0) await pages.prefetchMany(preRanges);

  const hashes = new Map<string, [number, number]>();
  for (const id of remaining) hashes.set(id, idHashes(id));

  for (let s = 0; s < segs.length && remaining.length > 0; s++) {
    const seg = segs[s]!;
    const idsSec = seg.sections.get(SEC_IDS);
    const idxSec = seg.sections.get(SEC_IDS_IDX);
    if (!idsSec || !idxSec || seg.n === 0) continue;

    const idxBuf =
      pages.tryGet(seg.esegKey, idxSec.offset, idxSec.length) ??
      (await pages.read(seg.esegKey, idxSec.offset, idxSec.length));
    const idIdx = new IdIndexView(idxBuf);
    // Membership filter (absent in segments written before it existed): IDs it rules out need no `ids` page.
    const filterSec = seg.sections.get(SEC_IDS_FILTER);
    let filter: IdFilterView | null = null;
    if (filterSec && filterSec.length > 0) {
      filter = IdFilterView.open(
        pages.tryGet(seg.esegKey, filterSec.offset, filterSec.length) ??
          (await pages.read(seg.esegKey, filterSec.offset, filterSec.length)),
      );
    }
    const pageJobs = new Map<number, string[]>();
    for (const id of remaining) {
      const [h1, h2] = hashes.get(id)!;
      if (filter && !filter.mayContain(h1, h2)) continue;
      for (const p of idIdx.pagesFor(h1)) {
        let list = pageJobs.get(p);
        if (!list) pageJobs.set(p, (list = []));
        list.push(id);
      }
    }
    const pageNums = [...pageJobs.keys()];
    const pageBufs = await pages.readMany(
      pageNums.map((p) => {
        const start = p * ID_PAGE_BYTES;
        const len = Math.min(idsSec.length - start, ID_PAGE_BYTES);
        return { key: seg.esegKey, offset: idsSec.offset + start, length: len };
      }),
    );

    // The tombstones were prefetched above but may have been evicted by the id pages: read them again if so, rather
    // than treating a miss as "no deletes" (which would resurrect deleted documents).
    const delMisses: ByteRange[] = [];
    const readDel = (key: string, offset: number, length: number): Uint8Array | null => {
      const buf = pages.tryGet(key, offset, length);
      if (!buf) delMisses.push({ key, offset, length });
      return buf;
    };
    let deletes = decodeDeletesSync(seg, pages, readDel);
    const delMiss = delMisses[0];
    if (delMiss) {
      const buf = await pages.read(delMiss.key, delMiss.offset, delMiss.length);
      deletes = decodeDeletesSync(seg, pages, () => buf);
    }
    const foundHere = new Set<string>();
    for (let pi = 0; pi < pageNums.length; pi++) {
      const p = pageNums[pi]!;
      const buf = pageBufs[pi]!;
      for (const id of pageJobs.get(p)!) {
        if (foundHere.has(id)) continue;
        const [h1, h2] = hashes.get(id)!;
        const localDoc = searchIdPage(buf, h1, h2);
        if (localDoc >= 0) {
          foundHere.add(id);
          if (!deletes || !deletes.has(localDoc)) out.set(id, [s, localDoc]);
        }
      }
    }
    if (foundHere.size > 0) remaining = remaining.filter((id) => !foundHere.has(id));
  }

  return out;
}

/** Resolves a cursor's global stamp to processing position `(segOrder, localDoc)` across current segments. */
async function resolveStampPosition(
  segs: readonly ParsedSegmentV2[],
  stamp: number,
  pages: PageReaderV2,
): Promise<{ o: number; d: number }> {
  for (let o = 0; o < segs.length; o++) {
    const seg = segs[o]!;
    if (stamp > seg.meta.stampMax) return { o, d: -0.5 };
    if (stamp >= seg.meta.stampMin) {
      if (seg.meta.dense) {
        const d = seg.n - 1 - (stamp - seg.meta.stampMin);
        return { o, d: Math.max(0, Math.min(seg.n - 1, d)) };
      }
      const sec = seg.sections.get(SEC_COL_STAMP);
      if (sec) {
        const buf = await pages.read(seg.esegKey, sec.offset, sec.length);
        const rel = stamp - seg.meta.stampMin;
        for (let d = 0; d < seg.n; d++) {
          if (readU32(buf, d * 4) === rel) return { o, d };
        }
      }
      return { o, d: seg.n - 0.5 };
    }
  }
  return { o: segs.length, d: -0.5 };
}

/** Builds `did you mean` suggestion string in surface form. */
function buildSuggestion(p: ParsedQuery, corrections: ReadonlyMap<string, string>): string {
  return p.include
    .map((qt) =>
      qt.terms.some((t) => corrections.has(t))
        ? qt.terms.map((t) => (corrections.has(t) ? surfaceForm(normalize(qt.raw), corrections.get(t)!) : t)).join(' ')
        : qt.raw,
    )
    .join(' ');
}

function docHasPhrase(doc: Doc, terms: readonly string[], s: ResolvedSchema): boolean {
  const want = ' ' + terms.join(' ') + ' ';
  for (const f of s.textFields) {
    if ((' ' + s.analyzer.terms(textOf(doc[f])).join(' ') + ' ').includes(want)) return true;
  }
  return false;
}

/** Main Format v2 decoupled 3-phase search execution function. */
export async function executeSearchV2<D extends Doc>(
  manifest: InlineManifestV2,
  prefix: string,
  schema: ResolvedSchema<D>,
  req: SearchRequest,
  pages: PageReaderV2,
  opts: SearchEngineOptionsV2 = {},
): Promise<SearchResponse<D>> {
  const t0 = now();
  const kernel = opts.kernel ?? createJsKernel();
  const filters = normalizeFilters(schema, req.filters);
  const near = checkNear(schema, req.near);
  const sort = checkSort(schema, req.sort, near);
  const facetFields = checkFacets(schema, req.facets);
  const collapse = checkCollapse(schema, req);
  const { limit, page: askedPage } = paging(req);
  const parsed = parseQuery(req.q, schema.analyzer, { prefix: req.prefix });
  const key = queryKey(req);
  const after = req.cursor ? decodeCursor<CursorStateV2>(key, req.cursor) : null;
  const pinned = after?.t ?? Date.now();
  const ranking = resolveRanking(schema, req, pinned);
  const facetLimit = req.facetLimit ?? DEFAULT_FACET_LIMIT;
  const disjunctive = disjunctiveFields(req, facetFields, filters);

  const emptyResp = (): SearchResponse<D> => ({
    hits: [],
    facets: Object.fromEntries(facetFields.map((f) => [f, {}])),
    total: 0,
    totalExact: true,
    facetsExact: true,
    page: 1,
    pages: 1,
    limit,
    cursor: null,
    took: ms(now() - t0),
    version: String(manifest.generation),
    meta: { gets: pages.stats.gets, waves: pages.stats.waves, bytesRead: pages.stats.bytes },
  });

  if (parsed.onlyStopWords || manifest.segments.length === 0) return emptyResp();

  // ---- PHASE 1: Parallel Hot Headers + Dictionary + Sync Typo ------------------------------------------------
  const segs = await loadSegmentsV2(manifest, prefix, pages, opts.cache);
  const hasText = parsed.include.length > 0;
  const rank: 'score' | 'sort' | 'doc' = sort.length > 0 ? 'sort' : hasText ? 'score' : 'doc';
  const boosted = ranking && hasText && sort.length === 0 ? ranking : null;
  const offset = after ? 0 : (askedPage - 1) * limit;
  const hasIncludePhrase = parsed.include.some((t) => t.phrase && t.terms.length > 1);
  const hasExcludePhrase = parsed.exclude.some((t) => t.terms.length > 1);
  let k = boosted ? (after?.d ?? Math.max(boosted.depth, offset + limit + 1)) : offset + limit + 1;
  if (hasIncludePhrase || hasExcludePhrase) k = Math.min(MAX_DEPTH, k * 3 + 50);
  if (collapse) {
    k = Math.max(
      boosted ? k : 0,
      collapse.depth ?? Math.min(MAX_COLLAPSE_DEPTH, Math.max(200, 5 * ((after?.g ?? offset) + limit + 1))),
    );
  }
  if (k > MAX_DEPTH) throw new SearchError('invalid_request', `page × limit is capped at ${MAX_DEPTH}; use cursors`);

  // Collect all initial dictionary terms (text + synonyms + exclusions + keyword filters + geo cells)
  const maxPrefix = opts.maxPrefixExpansions ?? 50;
  const minPrefixLen = opts.minPrefixLength ?? 3;
  const fuzzy = req.fuzzy !== false;

  const firstWave: string[] = [];
  for (const qt of [...parsed.include, ...parsed.exclude]) {
    for (const t of qt.terms) firstWave.push(t, ...schema.analyzer.synonyms(t));
  }
  for (const f of filters) {
    if (f.op !== 'range') for (const v of f.values) firstWave.push(kwTermV2(f.field, v));
  }
  const geoCover = near ? coverCells(near) : null;
  if (geoCover) for (const c of geoCover) firstWave.push(geoTermV2(c));

  // Speculative Wave-1 typo prefetch (0 extra cost on cold exact queries & warm exact words!):
  // Only uses already-decoded TypoVocabV2 instances in RAM so cold exact queries pay ZERO typo-vocab decode CPU;
  // once warm in RAM, any word missing from all vocabs batches its typo candidates directly into Wave 1.
  const speculativeTypoCands = new Map<string, Array<{ term: string; edits: number; df: number; same: boolean }>>();
  if (fuzzy && parsed.include.length > 0 && segs.length > 0) {
    const syncVocabs: TypoVocabV2[] = [];
    let allHotTypo = true;
    for (const seg of segs) {
      const tv = seg.getDecodedTypoVocabSync();
      if (tv) {
        syncVocabs.push(tv);
      } else if (seg.sections.has(SEC_TYPO) && (seg.sections.get(SEC_TYPO)?.length ?? 0) > 0) {
        allHotTypo = false;
        break;
      }
    }
    if (allHotTypo && syncVocabs.length > 0) {
      for (const qt of parsed.include) {
        if (qt.phrase) continue;
        for (const t of qt.terms) {
          if (typoBudget(t.length) <= 0 || speculativeTypoCands.has(t)) continue;
          let exactInVocab = false;
          for (const tv of syncVocabs) {
            if (tv.hasExact(t)) {
              exactInVocab = true;
              break;
            }
          }
          if (exactInVocab) continue;
          const agg = new Map<string, { edits: number; df: number }>();
          for (const tv of syncVocabs) {
            for (const c of tv.candidates(t, { firstLetter: true, maxCandidates: MAX_TYPO_CANDIDATES * 2 })) {
              const cur = agg.get(c.term);
              if (cur) cur.df += c.df;
              else agg.set(c.term, { edits: c.edits, df: c.df });
            }
          }
          const allowCross = t.length >= FIRST_LETTER_MIN_LENGTH;
          let sameBest = Infinity;
          for (const [term, v] of agg) {
            if (term[0] === t[0] && v.edits < sameBest) sameBest = v.edits;
          }
          const cands = [...agg.entries()]
            .map(([term, v]) => ({ term, edits: v.edits, df: v.df, same: term[0] === t[0] }))
            .filter((c) => c.same || (allowCross && c.edits <= sameBest))
            .sort(
              (a, b) =>
                a.edits - b.edits || Number(b.same) - Number(a.same) || b.df - a.df || (a.term < b.term ? -1 : 1),
            )
            .slice(0, MAX_TYPO_CANDIDATES);
          if (cands.length > 0) {
            speculativeTypoCands.set(t, cands);
            for (const c of cands) firstWave.push(c.term);
          }
        }
      }
    }
  }

  // Pre-compute required column, permutation, external tombstone, and prefix-leaf byte ranges right after Wave 1
  // so Wave 2 coalesces dict_leaves + prefix_leaves + ALL needed columns in ONE single parallel prefetch wave!
  const ranges = filters.filter((f): f is RangeFilter => f.op === 'range');
  const needSortFields = new Set<string>();
  for (const r of ranges) needSortFields.add(r.field);
  for (const sk of sort) if (sk.field !== '_distance') needSortFields.add(sk.field);
  if (boosted) for (const bf of boosted.fields) needSortFields.add(bf);

  const reqSortKey = sort.length > 0 ? sortOrderKey(sort) : '';
  const needFacetCols = new Set<string>(facetFields);
  if (collapse) needFacetCols.add(collapse.field);
  /** Facet columns are read only when counts cannot come from the Hot Header (filtered / text / tombstones / collapse). */
  const facetColsNeeded = (seg: ParsedSegmentV2): boolean =>
    needFacetCols.size > 0 &&
    (Boolean(collapse) ||
      hasText ||
      parsed.exclude.length > 0 ||
      filters.length > 0 ||
      Boolean(near) ||
      seg.entry.deleted > 0);

  const wave2Extra: ByteRange[] = [];
  const wave2ColSpans: ByteRange[] = [];
  const bundleColsInCacheApi = pages.hasExternalCache;
  const maxColSpan = Math.min(pages.maxGet, Math.floor(pages.budget / 4));
  const prefixLeafPlans = new Map<
    string,
    Array<{ seg: ParsedSegmentV2; first: number; last: number; base: number; prefUtf8: Uint8Array }>
  >();

  for (let qi = 0; qi < parsed.include.length; qi++) {
    const qt = parsed.include[qi]!;
    if (!qt.prefix || qt.terms.length === 0) continue;
    const t = qt.terms[qt.terms.length - 1]!;
    if (t.length < minPrefixLen || prefixLeafPlans.has(t)) continue;
    const prefUtf8 = utf8(t);
    const list: Array<{ seg: ParsedSegmentV2; first: number; last: number; base: number; prefUtf8: Uint8Array }> = [];
    for (const seg of segs) {
      const leavesSec = seg.sections.get(SEC_DICT_LEAVES);
      const range = leavesSec ? seg.dictIdx.leavesForPrefix(prefUtf8) : null;
      if (!range || !leavesSec) continue;
      list.push({ seg, first: range[0], last: range[1], base: leavesSec.offset, prefUtf8 });
      for (let li = range[0]; li <= range[1]; li++) {
        const lk = `${seg.esegKey}#dl:${li}`;
        const absOff = leavesSec.offset + seg.dictIdx.offsets[li]!;
        const len = seg.dictIdx.lengths[li]!;
        if (!opts.cache?.dictLeaves.get(lk) && !pages.tryGet(seg.esegKey, absOff, len)) {
          wave2Extra.push({ key: seg.esegKey, offset: absOff, length: len });
        }
      }
    }
    prefixLeafPlans.set(t, list);
  }

  for (const seg of segs) {
    // External tombstones if not inline (skip raw prefetch if already cached as decoded RoaringBitmap!)
    if (seg.entry.deleted > 0 && !seg.entry.inlineDeletes && seg.entry.deletesKey && seg.entry.deletesSize) {
      if (!pages.getDecoded(`${seg.esegKey}#del:${seg.entry.deletesKey}`)) {
        const dk = delKeyV2(seg.prefix, seg.entry.id, seg.entry.deletesKey);
        if (!pages.tryGet(dk, 0, seg.entry.deletesSize)) {
          wave2Extra.push({ key: dk, offset: 0, length: seg.entry.deletesSize });
        }
      }
    }

    const segColRanges: ByteRange[] = [];
    const pushColRange = (offset: number, length: number): void => {
      if (length <= 0 || pages.tryGet(seg.esegKey, offset, length)) return;
      if (bundleColsInCacheApi && length <= maxColSpan) {
        segColRanges.push({ key: seg.esegKey, offset, length });
      } else {
        wave2Extra.push({ key: seg.esegKey, offset, length });
      }
    };

    // Facet columns (only when requested AND needed: filtered / text / tombstones / collapse)
    if (facetColsNeeded(seg)) {
      const hasPackedNeed = seg.meta.packedFacets.lanes.some((l) => needFacetCols.has(l.field));
      if (hasPackedNeed && !pages.getDecoded(`${seg.esegKey}#col:facets`)) {
        const sec = seg.sections.get(SEC_COL_FACETS);
        if (sec) pushColRange(sec.offset, sec.length);
      }
      for (const wf of seg.meta.wideFacets) {
        if (!needFacetCols.has(wf.field)) continue;
        if (pages.getDecoded(`${seg.esegKey}#col:wf:${wf.field}`)) continue;
        const csec = seg.sections.get(secColFacet(wf.field));
        if (csec) pushColRange(csec.offset, csec.length);
        const fmsec = seg.sections.get(secColFacetMulti(wf.field));
        if (fmsec) pushColRange(fmsec.offset, fmsec.length);
      }
    }

    // Sortable & boost columns + string tables
    for (const sf of needSortFields) {
      if (pages.getDecoded(`${seg.esegKey}#col:s:${sf}`)) continue;
      const csec = seg.sections.get(secColSort(sf));
      if (csec) pushColRange(csec.offset, csec.length);
      const svsec = seg.sections.get(secSortStrings(sf));
      if (svsec) pushColRange(svsec.offset, svsec.length);
    }

    // Precomputed secondary sort permutation `ord.<key>` if available
    if (reqSortKey && !matchesPrimarySort(sort, seg.meta.primarySort)) {
      if (!pages.getDecoded(`${seg.esegKey}#ord:${reqSortKey}`)) {
        const osec = seg.sections.get(secOrder(reqSortKey));
        if (osec) pushColRange(osec.offset, osec.length);
      }
    }

    // Geo column if `near`
    if (near && seg.meta.hasGeo && !pages.getDecoded(`${seg.esegKey}#col:geo`)) {
      const gsec = seg.sections.get(SEC_COL_GEO);
      if (gsec) pushColRange(gsec.offset, gsec.length);
    }

    // Merge contiguous/nearby column sections per segment into 1 single Cache API entry (cuts ~70 cold IPCs -> ~13!)
    if (segColRanges.length > 0) {
      segColRanges.sort((a, b) => a.offset - b.offset);
      let curStart = segColRanges[0]!.offset;
      let curEnd = curStart + segColRanges[0]!.length;
      const maxGap = Math.min(pages.coalesceGap, 64 << 10);
      for (let ci = 1; ci < segColRanges.length; ci++) {
        const r = segColRanges[ci]!;
        const rEnd = r.offset + r.length;
        const mergedEnd = Math.max(curEnd, rEnd);
        if (r.offset - curEnd <= maxGap && mergedEnd - curStart <= maxColSpan) {
          curEnd = mergedEnd;
        } else {
          wave2ColSpans.push({ key: seg.esegKey, offset: curStart, length: curEnd - curStart });
          curStart = r.offset;
          curEnd = rEnd;
        }
      }
      wave2ColSpans.push({ key: seg.esegKey, offset: curStart, length: curEnd - curStart });
    }
  }

  const dictEntries = new Map<ParsedSegmentV2, Map<string, DictEntryV2 | null>>();
  const globalDf = new Map<string, number>();
  const colSpanMap = new Map<string, Array<{ offset: number; end: number; buf: Uint8Array }>>();
  // WAVE 2: dict_leaves + prefix_leaves + ALL needed column bundles/orders/geo/deletes in ONE parallel wave!
  if (wave2ColSpans.length > 0) {
    const [, colBufs] = await Promise.all([
      lookupTermsBatch(segs, firstWave, pages, opts.cache?.dictLeaves, dictEntries, globalDf, wave2Extra),
      pages.readHotRanges(wave2ColSpans, false),
    ]);
    for (let ci = 0; ci < wave2ColSpans.length; ci++) {
      const sp = wave2ColSpans[ci]!;
      const buf = colBufs[ci]!;
      let arr = colSpanMap.get(sp.key);
      if (!arr) colSpanMap.set(sp.key, (arr = []));
      arr.push({ offset: sp.offset, end: sp.offset + buf.byteLength, buf });
    }
  } else {
    await lookupTermsBatch(segs, firstWave, pages, opts.cache?.dictLeaves, dictEntries, globalDf, wave2Extra);
  }

  // Prefix & Typo expansion (prefix leaves already prefetched in Wave 2 -> 0 extra waves!)
  // Multi-word typo candidate dict lookups are batched into ONE parallel wave instead of 1 wave per typo word.
  const corrections = new Map<string, string>();
  const prefixes: string[] = [];
  const reached = new Set<string>();
  const pendingTerms: Array<{
    qt: number;
    t: string;
    out: Map<string, number>;
    typoCands?: Array<{ term: string; edits: number; df: number; same: boolean }>;
  }> = [];

  // Pre-warm any external (non-Hot-Header) typo vocab sections in 1 parallel wave if any query word needs fuzzy fallback.
  let externalTypoPrefetched = false;
  const ensureAllTypoVocabs = async (): Promise<void> => {
    if (externalTypoPrefetched) return;
    externalTypoPrefetched = true;
    const missingTypoRanges: ByteRange[] = [];
    for (const seg of segs) {
      if (seg.getTypoVocabSync()) continue;
      const sec = seg.sections.get(SEC_TYPO);
      if (sec && sec.length > 0 && !pages.tryGet(seg.esegKey, sec.offset, sec.length)) {
        missingTypoRanges.push({ key: seg.esegKey, offset: sec.offset, length: sec.length });
      }
    }
    if (missingTypoRanges.length > 0) await pages.prefetchMany(missingTypoRanges);
  };

  for (let qi = 0; qi < parsed.include.length; qi++) {
    const qt = parsed.include[qi]!;
    for (let ti = 0; ti < qt.terms.length; ti++) {
      const t = qt.terms[ti]!;
      const out = new Map<string, number>();
      const put = (x: string, w: number) => out.set(x, Math.max(out.get(x) ?? 0, w));
      if (globalDf.get(t)) put(t, 1);
      for (const syn of schema.analyzer.synonyms(t)) {
        if (globalDf.get(syn)) put(syn, SYNONYM_WEIGHT);
      }

      let completions = 0;
      if (qt.prefix && ti === qt.terms.length - 1 && t.length >= minPrefixLen) {
        prefixes.push(t);
        const prefUtf8 = utf8(t);
        const segLeafRanges = prefixLeafPlans.get(t) ?? [];

        const agg = new Map<string, number>();
        for (const sl of segLeafRanges) {
          const m = dictEntries.get(sl.seg)!;
          const found: DictEntryV2[] = [];
          for (let li = sl.first; li <= sl.last; li++) {
            const lk = `${sl.seg.esegKey}#dl:${li}`;
            const absOff = sl.base + sl.seg.dictIdx.offsets[li]!;
            const len = sl.seg.dictIdx.lengths[li]!;
            let leaf = opts.cache?.dictLeaves.get(lk);
            if (!leaf) {
              leaf = pages.tryGet(sl.seg.esegKey, absOff, len) ?? (await pages.read(sl.seg.esegKey, absOff, len));
              opts.cache?.dictLeaves.set(lk, leaf.slice());
            }
            if (scanLeafPrefix(leaf, prefUtf8, found, 4096)) break;
          }
          for (const e of found) {
            m.set(e.term, e);
            agg.set(e.term, (agg.get(e.term) ?? 0) + e.df);
          }
        }
        const ranked = [...agg].filter(([x]) => x !== t).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
        for (const [x, d] of ranked.slice(0, maxPrefix)) {
          globalDf.set(x, d);
          put(x, PREFIX_WEIGHT);
          completions++;
        }
        for (const seg of segs) {
          const m = dictEntries.get(seg)!;
          for (const [x] of ranked.slice(0, maxPrefix)) if (!m.has(x)) m.set(x, null);
        }
      }

      // Synchronous binary typo lookup via SymSpell / char-mask buckets (0 extra RTTs when typo vocab is in Hot Header!)
      const budget = fuzzy && !qt.phrase ? typoBudget(t.length) : 0;
      let typoCands: Array<{ term: string; edits: number; df: number; same: boolean }> | undefined;
      if (budget > 0 && !globalDf.get(t) && completions === 0) {
        const precomputed = speculativeTypoCands.get(t);
        if (precomputed) {
          typoCands = precomputed;
        } else {
          await ensureAllTypoVocabs();
          const agg = new Map<string, { edits: number; df: number }>();
          for (const seg of segs) {
            const tv = seg.getTypoVocabSync() ?? (await seg.ensureTypoVocab(pages));
            if (!tv) continue;
            for (const c of tv.candidates(t, { firstLetter: true, maxCandidates: MAX_TYPO_CANDIDATES * 2 })) {
              const cur = agg.get(c.term);
              if (cur) cur.df += c.df;
              else agg.set(c.term, { edits: c.edits, df: c.df });
            }
          }
          const allowCross = t.length >= FIRST_LETTER_MIN_LENGTH;
          let sameBest = Infinity;
          for (const [term, v] of agg) {
            if (term[0] === t[0] && v.edits < sameBest) sameBest = v.edits;
          }
          const cands = [...agg.entries()]
            .map(([term, v]) => ({ term, edits: v.edits, df: v.df, same: term[0] === t[0] }))
            .filter((c) => c.same || (allowCross && c.edits <= sameBest))
            .sort(
              (a, b) =>
                a.edits - b.edits || Number(b.same) - Number(a.same) || b.df - a.df || (a.term < b.term ? -1 : 1),
            )
            .slice(0, MAX_TYPO_CANDIDATES);
          if (cands.length > 0) typoCands = cands;
        }
      }

      pendingTerms.push({ qt: qi, t, out, typoCands });
    }
  }

  // Batch dict-leaf lookups for ALL typo candidates across all query terms in ONE parallel wave!
  const allTypoCandidateTerms: string[] = [];
  for (const pt of pendingTerms) {
    if (pt.typoCands) for (const c of pt.typoCands) allTypoCandidateTerms.push(c.term);
  }
  if (allTypoCandidateTerms.length > 0) {
    await lookupTermsBatch(segs, allTypoCandidateTerms, pages, opts.cache?.dictLeaves, dictEntries, globalDf);
  }

  const textClauseSpecs: Array<{ qt: number; terms: Array<[string, number]> }> = [];
  for (const pt of pendingTerms) {
    if (pt.typoCands) {
      for (const c of pt.typoCands) {
        if (globalDf.get(c.term)) {
          pt.out.set(c.term, Math.max(pt.out.get(c.term) ?? 0, typoWeight(c.edits)));
        }
      }
      if (pt.typoCands[0] && globalDf.get(pt.typoCands[0].term)) {
        corrections.set(pt.t, pt.typoCands[0].term);
      }
    }
    for (const x of pt.out.keys()) reached.add(x);
    textClauseSpecs.push({ qt: pt.qt, terms: [...pt.out] });
  }

  // ---- PHASE 2: Postings Prefetch (Wave 3) -> 100% Synchronous Kernel ----------------------------------------
  const totalRawDocs = Math.max(
    1,
    segs.reduce((a, s) => a + s.n, 0),
  );

  const batchRanges: ByteRange[] = [];
  const needTermsBySeg = new Map<ParsedSegmentV2, Set<string>>();

  for (const seg of segs) {
    const postSec = seg.sections.get(SEC_POST);
    const segTerms = new Set<string>();
    needTermsBySeg.set(seg, segTerms);

    // Collect all terms to prefetch from `post`
    for (const c of textClauseSpecs) for (const [t] of c.terms) segTerms.add(t);
    for (const ex of parsed.exclude) for (const t of ex.terms) segTerms.add(t);
    for (const f of filters) if (f.op !== 'range') for (const v of f.values) segTerms.add(kwTermV2(f.field, v));
    if (geoCover) for (const c of geoCover) segTerms.add(geoTermV2(c));

    if (postSec) {
      const m = dictEntries.get(seg)!;
      for (const t of segTerms) {
        const e = m.get(t);
        if (!e || e.len === 0) continue;
        // Skip raw page prefetch when keyword/geo bitmap or contiguous text posting is already cached!
        if (e.kind !== TermKind.Bp128Text && pages.getDecoded(`${seg.esegKey}#kw:${t}`)) continue;
        if (
          e.kind === TermKind.Bp128Text &&
          e.len <= FULL_POST_PREFETCH_CAP &&
          pages.getDecoded(`${seg.esegKey}#post:${e.off}`)
        )
          continue;
        // Prefetch full posting list if <= 512 KiB (or Roaring bitmap); else prefetch L0+L1 skip table first!
        if (e.kind === TermKind.RoaringKeyword || e.len <= FULL_POST_PREFETCH_CAP) {
          const absOff = postSec.offset + e.off;
          if (!pages.tryGet(seg.esegKey, absOff, e.len)) {
            batchRanges.push({ key: seg.esegKey, offset: absOff, length: e.len });
          }
        } else {
          const nf = e.kind === TermKind.Bp128Text ? seg.meta.textFields.length : 0;
          const lay = SkipTableView.layout(e.df, nf);
          const absOff = postSec.offset + e.off;
          if (!pages.tryGet(seg.esegKey, absOff, lay.dataRelOffset)) {
            batchRanges.push({ key: seg.esegKey, offset: absOff, length: lay.dataRelOffset });
          }
          // Also prefetch full list if within page budget so synchronous kernel never misses!
          if (e.len <= Math.floor(pages.budget / 4)) {
            const restOff = absOff + lay.dataRelOffset;
            const restLen = e.len - lay.dataRelOffset;
            if (!pages.tryGet(seg.esegKey, restOff, restLen)) {
              batchRanges.push({ key: seg.esegKey, offset: restOff, length: restLen });
            }
          }
        }
      }
    }
  }

  // Execute ONE coalesced parallel postings prefetch wave (skipped completely when no postings needed or all cached!)
  if (batchRanges.length > 0) await pages.prefetchMany(batchRanges);

  // Resolve cursor stamp position if cursor paging
  const afterPos = after ? await resolveStampPosition(segs, after.st, pages) : null;

  // Build synchronous views for every segment — reusing contiguous decoded views from bounded `SharedPageCacheV2`
  // (eliminating multi-page `assembleRange` memcpy & Roaring re-decoding on every warm query!)
  //
  // Every synchronous read the results depend on goes through `tryRead`, which records the ranges that are not
  // resident (evicted under a small page budget, or never prefetched for very large postings). The kernel stops or
  // skips on a miss, so after the synchronous phase the engine fetches the recorded ranges and runs it again; only
  // optional reads (contiguous posting cache, `ord.<key>` tables) use `pages.tryGet` directly.
  const misses: ByteRange[] = [];
  const tryGetAny = (k2: string, off: number, len: number): Uint8Array | null => {
    const spans = colSpanMap.get(k2);
    if (spans) {
      const end = off + len;
      for (let i = 0; i < spans.length; i++) {
        const sp = spans[i]!;
        if (off >= sp.offset && end <= sp.end) {
          return sp.buf.subarray(off - sp.offset, end - sp.offset);
        }
      }
    }
    return pages.tryGet(k2, off, len);
  };
  const tryRead = (k2: string, off: number, len: number): Uint8Array | null => {
    const buf = tryGetAny(k2, off, len);
    if (!buf) misses.push({ key: k2, offset: off, length: len });
    return buf;
  };

  const buildSegViews = (seg: ParsedSegmentV2): SegmentColumnViews => {
    let packedFacets: Uint8Array | null = null;
    const colsNeeded = facetColsNeeded(seg);
    // Unneeded columns (counts come from the Hot Header) were not prefetched: reading them must not count as a miss.
    const facetRead = colsNeeded ? tryRead : tryGetAny;
    if (needFacetCols.size > 0) {
      const pck = `${seg.esegKey}#col:facets`;
      packedFacets = pages.getDecoded<Uint8Array>(pck) ?? null;
      if (!packedFacets && seg.meta.packedFacets.lanes.some((l) => needFacetCols.has(l.field))) {
        const packedSec = seg.sections.get(SEC_COL_FACETS);
        const raw =
          packedSec && packedSec.length > 0 ? facetRead(seg.esegKey, packedSec.offset, packedSec.length) : null;
        if (raw) {
          packedFacets = raw;
          pages.setDecoded(pck, raw, raw.byteLength);
        }
      }
    }

    const wideFacets = new Map<string, { col: DataView; multi: Uint8Array | null }>();
    for (const wf of seg.meta.wideFacets) {
      if (!needFacetCols.has(wf.field)) continue;
      const wck = `${seg.esegKey}#col:wf:${wf.field}`;
      let view = pages.getDecoded<{ col: DataView; multi: Uint8Array | null }>(wck);
      if (!view) {
        const csec = seg.sections.get(secColFacet(wf.field));
        const cbuf = csec ? facetRead(seg.esegKey, csec.offset, csec.length) : null;
        if (!cbuf) continue;
        const fmsec = seg.sections.get(secColFacetMulti(wf.field));
        const fmbuf = fmsec && fmsec.length > 0 ? facetRead(seg.esegKey, fmsec.offset, fmsec.length) : null;
        if (fmsec && fmsec.length > 0 && !fmbuf) continue;
        view = { col: new DataView(cbuf.buffer, cbuf.byteOffset, cbuf.byteLength), multi: fmbuf };
        pages.setDecoded(wck, view, cbuf.byteLength + (fmbuf?.byteLength ?? 0) + 64);
      }
      wideFacets.set(wf.field, view);
    }

    const sortCols = new Map<string, SortColumnView>();
    for (const sf of needSortFields) {
      const sck = `${seg.esegKey}#col:s:${sf}`;
      let view = pages.getDecoded<SortColumnView>(sck);
      if (!view) {
        const sm = seg.meta.sortCols.find((x) => x.field === sf);
        const csec = seg.sections.get(secColSort(sf));
        if (!sm || !csec) continue;
        const cbuf = tryRead(seg.esegKey, csec.offset, csec.length);
        if (!cbuf) continue;
        let strs: string[] | null = null;
        let strBytes = 0;
        if (sm.hasStrings) {
          const svsec = seg.sections.get(secSortStrings(sf));
          const svbuf = svsec ? tryRead(seg.esegKey, svsec.offset, svsec.length) : null;
          if (svbuf) {
            strs = decodeStringTable(svbuf);
            strBytes = svbuf.byteLength * 2;
          } else if (svsec && svsec.length > 0) {
            continue;
          }
        }
        view = new SortColumnView(sm, cbuf, strs);
        pages.setDecoded(sck, view, cbuf.byteLength + strBytes + 128);
      }
      sortCols.set(sf, view);
    }

    let geo: GeoColumnView | null = null;
    if (near && seg.meta.hasGeo) {
      const gck = `${seg.esegKey}#col:geo`;
      geo = pages.getDecoded<GeoColumnView>(gck) ?? null;
      if (!geo) {
        const gsec = seg.sections.get(SEC_COL_GEO);
        const gbuf = gsec ? tryRead(seg.esegKey, gsec.offset, gsec.length) : null;
        if (gbuf) {
          geo = new GeoColumnView(gbuf);
          pages.setDecoded(gck, geo, gbuf.byteLength + 64);
        }
      }
    }

    let orderTable: Uint32Array | null = null;
    const isPrimary = matchesPrimarySort(sort, seg.meta.primarySort);
    if (reqSortKey && !isPrimary) {
      const ock = `${seg.esegKey}#ord:${reqSortKey}`;
      orderTable = pages.getDecoded<Uint32Array>(ock) ?? null;
      if (!orderTable) {
        const osec = seg.sections.get(secOrder(reqSortKey));
        // Optional: without the permutation table the kernel falls back to a bounded heap over the sort column.
        const obuf = osec ? tryGetAny(seg.esegKey, osec.offset, osec.length) : null;
        if (obuf) {
          orderTable = decodeOrderTable(obuf);
          pages.setDecoded(ock, orderTable, orderTable.byteLength);
        }
      }
    }

    return {
      meta: seg.meta,
      packedFacets,
      wideFacets,
      facetTables: seg.facetTables,
      sortCols,
      geo,
      zones: seg.zones,
      orderTable,
      isPrimarySort: isPrimary,
    };
  };

  /** Loads one keyword/geo term as a RoaringBitmap synchronously (cached inside bounded `SharedPageCacheV2`!). */
  const loadKeywordBitmap = (seg: ParsedSegmentV2, term: string, scratch: KernelScratch): RoaringBitmap => {
    const ck = `${seg.esegKey}#kw:${term}`;
    const cached = pages.getDecoded<RoaringBitmap>(ck);
    if (cached) return cached;
    const e = dictEntries.get(seg)?.get(term);
    const postSec = seg.sections.get(SEC_POST);
    if (!e || !postSec || e.len === 0) return RoaringBitmap.EMPTY;
    const absOff = postSec.offset + e.off;
    const missesBefore = misses.length;
    let bm: RoaringBitmap;
    if (e.kind === TermKind.RoaringKeyword) {
      const buf = tryRead(seg.esegKey, absOff, e.len);
      bm = buf ? RoaringBitmap.decode(buf, 0) : RoaringBitmap.EMPTY;
    } else {
      // Sparse BP128 keyword posting -> decode docs into RoaringBitmap
      const view = makeBp128View(seg, e, 0, false);
      const docs: number[] = [];
      for (let b = 0; b < view.nBlocks; b++) {
        if (!view.decodeBlock(b, false, scratch.probeScratch)) break;
        for (let i = 0; i < scratch.probeScratch.count; i++) docs.push(scratch.probeScratch.docs[i]!);
      }
      bm = RoaringBitmap.fromSorted(docs);
    }
    // A bitmap built while part of the posting was missing is wrong: use it for this (discarded) run, never cache it.
    if (misses.length === missesBefore) pages.setDecoded(ck, bm, Math.max(256, e.len * 2));
    return bm;
  };

  /** Creates a synchronous `Bp128TermView` for a text or exclude term (strictly positive IDF + contiguous posting cache!). */
  const makeBp128View = (seg: ParsedSegmentV2, e: DictEntryV2, weight: number, isText: boolean): Bp128TermView => {
    const postSec = seg.sections.get(SEC_POST)!;
    const absOff = postSec.offset + e.off;
    // The on-disk layout (per-field tfn lanes + skip entry size) follows the term kind, not whether the caller scores
    // it: exclusion / phrase-exclusion views of text terms must still decode the text layout (with zero weight).
    const textLayout = e.kind === TermKind.Bp128Text;
    const nf = textLayout ? seg.meta.textFields.length : 0;
    const lay = SkipTableView.layout(e.df, nf);

    // Cache contiguous posting buffer inside bounded `SharedPageCacheV2` for terms <= 512 KiB
    // so hot BP128 decoding avoids per-block `tryGet` Map lookups and cross-page `assembleRange` copies!
    let inlineBuf: Uint8Array | null = null;
    if (e.len > 0 && e.len <= FULL_POST_PREFETCH_CAP) {
      const pck = `${seg.esegKey}#post:${e.off}`;
      inlineBuf = pages.getDecoded<Uint8Array>(pck) ?? null;
      if (!inlineBuf) {
        // Optional fast path: when it misses, the per-block reads below record what is actually needed.
        const raw = pages.tryGet(seg.esegKey, absOff, e.len);
        if (raw) {
          inlineBuf = raw;
          pages.setDecoded(pck, raw, raw.byteLength);
        }
      }
    }

    // A miss inside this list records the rest of the list (capped at a quarter of the page budget per miss), so one
    // refetch usually covers every block the kernel did not get to after stopping at the first missing one.
    const postEnd = absOff + e.len;
    const missCap = Math.max(1, Math.floor(pages.budget / 4));
    const readPost = inlineBuf
      ? tryRead
      : (k2: string, off: number, len: number): Uint8Array | null => {
          const buf = pages.tryGet(k2, off, len);
          if (!buf) misses.push({ key: k2, offset: off, length: Math.max(len, Math.min(postEnd - off, missCap)) });
          return buf;
        };
    const l0 =
      lay.l0Bytes > 0
        ? inlineBuf
          ? inlineBuf.subarray(0, lay.l0Bytes)
          : readPost(seg.esegKey, absOff, lay.l0Bytes)
        : null;
    const l1 =
      lay.l1Bytes > 0
        ? inlineBuf
          ? inlineBuf.subarray(lay.l0Bytes, lay.l0Bytes + lay.l1Bytes)
          : readPost(seg.esegKey, absOff + lay.l0Bytes, lay.l1Bytes)
        : null;
    // Clamp df <= totalRawDocs and floor IDF > 0 so BM25 scores are ALWAYS strictly positive (prevents boost sign-inversion!).
    const gdf = Math.min(totalRawDocs, globalDf.get(e.term) ?? e.df);
    const termMul = isText ? Math.max(1e-6, idf(totalRawDocs, gdf)) * weight : 0;
    return new Bp128TermView(
      seg.esegKey,
      absOff,
      e.len,
      e.df,
      e.maxImpact,
      termMul,
      schema.weights,
      seg.meta.weights,
      textLayout,
      l0,
      l1,
      readPost,
      inlineBuf,
    );
  };

  let segViews: SegmentColumnViews[] = [];
  let segDeletes: Array<RoaringBitmap | null> = [];
  const scratch = createKernelScratch();

  /** Evaluates filter mask + range/geo row filters for segment `si` under an arbitrary filter list `fs`. */
  const evalFiltersForSeg = (si: number, fs: typeof filters): { mask: RoaringBitmap | null; zonesSkipped: number } => {
    const seg = segs[si]!;
    const reqBms: RoaringBitmap[] = [];
    const exBms: RoaringBitmap[] = [];
    for (const f of fs) {
      if (f.op === 'range') continue;
      if (f.op === 'all') {
        for (const v of f.values) reqBms.push(loadKeywordBitmap(seg, kwTermV2(f.field, v), scratch));
      } else if (f.op === 'any') {
        const union = RoaringBitmap.orAll(f.values.map((v) => loadKeywordBitmap(seg, kwTermV2(f.field, v), scratch)));
        reqBms.push(union);
      } else {
        for (const v of f.values) exBms.push(loadKeywordBitmap(seg, kwTermV2(f.field, v), scratch));
      }
    }
    if (near && geoCover) {
      const geoUnion = RoaringBitmap.orAll(geoCover.map((c) => loadKeywordBitmap(seg, geoTermV2(c), scratch)));
      reqBms.push(geoUnion);
    }
    const baseMask = kernel.evalFilterMask(seg.n, reqBms, exBms, segDeletes[si]!);
    const fsRanges = fs.filter((f): f is RangeFilter => f.op === 'range');
    return kernel.applyRowFilters(seg.n, baseMask, fsRanges, near, segViews[si]!);
  };

  /** Runs synchronous search across all segments for given `mode`, `fs`, and `wantedFacets`. */
  const runPass = (
    mode: 'and' | 'or',
    fs: typeof filters,
    wantedFacets: readonly string[],
    passK: number,
    passRank: 'score' | 'sort' | 'doc',
    passAfter: { o: number; d: number; s: number; v: Array<number | string | null> | null } | null,
  ): { top: KernelHit[]; segResults: KernelSegmentResult[]; zonesSkipped: number } => {
    const cmp = makeHitCompare(passRank, sort);
    const top = new TopKHeap(passK, cmp);
    const segResults: KernelSegmentResult[] = new Array(segs.length);
    let zonesSkipped = 0;

    const countLimitPerSeg = Math.max(1000, Math.ceil((opts.countLimit ?? 50_000) / Math.max(1, segs.length)));
    const facetWindowPerSeg = Math.max(1000, Math.ceil((opts.facetWindow ?? 50_000) / Math.max(1, segs.length)));

    for (let si = 0; si < segs.length; si++) {
      const seg = segs[si]!;
      const { mask, zonesSkipped: zs } = evalFiltersForSeg(si, fs);
      zonesSkipped += zs;

      // Exclusions
      const excludeTerms: Bp128TermView[] = [];
      const phraseNot: Bp128TermView[][] = [];
      const segDict = dictEntries.get(seg)!;
      for (const ex of parsed.exclude) {
        if (ex.terms.length === 1) {
          const e = segDict.get(ex.terms[0]!);
          if (e) excludeTerms.push(makeBp128View(seg, e, 0, false));
        } else {
          const grp = ex.terms.map((t) => {
            const e = segDict.get(t);
            return e ? makeBp128View(seg, e, 0, false) : null;
          });
          if (grp.every((x) => x !== null)) phraseNot.push(grp as Bp128TermView[]);
        }
      }

      if (!hasText) {
        let jumpDoc = 0;
        if (passAfter && passRank === 'doc' && !collapse) {
          if (si < passAfter.o) jumpDoc = seg.n;
          else if (si === passAfter.o) jumpDoc = Math.floor(passAfter.d) + 1;
        }
        segResults[si] = kernel.execBrowseOrSort({
          order: si,
          nDocs: seg.n,
          allowMask: mask,
          rank: passRank === 'sort' ? 'sort' : 'doc',
          sort,
          near,
          after: passAfter,
          jumpDoc,
          requestedFacets: wantedFacets,
          excludeTerms,
          phraseNot,
          cols: segViews[si]!,
          top,
          cmp,
          scratch,
        });
      } else {
        const textClauses: ClauseV2[] = textClauseSpecs.map((c) => ({
          parts: c.terms
            .map(([t, w]) => {
              const e = segDict.get(t);
              return e ? makeBp128View(seg, e, w, true) : null;
            })
            .filter((x): x is Bp128TermView => x !== null),
          qt: c.qt,
          scoring: true,
        }));
        segResults[si] = kernel.execTextSearch({
          order: si,
          nDocs: seg.n,
          mode,
          nTerms: parsed.include.length,
          required: mode === 'and' ? textClauses : [],
          optional: mode === 'or' ? textClauses : [],
          excludeTerms,
          phraseNot,
          allowMask: mask,
          rank: passRank === 'sort' ? 'sort' : 'score',
          sort,
          ranges: fs.filter((f): f is RangeFilter => f.op === 'range'),
          near,
          after: passAfter,
          verifyAll: hasIncludePhrase,
          requestedFacets: wantedFacets,
          countLimit: countLimitPerSeg,
          facetWindow: facetWindowPerSeg,
          cols: segViews[si]!,
          top,
          cmp,
          scratch,
        });
      }
    }

    return { top: top.sorted(), segResults, zonesSkipped };
  };

  // Summarize totals & facets across segments
  const summarizeResults = (segRes: readonly KernelSegmentResult[], fields: readonly string[]) => {
    let total = 0;
    let totalExact = true;
    let facetsExact = true;
    const mergedFacets = new Map<string, Map<string, number>>();
    for (const f of fields) mergedFacets.set(f, new Map());

    for (let si = 0; si < segs.length; si++) {
      const r = segRes[si]!;
      const seg = segs[si]!;
      const live = seg.n - seg.entry.deleted;
      let est: number;
      if (r.complete) {
        est = r.counted;
      } else {
        totalExact = false;
        est = Math.max(r.counted, Math.round((r.counted * live) / Math.max(1, r.spanEnd + 1)));
      }
      total += est;
      if (!r.facetsExact) facetsExact = false;
      const factor = r.facetsExact || r.facetCounted === 0 ? 1 : est / r.facetCounted;
      for (const f of fields) {
        const dst = mergedFacets.get(f)!;
        const src = r.facets.get(f);
        if (!src) continue;
        for (const [val, cnt] of src) dst.set(val, (dst.get(val) ?? 0) + cnt * factor);
      }
    }
    const facets: Record<string, Record<string, number>> = {};
    for (const f of fields) {
      const m = mergedFacets.get(f)!;
      const rounded = [...m.entries()].map(([v, c]): [string, number] => [v, Math.max(1, Math.round(c))]);
      facets[f] = topValues(rounded, facetLimit);
    }
    return { total, totalExact, facets: facetsExact ? facets : scaleFacets(facets, 1), facetsExact };
  };

  const passAfter =
    after && afterPos && !boosted && !collapse ? { o: afterPos.o, d: afterPos.d, s: after.s, v: after.v } : null;
  const conjunctiveFacets = facetFields.filter((f) => !disjunctive.includes(f));

  /** The whole synchronous phase: column views, tombstones, main pass (+ OR fallback) and disjunctive facet passes. */
  const runSyncPhase = () => {
    segViews = segs.map(buildSegViews);
    segDeletes = segs.map((seg) => decodeDeletesSync(seg, pages, tryRead));
    let mode: 'and' | 'or' = after?.f ? 'or' : 'and';
    let mainPass = runPass(mode, filters, conjunctiveFacets, k, rank, passAfter);
    if (
      mode === 'and' &&
      parsed.include.length > 1 &&
      mainPass.top.length === 0 &&
      mainPass.segResults.every((r) => r.counted === 0) &&
      !after
    ) {
      mode = 'or';
      mainPass = runPass(mode, filters, conjunctiveFacets, k, rank, passAfter);
    }
    // Disjunctive facets (synchronously over already-prefetched bitmaps & columns!)
    const disjunctiveSummaries = new Map<string, ReturnType<typeof summarizeResults>>();
    for (const df of disjunctive) {
      const relaxed = withoutField(filters, df);
      const dp = runPass(mode, relaxed, [df], 1, hasText ? 'score' : 'doc', null);
      disjunctiveSummaries.set(df, summarizeResults(dp.segResults, [df]));
    }
    return { mode, mainPass, disjunctiveSummaries };
  };

  // Run, and while ranges were missing from the page cache: fetch them and run again. Results of a run with misses
  // are discarded (a missed posting block means missed matches or exclusions), so they are never returned.
  let syncResult = runSyncPhase();
  for (let attempt = 0; misses.length > 0; attempt++) {
    if (attempt >= MAX_MISS_RETRIES) {
      throw new SearchError(
        'too_large',
        `query needs more postings and columns than fit in the page budget (${pages.budget} bytes); ` +
          `${misses.length} ranges were still missing after ${MAX_MISS_RETRIES} refetches`,
      );
    }
    await pages.prefetchMany(misses.splice(0));
    syncResult = runSyncPhase();
  }
  const { mode, mainPass, disjunctiveSummaries } = syncResult;

  const mainSummary = summarizeResults(mainPass.segResults, conjunctiveFacets);
  let total = mainSummary.total;
  let totalExact = mainSummary.totalExact;
  let facetsExact = mainSummary.facetsExact;
  const facets: Record<string, Record<string, number>> = {};

  const disjunctiveResults = new Map<string, Record<string, number>>();
  for (const [df, ds] of disjunctiveSummaries) {
    disjunctiveResults.set(df, ds.facets[df] ?? {});
    if (!ds.facetsExact) facetsExact = false;
  }
  for (const f of facetFields) facets[f] = disjunctiveResults.get(f) ?? mainSummary.facets[f] ?? {};

  const loadDocs = createDocLoaderV2(schema, opts.documents);

  // ---- Phrase Verification (only when multi-term include/exclude phrases exist) ------------------------------
  let top = mainPass.top;
  if (top.some((e) => e.vin || e.vnot)) {
    const verifiedHits: KernelHit[] = [];
    let verified = 0;
    let rejected = 0;
    let checked = 0;
    const want = boosted ? top.length : offset + limit + 1;
    for (let a = 0; a < top.length && verifiedHits.length < want; a += 64) {
      const batch = top.slice(a, a + 64);
      const docs = await loadDocs(segs, batch, pages);
      for (const e of batch) {
        checked++;
        const d = docs.get(`${e.o}:${e.d}`);
        if (!d) continue;
        const ok =
          (!e.vin ||
            parsed.include.every((t) => !t.phrase || t.terms.length < 2 || docHasPhrase(d, t.terms, schema))) &&
          (!e.vnot || !parsed.exclude.some((t) => t.terms.length > 1 && docHasPhrase(d, t.terms, schema)));
        if (ok) {
          verifiedHits.push(e);
          verified++;
        } else rejected++;
      }
    }
    const checkedAll = !after && totalExact && checked >= top.length && total <= top.length;
    top = verifiedHits;
    if (checkedAll) {
      total = verified;
      if (rejected > 0) facetsExact = false;
    } else {
      totalExact = false;
      if (rejected > 0) {
        total = Math.round((total * verified) / Math.max(1, verified + rejected));
        facetsExact = false;
      }
    }
  }

  // ---- Boost Re-Scoring (strictly positive BM25 scores * boostMultiplier!) -----------------------------------
  if (boosted && top.length > 0) {
    const rescored = top.map((e) => {
      const views = segViews[e.o]!;
      const mult = boostMultiplier(boosted, (f) => {
        const v = views.sortCols.get(f)?.getValue(e.d);
        return typeof v === 'number' ? v : null;
      });
      const sc = e.s * mult;
      return { ...e, s: sc === 0 ? 0 : Number(sc.toPrecision(10)) };
    });
    rescored.sort((a, b) => b.s - a.s || a.o - b.o || a.d - b.d);
    top = rescored;
    if (after && afterPos && !collapse) {
      top = top.filter(
        (e) => e.s < after.s || (e.s === after.s && (e.o > afterPos.o || (e.o === afterPos.o && e.d > afterPos.d))),
      );
    }
  }

  // ---- Collapse / Paging -------------------------------------------------------------------------------------
  let slice: KernelHit[];
  let more: boolean;
  let start: number;
  const groupOf = new Map<KernelHit, { value: string | null; count: number }>();
  let collapseExact: boolean | undefined;
  const rawMatches = total;

  if (collapse) {
    const exhausted = top.length < k && mainPass.segResults.every((r) => r.sortExact);
    // Extract collapse value from packed/wide facet column if facet, else from stored docs
    const values = new Map<KernelHit, string | null>();
    const needDocHits: KernelHit[] = [];
    for (const e of top) {
      const sv = segViews[e.o]!;
      const lane = sv.meta.packedFacets.lanes.find((l) => l.field === collapse.field);
      const table = sv.facetTables.get(collapse.field);
      if (lane && sv.packedFacets && table) {
        const ord = readPackedFacetOrd(sv.packedFacets, sv.meta.packedFacets.recordBytes, lane, e.d);
        values.set(e, ord < 0 ? null : (table.values[ord] ?? null));
      } else if (sv.wideFacets.has(collapse.field) && table) {
        const wf = sv.wideFacets.get(collapse.field)!;
        let firstOrd = -1;
        readWideFacetDoc(wf.col, wf.multi, e.d, (ord) => {
          if (firstOrd < 0) firstOrd = ord;
        });
        values.set(e, firstOrd < 0 ? null : (table.values[firstOrd] ?? null));
      } else {
        needDocHits.push(e);
      }
    }
    if (needDocHits.length > 0) {
      const cdocs = await loadDocsV2(segs, needDocHits, pages);
      for (const e of needDocHits) {
        values.set(e, collapseValue(cdocs.get(`${e.o}:${e.d}`) ?? {}, collapse.field));
      }
    }

    const groups: Array<{ e: KernelHit; value: string | null; count: number }> = [];
    const byVal = new Map<string, { count: number }>();
    for (const e of top) {
      const val = values.get(e) ?? null;
      const g = val === null ? undefined : byVal.get(val);
      if (g) g.count++;
      else {
        const ng = { e, value: val, count: 1 };
        groups.push(ng);
        if (val !== null) byVal.set(val, ng);
      }
    }
    if (after) {
      const stamps0 = await loadStampsV2(
        segs,
        groups.map((x) => x.e),
        pages,
      );
      const idx = groups.findIndex((x) => stamps0.get(`${x.e.o}:${x.e.d}`) === after.st);
      start = idx >= 0 ? idx + 1 : (after.g ?? 0);
    } else if (exhausted) {
      start = (Math.min(askedPage, Math.max(1, Math.ceil(groups.length / limit))) - 1) * limit;
    } else {
      start = offset;
    }
    const shown = groups.slice(start, start + limit);
    more = start + shown.length < groups.length || !exhausted;
    if (!exhausted && shown.length === 0) more = false;
    total = exhausted ? groups.length : Math.max(groups.length, start + shown.length + (more ? 1 : 0));
    totalExact = exhausted && totalExact;
    collapseExact = exhausted;
    slice = shown.map((x) => x.e);
    for (const x of shown) groupOf.set(x.e, { value: x.value, count: x.count });
  } else {
    const pagesCount = Math.max(1, Math.ceil(total / limit));
    start = offset;
    if (!after && start >= top.length && top.length > 0) {
      start = Math.max(0, (Math.min(askedPage, pagesCount) - 1) * limit);
    }
    if (!after && askedPage > pagesCount) start = (pagesCount - 1) * limit;
    if (start > top.length) start = Math.max(0, top.length - (top.length % limit || limit));
    slice = top.slice(start, start + limit);
    more = top.length > start + slice.length;
  }

  // ---- PHASE 3: Parallel `.docs` Fetch + Inflate + Highlight -------------------------------------------------
  const [docs, stamps] = await Promise.all([loadDocs(segs, slice, pages), loadStampsV2(segs, slice, pages)]);
  const matcher = makeMatcher(reached, prefixes);

  const hits: SearchHit<D>[] = slice.map((e) => {
    const doc = docs.get(`${e.o}:${e.d}`) as D | undefined;
    const hit: SearchHit<D> = {
      id: doc ? docId(schema, doc) : '',
      score: rank === 'score' ? Math.round(e.s * 1e6) / 1e6 : 0,
    };
    const shown = project(doc, req.fields);
    if (shown) hit.doc = shown;
    if (sort.length > 0) hit.sort = e.v ?? sort.map(() => null);
    if (near && doc) {
      const g = schema.source.geo!;
      const la = doc[g.lat];
      const ln = doc[g.lng];
      if (typeof la === 'number' && typeof ln === 'number') {
        const dx = sort.findIndex((x) => x.field === '_distance');
        hit.distanceKm =
          dx >= 0 && typeof e.v?.[dx] === 'number'
            ? (e.v[dx] as number)
            : Math.round(distanceKm(near, la, ln) * 1000) / 1000;
      }
    }
    const st = stamps.get(`${e.o}:${e.d}`) ?? 0;
    const state: CursorStateV2 = {
      s: e.s,
      v: e.v,
      st,
      ...(mode === 'or' ? { f: 1 as const } : {}),
      ...(boosted ? { t: pinned, d: k } : {}),
    };
    const grp = groupOf.get(e);
    if (grp) hit.group = grp;
    if (req.hitCursors) hit.cursor = encodeCursor(key, state);
    Object.assign(hit, annotate(doc, schema.textFields, schema.analyzer, matcher, req));
    return hit;
  });

  const lastHit = slice.at(-1);
  const lastState: CursorStateV2 | undefined = lastHit && {
    s: lastHit.s,
    v: lastHit.v,
    st: stamps.get(`${lastHit.o}:${lastHit.d}`) ?? 0,
    ...(mode === 'or' ? { f: 1 as const } : {}),
    ...(boosted ? { t: pinned, d: k } : {}),
    ...(collapse ? { g: start + slice.length } : {}),
  };

  if (!collapse) {
    if (!totalExact && total < start + slice.length + (more ? 1 : 0)) total = start + slice.length + (more ? 1 : 0);
    if (totalExact && top.length <= k && !more) total = Math.max(total, start + slice.length);
  }

  const res: SearchResponse<D> = {
    hits,
    facets,
    total,
    totalExact,
    facetsExact,
    page: after ? 0 : Math.floor(start / limit) + 1,
    pages: Math.max(1, Math.ceil(total / limit)),
    limit,
    cursor: more && lastState ? encodeCursor(key, lastState) : null,
    took: ms(now() - t0),
    version: String(manifest.generation),
    ...(collapse ? { collapseExact } : {}),
    meta: {
      ...(collapse ? { matches: rawMatches } : {}),
      gets: pages.stats.gets,
      waves: pages.stats.waves,
      bytesRead: pages.stats.bytes,
      cacheHits: pages.stats.cacheHits + pages.stats.sharedHits + pages.stats.hits,
      peakBytes: pages.stats.peakHeld + pages.stats.peakDecoded,
      segments: segs.length,
      blocksDecoded: mainPass.segResults.reduce((a, r) => a + r.blocksDecoded, 0),
      blocksSkipped: mainPass.segResults.reduce((a, r) => a + r.blocksSkipped, 0),
      zonesSkipped: mainPass.zonesSkipped,
      ...(mode === 'or' ? { fallback: true } : {}),
      ...(mainPass.segResults.some((r) => !r.sortExact) ? { sortExact: false } : {}),
    },
  };
  if (corrections.size > 0) res.suggestion = buildSuggestion(parsed, corrections);
  return res;
}
