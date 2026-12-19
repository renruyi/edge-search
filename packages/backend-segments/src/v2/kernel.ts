/**
 * Format v2 Synchronous Search Kernel (`KernelV2`) — zero-allocation Pure-JS TypedArray implementation.
 *
 * All functions here are 100% synchronous (ZERO Promises, ZERO per-block heap allocations).
 * `engine.ts` prefetches all required byte ranges into `PageReaderV2` in 1–2 coalesced async waves, then invokes this
 * kernel over zero-copy `Uint8Array` views.
 *
 * Capabilities:
 * - Block-Max WAND / MaxScore over BP128 postings intersected with Roaring filter masks + tombstones
 * - Single-pass exact facet histogramming over packed low-cardinality lanes + wide/multi-valued columns
 * - Adaptive 100% exact sorting (`sortExact: true`, zero `sortScanLimit` truncation):
 *   - O(K) docID walk when sort matches `primarySort`
 *   - Adaptive crossover between precomputed `ord.<key>` permutation walk (with O(log N) cursor binary search)
 *     and bounded Top-K heap over `SortColumnView`
 * - Tight `f32` equirectangular geo radius filtering & `_distance` Top-K sorting (<0.002 km vs `distanceKm`)
 *
 * @module
 */
import { compareValues, kmPerDegLng, type NearFilter, type NormalizedFilter, type SortKey } from '@edge-search/core';
import { TinyQueue } from '../tinyqueue.js';
import {
  countPackedFacetsArray,
  countPackedFacetsRoaring,
  readWideFacetDoc,
  type FacetValueTable,
  type GeoColumnView,
  type SortColumnView,
  type ZoneMapView,
} from './columns.js';
import { createBlockScratch, decodeBp128Block, SkipTableView, TFN_STEP_V2, type BlockScratch } from './bp128.js';
import { BLOCK_V2, SortColKind, SUPER_V2, ZONE_V2, type PackedFacetLane, type SegmentMetaV2 } from './format.js';
import { CONTAINER_ARRAY, CONTAINER_BITMAP, CONTAINER_RUN, ctz32, RoaringBitmap } from './roaring.js';

export type RangeFilter = Extract<NormalizedFilter, { op: 'range' }>;

/** Synchronous read-only view of one BP128 term posting list inside a segment. */
export class Bp128TermView {
  readonly df: number;
  readonly nf: number;
  readonly nBlocks: number;
  readonly fieldMul: Float64Array | null;
  readonly combinedMul: number;
  readonly sameWeights: boolean;
  /** Term-wide maximum possible score contribution to any single document. */
  readonly maxScore: number;
  readonly skip: SkipTableView | null;
  readonly dataOffset: number;
  private singleFirstDoc = 0;
  private singleLastDoc = -2;
  private cachedBlockIdx = -1;
  private cachedScored = false;
  private cachedScratch: BlockScratch | null = null;
  /** Multi-block list whose L0/L1 skip table was not resident: every block read reports a miss. */
  private readonly skipMissing: boolean;

  /**
   * @param tryRead Synchronous page read; `null` means the range is not resident. The caller's reader is expected to
   *   record every miss (the kernel itself stops or skips that list), so the engine can fetch the range and run the
   *   query again instead of returning results with missing postings.
   */
  constructor(
    readonly postKey: string,
    readonly postOff: number,
    readonly postLen: number,
    df: number,
    maxImpact: number,
    readonly mul: number,
    weights: readonly number[],
    buildWeights: readonly number[],
    readonly isText: boolean,
    l0Buf: Uint8Array | null,
    l1Buf: Uint8Array | null,
    readonly tryRead: (key: string, offset: number, length: number) => Uint8Array | null,
    readonly inlineBuf: Uint8Array | null = null,
  ) {
    this.df = df;
    this.nf = isText ? weights.length : 0;
    this.nBlocks = Math.ceil(df / BLOCK_V2);
    this.sameWeights =
      isText && buildWeights.length === weights.length && buildWeights.every((w, i) => w === weights[i]);
    this.fieldMul = isText ? Float64Array.from(weights, (w) => mul * w * TFN_STEP_V2) : null;
    const wsum = buildWeights.reduce((a, b) => a + b, 0) || 1;
    this.combinedMul = mul * TFN_STEP_V2 * 255 * wsum;
    const fallbackMax = isText ? weights.reduce((a, b) => a + b, 0) * mul * TFN_STEP_V2 * 255 : 0;
    this.maxScore = isText
      ? (this.sameWeights ? this.combinedMul * ((maxImpact + 1) / 65535) : fallbackMax) * (1 + 1e-9)
      : 0;
    this.skipMissing = this.nBlocks > 1 && !(l0Buf && l1Buf);
    if (this.nBlocks > 1 && l0Buf && l1Buf) {
      this.skip = new SkipTableView(df, this.nf, l0Buf, 0, l1Buf, 0);
      this.dataOffset = postOff + this.skip.dataRelOffset;
    } else {
      this.skip = null;
      this.dataOffset = postOff;
    }
  }

  /** Upper bound score for block `b`. */
  blockBound(b: number): number {
    if (!this.isText) return 0;
    if (!this.skip) return this.maxScore;
    return this.skip.entryBound(b, true, this.fieldMul!, this.combinedMul, this.sameWeights);
  }

  /** Upper bound score for superblock `s`. */
  superBound(s: number): number {
    if (!this.isText) return 0;
    if (!this.skip) return this.maxScore;
    return this.skip.entryBound(s, false, this.fieldMul!, this.combinedMul, this.sameWeights);
  }

  /** Upper bound score across doc range `[lo, hi]` using L0 superblocks (O(log nSuper), zero block reads). */
  boundInRange(lo: number, hi: number): number {
    if (!this.isText) return 0;
    if (!this.skip) return this.maxScore;
    let s = this.skip.findSuper(lo);
    if (s < 0) return 0;
    let ub = 0;
    for (; s < this.skip.nSuper; s++) {
      const b = this.superBound(s);
      if (b > ub) ub = b;
      if (this.skip.l0LastDoc(s) >= hi) break;
    }
    return ub;
  }

  /** Returns `[firstPossibleDoc, lastDoc]` of block `b`. */
  blockDocBounds(b: number): [number, number] {
    if (!this.skip) return [this.singleFirstDoc, this.singleLastDoc >= 0 ? this.singleLastDoc : 0x7fffffff];
    const prev = this.skip.blockPrevLast(b);
    return [prev + 1, this.skip.l1LastDoc(b)];
  }

  /** Byte range `[absOffset, length]` in `post` for block `b`. */
  blockByteRange(b: number): [number, number] {
    if (!this.skip) return [this.postOff, this.postLen];
    const [start, end] = this.skip.blockDataRange(b);
    return [this.dataOffset + start, end - start];
  }

  /**
   * Decodes block `b` into `scratch` synchronously. Uses contiguous `inlineBuf` directly when resident (0 `tryRead`!).
   * Returns `false` when the block (or the skip table locating it) is not in the page cache; the miss was recorded by
   * the `tryRead` callback, and callers simply stop walking this list.
   */
  decodeBlock(b: number, score: boolean, scratch: BlockScratch): boolean {
    // Without its skip table a multi-block list cannot be decoded (decoding it as one block would read garbage).
    if (this.skipMissing) return false;
    const count = this.skip ? this.skip.blockCount(b) : this.df;
    const prevLast = this.skip ? this.skip.blockPrevLast(b) : -1;
    if (this.inlineBuf) {
      const relOff = this.skip ? this.skip.dataRelOffset + this.skip.blockDataRange(b)[0] : 0;
      decodeBp128Block(this.inlineBuf, relOff, count, prevLast, this.nf, score ? this.fieldMul : null, scratch);
    } else {
      const [absOff, len] = this.blockByteRange(b);
      const bytes = this.tryRead(this.postKey, absOff, len);
      if (!bytes) return false;
      decodeBp128Block(bytes, 0, count, prevLast, this.nf, score ? this.fieldMul : null, scratch);
    }
    if (!this.skip) {
      this.singleFirstDoc = count > 0 ? scratch.docs[0]! : 0;
      this.singleLastDoc = scratch.lastDoc;
    }
    return true;
  }

  /**
   * Decodes block `b` into a per-term 1-block cache so multi-part lead (prefix/synonym/typo) never redundantly
   * re-decodes the same sparse block across dozens of narrow `[lo, hi]` windows!
   */
  decodeBlockCached(b: number, score: boolean): { scratch: BlockScratch; decoded: boolean } | null {
    if (this.cachedBlockIdx === b && (!score || this.cachedScored) && this.cachedScratch) {
      return { scratch: this.cachedScratch, decoded: false };
    }
    const target = (this.cachedScratch ??= createBlockScratch());
    if (!this.decodeBlock(b, score, target)) return null;
    this.cachedBlockIdx = b;
    this.cachedScored = score;
    return { scratch: target, decoded: true };
  }

  /** Binary searches the first block whose `lastDoc >= doc`, or `-1` if exhausted. */
  findBlock(doc: number): number {
    if (!this.skip) return this.singleLastDoc !== -2 && doc > this.singleLastDoc ? -1 : 0;
    return this.skip.findBlock(doc);
  }
}

export interface ClauseV2 {
  parts: Bp128TermView[];
  /** Query term index (`>= 0` for text clauses, `-1` for filter/exclude clauses). */
  qt: number;
  scoring: boolean;
}

/** One candidate hit produced by the kernel. */
export interface KernelHit {
  /** Segment order index (0 = newest segment). */
  o: number;
  /** Local docID within segment (`0 .. docs - 1`). */
  d: number;
  /** Relevance score (0 for browse/sort). */
  s: number;
  /** Sort values (null when unsorted). */
  v: Array<number | string | null> | null;
  /** Needs phrase inclusion verification. */
  vin: boolean;
  /** Needs phrase exclusion verification. */
  vnot: boolean;
  /** Coverage of query terms (OR mode). */
  cov: number;
}

export interface CursorBound {
  o: number;
  d: number;
  s: number;
  v: Array<number | string | null> | null;
}

/** Ordering comparator: sort keys (nulls last), then score desc, then segment/doc order asc. */
export function makeHitCompare(rank: 'score' | 'sort' | 'doc', sort: readonly SortKey[]) {
  return (a: Pick<KernelHit, 'o' | 'd' | 's' | 'v'>, b: Pick<KernelHit, 'o' | 'd' | 's' | 'v'>): number => {
    if (rank === 'sort') {
      for (let i = 0; i < sort.length; i++) {
        const x = a.v?.[i] ?? null;
        const y = b.v?.[i] ?? null;
        const c = compareValues(x, y);
        if (c !== 0) return sort[i]!.dir === 'desc' && x !== null && y !== null ? -c : c;
      }
    }
    if (rank !== 'doc' && a.s !== b.s) return b.s - a.s;
    return a.o - b.o || a.d - b.d;
  };
}

/** Bounded Top-K min-heap (worst kept entry on top for O(1) threshold checks). */
export class TopKHeap {
  private readonly heap: TinyQueue<KernelHit>;

  constructor(
    readonly k: number,
    readonly cmp: (a: KernelHit, b: KernelHit) => number,
  ) {
    this.heap = new TinyQueue<KernelHit>([], (a, b) => cmp(b, a));
  }

  get size(): number {
    return this.heap.length;
  }

  get full(): boolean {
    return this.heap.length >= this.k;
  }

  worst(): KernelHit | undefined {
    return this.heap.peek();
  }

  offer(e: KernelHit): void {
    if (this.k <= 0) return;
    if (this.heap.length < this.k) this.heap.push(e);
    else if (this.cmp(e, this.heap.peek()!) < 0) this.heap.replaceTop(e);
  }

  sorted(): KernelHit[] {
    return [...this.heap.data].sort(this.cmp);
  }
}

/** Reusable scratch arena passed into synchronous kernel calls (zero per-block heap allocs). */
export interface KernelScratch {
  leadScratch: BlockScratch;
  probeScratch: BlockScratch;
  candDocs: Int32Array;
  candScores: Float64Array;
  candMasks: Uint32Array;
  mergeDocs: Int32Array;
  mergeScores: Float64Array;
  mergeMasks: Uint32Array;
  hitFlags: Uint8Array;
  probeScores: Float64Array;
  vnotFlags: Uint8Array;
  denseBitset: Uint32Array | null;
}

export function createKernelScratch(): KernelScratch {
  return {
    leadScratch: createBlockScratch(),
    probeScratch: createBlockScratch(),
    candDocs: new Int32Array(BLOCK_V2 * 8),
    candScores: new Float64Array(BLOCK_V2 * 8),
    candMasks: new Uint32Array(BLOCK_V2 * 8),
    mergeDocs: new Int32Array(BLOCK_V2 * 8),
    mergeScores: new Float64Array(BLOCK_V2 * 8),
    mergeMasks: new Uint32Array(BLOCK_V2 * 8),
    hitFlags: new Uint8Array(BLOCK_V2 * 8),
    probeScores: new Float64Array(BLOCK_V2 * 8),
    vnotFlags: new Uint8Array(BLOCK_V2 * 8),
    denseBitset: null,
  };
}

function ensureScratchCapacity(s: KernelScratch, need: number): void {
  if (s.candDocs.length >= need) return;
  let cap = s.candDocs.length;
  while (cap < need) cap *= 2;
  const growI32 = (old: Int32Array): Int32Array => {
    const n = new Int32Array(cap);
    n.set(old);
    return n;
  };
  const growF64 = (old: Float64Array): Float64Array => {
    const n = new Float64Array(cap);
    n.set(old);
    return n;
  };
  const growU32 = (old: Uint32Array): Uint32Array => {
    const n = new Uint32Array(cap);
    n.set(old);
    return n;
  };
  s.candDocs = growI32(s.candDocs);
  s.candScores = growF64(s.candScores);
  s.candMasks = growU32(s.candMasks);
  s.mergeDocs = new Int32Array(cap);
  s.mergeScores = new Float64Array(cap);
  s.mergeMasks = new Uint32Array(cap);
  s.hitFlags = new Uint8Array(cap);
  s.probeScores = new Float64Array(cap);
  s.vnotFlags = new Uint8Array(cap);
}

/** Columnar views of a segment already prefetched for synchronous kernel execution. */
export interface SegmentColumnViews {
  meta: SegmentMetaV2;
  packedFacets: Uint8Array | null;
  wideFacets: Map<string, { col: DataView; multi: Uint8Array | null }>;
  facetTables: Map<string, FacetValueTable>;
  sortCols: Map<string, SortColumnView>;
  geo: GeoColumnView | null;
  zones: ZoneMapView | null;
  orderTable: Uint32Array | null;
  /** True when the requested `sort` matches `meta.primarySort` exactly (docID `0..n-1` is already sorted!). */
  isPrimarySort: boolean;
}

export interface KernelSegmentResult {
  counted: number;
  spanEnd: number;
  complete: boolean;
  facetCounted: number;
  facets: Map<string, Map<string, number>>;
  facetsExact: boolean;
  sortExact: boolean;
  blocksDecoded: number;
  blocksSkipped: number;
  zonesSkipped: number;
}

/** Checks if `v` satisfies a range filter. */
export function valueInRange(v: number | string | null, r: RangeFilter): boolean {
  if (v === null) return false;
  const cmp = (bound: number | string) =>
    typeof v === 'number' && typeof bound === 'number' ? v - bound : compareValues(String(v), String(bound));
  if (r.gt !== undefined && !(cmp(r.gt) > 0)) return false;
  if (r.gte !== undefined && !(cmp(r.gte) >= 0)) return false;
  if (r.lt !== undefined && !(cmp(r.lt) < 0)) return false;
  if (r.lte !== undefined && !(cmp(r.lte) <= 0)) return false;
  return true;
}

/** Extracts the sort value tuple for `docId`. */
function extractSortTuple(
  docId: number,
  sort: readonly SortKey[],
  cols: SegmentColumnViews,
  near: NearFilter | null,
  kmLng: number,
): Array<number | string | null> {
  const out = new Array<number | string | null>(sort.length);
  for (let i = 0; i < sort.length; i++) {
    const f = sort[i]!.field;
    if (f === '_distance' && near && cols.geo) {
      const d2 = cols.geo.distance2Km(docId, near.lat, near.lng, kmLng);
      out[i] = Number.isNaN(d2) ? null : Math.round(Math.sqrt(d2) * 1000) / 1000;
    } else {
      out[i] = cols.sortCols.get(f)?.getValue(docId) ?? null;
    }
  }
  return out;
}

/** Compares two docIDs directly by sort columns without allocating intermediate tuple arrays. */
function compareSortDocs(
  aDoc: number,
  bDoc: number,
  sort: readonly SortKey[],
  cols: SegmentColumnViews,
  near: NearFilter | null,
  kmLng: number,
): number {
  for (let i = 0; i < sort.length; i++) {
    const sk = sort[i]!;
    const f = sk.field;
    if (f === '_distance' && near && cols.geo) {
      const da = cols.geo.distance2Km(aDoc, near.lat, near.lng, kmLng);
      const db = cols.geo.distance2Km(bDoc, near.lat, near.lng, kmLng);
      const aNull = Number.isNaN(da);
      const bNull = Number.isNaN(db);
      if (aNull !== bNull) return aNull ? 1 : -1; // nulls last in both ASC and DESC
      if (!aNull && da !== db) {
        // Round to 0.001 km parity with returned hit.sort
        const ra = Math.round(Math.sqrt(da) * 1000);
        const rb = Math.round(Math.sqrt(db) * 1000);
        const c = ra - rb;
        if (c !== 0) return sk.dir === 'desc' ? -c : c;
      }
      continue;
    }
    const view = cols.sortCols.get(f);
    if (!view) continue;
    if (view.kind === SortColKind.Str) {
      const ra = view.getStringRank(aDoc);
      const rb = view.getStringRank(bDoc);
      if (ra === 0 && rb === 0) continue;
      if (ra === 0) return 1; // nulls last
      if (rb === 0) return -1;
      if (ra !== rb) return sk.dir === 'desc' ? rb - ra : ra - rb;
    } else if (view.kind !== SortColKind.Mixed) {
      const na = view.getNumber(aDoc);
      const nb = view.getNumber(bDoc);
      const aNull = Number.isNaN(na);
      const bNull = Number.isNaN(nb);
      if (aNull !== bNull) return aNull ? 1 : -1;
      if (!aNull && na !== nb) return sk.dir === 'desc' ? nb - na : na - nb;
    } else {
      const va = view.getValue(aDoc);
      const vb = view.getValue(bDoc);
      const c = compareValues(va, vb);
      if (c !== 0) return sk.dir === 'desc' && va !== null && vb !== null ? -c : c;
    }
  }
  return aDoc - bDoc;
}

/** Compares `docId` against a cursor's sort tuple `after.v` (returns >0 if doc sorts strictly after cursor). */
function compareDocAgainstCursor(
  order: number,
  docId: number,
  sort: readonly SortKey[],
  cols: SegmentColumnViews,
  near: NearFilter | null,
  kmLng: number,
  after: CursorBound,
): number {
  const av = after.v ?? [];
  for (let i = 0; i < sort.length; i++) {
    const sk = sort[i]!;
    const f = sk.field;
    const curVal = av[i] ?? null;
    let docVal: number | string | null;
    if (f === '_distance' && near && cols.geo) {
      const d2 = cols.geo.distance2Km(docId, near.lat, near.lng, kmLng);
      docVal = Number.isNaN(d2) ? null : Math.round(Math.sqrt(d2) * 1000) / 1000;
    } else {
      docVal = cols.sortCols.get(f)?.getValue(docId) ?? null;
    }
    const c = compareValues(docVal, curVal);
    if (c !== 0) return sk.dir === 'desc' && docVal !== null && curVal !== null ? -c : c;
  }
  return order - after.o || docId - after.d;
}

/** Pluggable synchronous kernel interface (Pure-JS TypedArray default; optional WASM SIMD128 drop-in). */
export interface KernelV2 {
  /** Evaluates keyword filter Roaring bitmaps + tombstones into a single allow mask (`null` = all docs allowed). */
  evalFilterMask(
    nDocs: number,
    required: readonly RoaringBitmap[],
    excluded: readonly RoaringBitmap[],
    tombstones: RoaringBitmap | null,
  ): RoaringBitmap | null;

  /** Filters candidate docs by numeric/string ranges + geo radius using zone maps and columnar views. */
  applyRowFilters(
    nDocs: number,
    allowMask: RoaringBitmap | null,
    ranges: readonly RangeFilter[],
    near: NearFilter | null,
    cols: SegmentColumnViews,
  ): { mask: RoaringBitmap | null; zonesSkipped: number };

  /** Computes exact facet histograms for `requestedFacets` over `allowMask` (or whole segment if `null`). */
  countFacets(
    nDocs: number,
    allowMask: RoaringBitmap | null,
    requestedFacets: readonly string[],
    cols: SegmentColumnViews,
  ): Map<string, Map<string, number>>;

  /** Executes a browse (doc order) or exact sorted query over one segment, offering top-K hits into `top`. */
  execBrowseOrSort(opts: {
    order: number;
    nDocs: number;
    allowMask: RoaringBitmap | null;
    rank: 'doc' | 'sort';
    sort: readonly SortKey[];
    near: NearFilter | null;
    after: CursorBound | null;
    jumpDoc: number;
    requestedFacets: readonly string[];
    excludeTerms: readonly Bp128TermView[];
    phraseNot: readonly Bp128TermView[][];
    cols: SegmentColumnViews;
    top: TopKHeap;
    cmp: (a: KernelHit, b: KernelHit) => number;
    scratch: KernelScratch;
  }): KernelSegmentResult;

  /** Executes a text query (AND or OR mode) with Block-Max WAND / MaxScore + exact facets into `top`. */
  execTextSearch(opts: {
    order: number;
    nDocs: number;
    mode: 'and' | 'or';
    nTerms: number;
    required: readonly ClauseV2[];
    optional: readonly ClauseV2[];
    excludeTerms: readonly Bp128TermView[];
    phraseNot: readonly Bp128TermView[][];
    allowMask: RoaringBitmap | null;
    rank: 'score' | 'sort';
    sort: readonly SortKey[];
    ranges: readonly RangeFilter[];
    near: NearFilter | null;
    after: CursorBound | null;
    verifyAll: boolean;
    requestedFacets: readonly string[];
    countLimit: number;
    facetWindow: number;
    cols: SegmentColumnViews;
    top: TopKHeap;
    cmp: (a: KernelHit, b: KernelHit) => number;
    scratch: KernelScratch;
  }): KernelSegmentResult;
}

/** Converts integer ordinal histogram arrays into `Map<string, number>` ONCE after scanning. */
function finalizeFacetCounts(
  fields: readonly string[],
  histograms: readonly Uint32Array[],
  tables: Map<string, FacetValueTable>,
): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    const table = tables.get(f);
    const counts = histograms[i]!;
    const m = new Map<string, number>();
    if (table) {
      const vals = table.values;
      for (let ord = 0; ord < vals.length; ord++) {
        const c = counts[ord]!;
        if (c > 0) m.set(vals[ord]!, c);
      }
    }
    out.set(f, m);
  }
  return out;
}

/** Probes sorted candidate docs `candDocs[0..n-1]` against one `Bp128TermView`, marking hits & adding scores. */
function probeTermSync(
  term: Bp128TermView,
  candDocs: Int32Array,
  n: number,
  hitFlags: Uint8Array,
  scores: Float64Array | null,
  scratch: BlockScratch,
): number {
  let decoded = 0;
  let k = 0;
  let curBlock = -1;
  while (k < n) {
    const target = candDocs[k]!;
    const b = term.findBlock(target);
    if (b < 0) break;
    if (b !== curBlock) {
      const [, lastDoc] = term.blockDocBounds(b);
      if (target > lastDoc) {
        k++;
        continue;
      }
      if (!term.decodeBlock(b, scores !== null, scratch)) break;
      decoded++;
      curBlock = b;
    }
    const bDocs = scratch.docs;
    const bScores = scratch.scores;
    const bCount = scratch.count;
    const bLast = scratch.lastDoc;
    let p = 0;
    while (k < n && candDocs[k]! <= bLast) {
      const c = candDocs[k]!;
      // Galloping / linear advance inside 128-doc block
      while (p < bCount && bDocs[p]! < c) p++;
      if (p < bCount && bDocs[p] === c) {
        hitFlags[k] = 1;
        if (scores) scores[k]! += bScores[p]!;
      }
      k++;
    }
  }
  return decoded;
}

/** Creates the default zero-allocation Pure-JS TypedArray `KernelV2`. */
export function createJsKernel(): KernelV2 {
  const evalFilterMask: KernelV2['evalFilterMask'] = (nDocs, required, excluded, tombstones) => {
    if (nDocs === 0) return RoaringBitmap.EMPTY;
    let mask: RoaringBitmap | null = null;
    if (required.length > 0) {
      mask = RoaringBitmap.andAll(required);
      if (mask.isEmpty) return RoaringBitmap.EMPTY;
    }
    if (excluded.length > 0) {
      const ex = RoaringBitmap.orAll(excluded);
      if (!ex.isEmpty) {
        mask = (mask ?? RoaringBitmap.fullRange(nDocs)).andNot(ex);
        if (mask.isEmpty) return RoaringBitmap.EMPTY;
      }
    }
    if (tombstones && !tombstones.isEmpty) {
      mask = (mask ?? RoaringBitmap.fullRange(nDocs)).andNot(tombstones);
      if (mask.isEmpty) return RoaringBitmap.EMPTY;
    }
    return mask;
  };

  const applyRowFilters: KernelV2['applyRowFilters'] = (nDocs, allowMask, ranges, near, cols) => {
    if (ranges.length === 0 && !near) return { mask: allowMask, zonesSkipped: 0 };
    if (allowMask && allowMask.isEmpty) return { mask: RoaringBitmap.EMPTY, zonesSkipped: 0 };

    const r2 = near ? near.radiusKm * near.radiusKm : 0;
    const kmLng = near ? kmPerDegLng(near.lat) : 0;
    // Zone min/max only cover numeric values, so zones cannot prune `Mixed` columns: a string value can satisfy a
    // numeric bound (string comparison) even when every number in the zone is out of range.
    const zoneSpecs =
      cols.zones && ranges.length > 0
        ? ranges
            .map((r) => ({ r, fi: cols.zones!.fields.indexOf(r.field) }))
            .filter((x) => x.fi >= 0 && cols.sortCols.get(x.r.field)?.kind !== SortColKind.Mixed)
        : [];
    const rangeViews = ranges.map((r) => ({ r, view: cols.sortCols.get(r.field) ?? null }));

    const kept: number[] = [];
    let zonesSkipped = 0;

    const testDoc = (d: number): boolean => {
      for (let i = 0; i < rangeViews.length; i++) {
        const { r, view } = rangeViews[i]!;
        if (!view || !valueInRange(view.getValue(d), r)) return false;
      }
      if (near && cols.geo) {
        const d2 = cols.geo.distance2Km(d, near.lat, near.lng, kmLng);
        if (Number.isNaN(d2) || d2 > r2) return false;
      }
      return true;
    };

    const nZones = Math.ceil(nDocs / ZONE_V2);
    if (!allowMask) {
      for (let z = 0; z < nZones; z++) {
        let zoneOk = true;
        for (let i = 0; i < zoneSpecs.length; i++) {
          const zs = zoneSpecs[i]!;
          if (!cols.zones!.mayMatch(z, zs.fi, zs.r)) {
            zoneOk = false;
            break;
          }
        }
        if (!zoneOk) {
          zonesSkipped++;
          continue;
        }
        const from = z * ZONE_V2;
        const to = Math.min(nDocs, from + ZONE_V2);
        for (let d = from; d < to; d++) if (testDoc(d)) kept.push(d);
      }
    } else if (zoneSpecs.length > 0 && allowMask.cardinality() > ZONE_V2) {
      const buf = new Int32Array(ZONE_V2);
      for (let z = 0; z < nZones; z++) {
        let zoneOk = true;
        for (let i = 0; i < zoneSpecs.length; i++) {
          const zs = zoneSpecs[i]!;
          if (!cols.zones!.mayMatch(z, zs.fi, zs.r)) {
            zoneOk = false;
            break;
          }
        }
        if (!zoneOk) {
          zonesSkipped++;
          continue;
        }
        const from = z * ZONE_V2;
        const to = Math.min(nDocs - 1, from + ZONE_V2 - 1);
        const cnt = allowMask.fillRange(from, to, buf);
        for (let i = 0; i < cnt; i++) {
          const d = buf[i]!;
          if (testDoc(d)) kept.push(d);
        }
      }
    } else {
      allowMask.forEach((d) => {
        if (testDoc(d)) kept.push(d);
      });
    }

    return { mask: RoaringBitmap.fromSorted(kept), zonesSkipped };
  };

  const countFacets: KernelV2['countFacets'] = (nDocs, allowMask, requestedFacets, cols) => {
    const out = new Map<string, Map<string, number>>();
    if (requestedFacets.length === 0 || nDocs === 0) return out;
    if (allowMask && allowMask.isEmpty) {
      for (const f of requestedFacets) out.set(f, new Map());
      return out;
    }

    // Fast path: unfiltered with zero tombstones -> exact precomputed counts directly from Hot Header `fv`!
    if (!allowMask) {
      for (const f of requestedFacets) {
        const m = new Map<string, number>();
        const table = cols.facetTables.get(f);
        if (table) {
          for (let i = 0; i < table.values.length; i++) {
            const c = table.counts[i]!;
            if (c > 0) m.set(table.values[i]!, c);
          }
        }
        out.set(f, m);
      }
      return out;
    }

    // Partition requested facets into packed lanes vs wide/multi-valued columns
    const packedLanes: PackedFacetLane[] = [];
    const packedHist: Uint32Array[] = [];
    const wideFields: Array<{
      field: string;
      col: DataView;
      multi: Uint8Array | null;
      hist: Uint32Array;
    }> = [];

    for (const f of requestedFacets) {
      const lane = cols.meta.packedFacets.lanes.find((l) => l.field === f);
      const table = cols.facetTables.get(f);
      const card = table?.values.length ?? 0;
      if (lane && cols.packedFacets) {
        packedLanes.push(lane);
        packedHist.push(new Uint32Array(card));
      } else {
        const wide = cols.wideFacets.get(f);
        if (wide) {
          wideFields.push({ field: f, col: wide.col, multi: wide.multi, hist: new Uint32Array(card) });
        } else {
          out.set(f, new Map());
        }
      }
    }

    if (packedLanes.length > 0 && cols.packedFacets) {
      countPackedFacetsRoaring(
        cols.packedFacets,
        cols.meta.packedFacets.recordBytes,
        packedLanes,
        allowMask,
        packedHist,
      );
      const mapped = finalizeFacetCounts(
        packedLanes.map((l) => l.field),
        packedHist,
        cols.facetTables,
      );
      for (const [k, v] of mapped) out.set(k, v);
    }

    if (wideFields.length > 0) {
      const singleWide = wideFields.filter((w) => !w.multi);
      const multiWide = wideFields.filter((w) => w.multi !== null);
      if (singleWide.length > 0) {
        const chunks = allowMask.chunks;
        for (let ci = 0; ci < chunks.length; ci++) {
          const ch = chunks[ci]!;
          const hi = ch.key << 16;
          const c = ch.container;
          if (c.type === CONTAINER_ARRAY) {
            const vals = c.data;
            const len = c.card;
            for (let wi = 0; wi < singleWide.length; wi++) {
              const col = singleWide[wi]!.col;
              const hist = singleWide[wi]!.hist;
              for (let i = 0; i < len; i++) {
                const v = col.getUint32((hi | vals[i]!) << 2, true);
                if (v !== 0) hist[v - 1]!++;
              }
            }
          } else if (c.type === CONTAINER_BITMAP) {
            const words = c.data;
            for (let wi = 0; wi < singleWide.length; wi++) {
              const col = singleWide[wi]!.col;
              const hist = singleWide[wi]!.hist;
              for (let wIdx = 0; wIdx < 2048; wIdx++) {
                let w = words[wIdx]!;
                if (w === 0) continue;
                const wordBase = hi | (wIdx << 5);
                while (w !== 0) {
                  const v = col.getUint32((wordBase | ctz32(w)) << 2, true);
                  if (v !== 0) hist[v - 1]!++;
                  w &= w - 1;
                }
              }
            }
          } else if (c.type === CONTAINER_RUN) {
            const runs = c.data;
            for (let wi = 0; wi < singleWide.length; wi++) {
              const col = singleWide[wi]!.col;
              const hist = singleWide[wi]!.hist;
              for (let i = 0; i < runs.length; i += 2) {
                const start = hi | runs[i]!;
                const end = hi | (runs[i]! + runs[i + 1]!);
                for (let d = start; d <= end; d++) {
                  const v = col.getUint32(d << 2, true);
                  if (v !== 0) hist[v - 1]!++;
                }
              }
            }
          }
        }
      }
      if (multiWide.length > 0) {
        allowMask.forEach((d) => {
          for (let i = 0; i < multiWide.length; i++) {
            const wf = multiWide[i]!;
            readWideFacetDoc(wf.col, wf.multi, d, (ord) => {
              wf.hist[ord]!++;
            });
          }
        });
      }
      const mapped = finalizeFacetCounts(
        wideFields.map((w) => w.field),
        wideFields.map((w) => w.hist),
        cols.facetTables,
      );
      for (const [k, v] of mapped) out.set(k, v);
    }

    return out;
  };

  const execBrowseOrSort: KernelV2['execBrowseOrSort'] = (opts) => {
    const {
      order,
      nDocs,
      rank,
      sort,
      near,
      after,
      jumpDoc,
      requestedFacets,
      excludeTerms,
      phraseNot,
      cols,
      top,
      cmp,
      scratch,
    } = opts;

    let mask = opts.allowMask;
    let blocksDecoded = 0;

    // Exclude single-term text exclusions (`-video`) via BP128 doc-only scan if any
    if (excludeTerms.length > 0 && (!mask || !mask.isEmpty)) {
      const exDocs: number[] = [];
      for (const term of excludeTerms) {
        for (let b = 0; b < term.nBlocks; b++) {
          if (!term.decodeBlock(b, false, scratch.probeScratch)) break;
          blocksDecoded++;
          for (let i = 0; i < scratch.probeScratch.count; i++) exDocs.push(scratch.probeScratch.docs[i]!);
        }
      }
      if (exDocs.length > 0) {
        exDocs.sort((a, b) => a - b);
        const exBm = RoaringBitmap.fromSorted(exDocs);
        mask = (mask ?? RoaringBitmap.fullRange(nDocs)).andNot(exBm);
      }
    }

    const total = mask ? mask.cardinality() : nDocs;
    if (total === 0) {
      return {
        counted: 0,
        spanEnd: nDocs - 1,
        complete: true,
        facetCounted: 0,
        facets: new Map(requestedFacets.map((f) => [f, new Map()])),
        facetsExact: true,
        sortExact: true,
        blocksDecoded,
        blocksSkipped: 0,
        zonesSkipped: 0,
      };
    }

    // 100% exact full-corpus facets in ONE tight pass over `mask`
    const facets = countFacets(nDocs, mask, requestedFacets, cols);

    // Optional phrase-exclusion flags (rare in browse queries)
    let vnotSet: Set<number> | null = null;
    if (phraseNot.length > 0) {
      vnotSet = new Set<number>();
      for (const group of phraseNot) {
        let gMask: RoaringBitmap | null = null;
        for (const t of group) {
          const td: number[] = [];
          for (let b = 0; b < t.nBlocks; b++) {
            if (!t.decodeBlock(b, false, scratch.probeScratch)) break;
            blocksDecoded++;
            for (let i = 0; i < scratch.probeScratch.count; i++) td.push(scratch.probeScratch.docs[i]!);
          }
          const tbm = RoaringBitmap.fromSorted(td);
          gMask = gMask ? gMask.and(tbm) : tbm;
        }
        if (gMask) {
          gMask.forEach((d) => {
            vnotSet!.add(d);
          });
        }
      }
    }

    const kmLng = near ? kmPerDegLng(near.lat) : 0;
    const k = top.k;
    const afterHit: KernelHit | null = after ? { ...after, vin: false, vnot: false, cov: 1 } : null;

    // Strategy A: Doc-order OR Primary Sort exact match -> docIDs 0..nDocs-1 are ALREADY sorted! O(K) early exit!
    if (rank === 'doc' || (rank === 'sort' && cols.isPrimarySort)) {
      let startDoc = rank === 'doc' ? Math.max(0, jumpDoc) : 0;
      if (rank === 'sort' && after) {
        // O(log N) binary search over primary-sorted docIDs `0..nDocs-1` to skip past cursor!
        let lo = 0;
        let hi = nDocs;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (compareDocAgainstCursor(order, mid, sort, cols, near, kmLng, after) <= 0) lo = mid + 1;
          else hi = mid;
        }
        startDoc = lo;
      }

      let taken = 0;
      if (!mask) {
        for (let d = startDoc; d < nDocs && taken < k; d++) {
          const v = rank === 'sort' ? extractSortTuple(d, sort, cols, near, kmLng) : null;
          const e: KernelHit = { o: order, d, s: 0, v, vin: false, vnot: vnotSet?.has(d) ?? false, cov: 1 };
          if (afterHit && cmp(e, afterHit) <= 0) continue;
          top.offer(e);
          taken++;
        }
      } else {
        let d = mask.nextSetBit(startDoc);
        while (d >= 0 && d < nDocs && taken < k) {
          const v = rank === 'sort' ? extractSortTuple(d, sort, cols, near, kmLng) : null;
          const e: KernelHit = { o: order, d, s: 0, v, vin: false, vnot: vnotSet?.has(d) ?? false, cov: 1 };
          if (!afterHit || cmp(e, afterHit) > 0) {
            top.offer(e);
            taken++;
          }
          d = mask.nextSetBit(d + 1);
        }
      }
      return {
        counted: total,
        spanEnd: nDocs - 1,
        complete: true,
        facetCounted: total,
        facets,
        facetsExact: true,
        sortExact: true,
        blocksDecoded,
        blocksSkipped: 0,
        zonesSkipped: 0,
      };
    }

    // Strategy B: Precomputed secondary sort permutation `ord.<key>` -> adaptive crossover for broad queries!
    if (cols.orderTable && (total > k * 64 || !mask)) {
      const ordTbl = cols.orderTable;
      let startIdx = 0;
      if (after) {
        // O(log N) binary search inside `orderTable` to jump past cursor!
        let lo = 0;
        let hi = ordTbl.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          const d = ordTbl[mid]!;
          if (compareDocAgainstCursor(order, d, sort, cols, near, kmLng, after) <= 0) lo = mid + 1;
          else hi = mid;
        }
        startIdx = lo;
      }

      if (!mask) {
        let taken = 0;
        for (let i = startIdx; i < ordTbl.length && taken < k; i++) {
          const d = ordTbl[i]!;
          const v = extractSortTuple(d, sort, cols, near, kmLng);
          const e: KernelHit = { o: order, d, s: 0, v, vin: false, vnot: vnotSet?.has(d) ?? false, cov: 1 };
          if (afterHit && cmp(e, afterHit) <= 0) continue;
          top.offer(e);
          taken++;
        }
      } else {
        const dense = mask.toDenseBitset(nDocs, scratch.denseBitset ?? undefined);
        scratch.denseBitset = dense;
        let taken = 0;
        for (let i = startIdx; i < ordTbl.length && taken < k; i++) {
          const d = ordTbl[i]!;
          if (((dense[d >>> 5]! >>> (d & 31)) & 1) === 0) continue;
          const v = extractSortTuple(d, sort, cols, near, kmLng);
          const e: KernelHit = { o: order, d, s: 0, v, vin: false, vnot: vnotSet?.has(d) ?? false, cov: 1 };
          if (afterHit && cmp(e, afterHit) <= 0) continue;
          top.offer(e);
          taken++;
        }
      }
      return {
        counted: total,
        spanEnd: nDocs - 1,
        complete: true,
        facetCounted: total,
        facets,
        facetsExact: true,
        sortExact: true,
        blocksDecoded,
        blocksSkipped: 0,
        zonesSkipped: 0,
      };
    }

    // Strategy C: General exact sort (single-key fast primitive Top-K heap OR multi-key `compareSortDocs` heap).
    // Note: Scans ALL matching docs synchronously (zero `sortScanLimit` truncation -> 100% `sortExact: true`!).
    const singleFastNum =
      sort.length === 1 &&
      (sort[0]!.field === '_distance' ||
        (cols.sortCols.get(sort[0]!.field)?.kind !== SortColKind.Mixed &&
          cols.sortCols.get(sort[0]!.field)?.kind !== undefined));

    if (singleFastNum && !after) {
      // Zero-allocation primitive binary max-heap of size `k` (worst key on top)!
      const field = sort[0]!.field;
      const desc = sort[0]!.dir === 'desc';
      const isDist = field === '_distance';
      const view = isDist ? null : cols.sortCols.get(field)!;
      const isStr = view?.kind === SortColKind.Str;
      const geo = cols.geo;

      // Normalize key into a float64 where SMALLER = BETTER (nulls = +Infinity, always last!).
      const keyOf = (d: number): number => {
        if (isDist && near && geo) {
          const d2 = geo.distance2Km(d, near.lat, near.lng, kmLng);
          if (Number.isNaN(d2)) return Infinity;
          const r = Math.round(Math.sqrt(d2) * 1000);
          return desc ? -r : r;
        }
        if (isStr) {
          const r = view!.getStringRank(d);
          if (r === 0) return Infinity;
          return desc ? -r : r;
        }
        const n = view!.getNumber(d);
        if (Number.isNaN(n)) return Infinity;
        return desc ? -n : n;
      };

      const hDocs = new Int32Array(k);
      const hKeys = new Float64Array(k);
      let hSize = 0;

      // Max-heap comparator: returns true if (kA, dA) is WORSE than (kB, dB)
      const worse = (kA: number, dA: number, kB: number, dB: number): boolean => kA > kB || (kA === kB && dA > dB);

      const pushFast = (d: number) => {
        const kv = keyOf(d);
        if (hSize < k) {
          let idx = hSize++;
          while (idx > 0) {
            const p = (idx - 1) >>> 1;
            if (!worse(kv, d, hKeys[p]!, hDocs[p]!)) break;
            hKeys[idx] = hKeys[p]!;
            hDocs[idx] = hDocs[p]!;
            idx = p;
          }
          hKeys[idx] = kv;
          hDocs[idx] = d;
        } else if (worse(hKeys[0]!, hDocs[0]!, kv, d)) {
          // Replace root and sift down
          let idx = 0;
          const half = hSize >>> 1;
          while (idx < half) {
            let best = (idx << 1) + 1;
            const right = best + 1;
            if (right < hSize && worse(hKeys[right]!, hDocs[right]!, hKeys[best]!, hDocs[best]!)) best = right;
            if (!worse(hKeys[best]!, hDocs[best]!, kv, d)) break;
            hKeys[idx] = hKeys[best]!;
            hDocs[idx] = hDocs[best]!;
            idx = best;
          }
          hKeys[idx] = kv;
          hDocs[idx] = d;
        }
      };

      if (!mask) {
        for (let d = 0; d < nDocs; d++) pushFast(d);
      } else {
        mask.forEach(pushFast);
      }

      for (let i = 0; i < hSize; i++) {
        const d = hDocs[i]!;
        const v = extractSortTuple(d, sort, cols, near, kmLng);
        top.offer({ o: order, d, s: 0, v, vin: false, vnot: vnotSet?.has(d) ?? false, cov: 1 });
      }
    } else {
      // Multi-key or cursor-bounded exact sort using local integer-docID heap (zero tuple allocs per scanned doc!)
      const localCmp = (aDoc: number, bDoc: number) => compareSortDocs(aDoc, bDoc, sort, cols, near, kmLng);
      const hDocs = new Int32Array(k);
      let hSize = 0;

      const pushDoc = (d: number) => {
        if (after && compareDocAgainstCursor(order, d, sort, cols, near, kmLng, after) <= 0) return;
        if (hSize < k) {
          let idx = hSize++;
          while (idx > 0) {
            const p = (idx - 1) >>> 1;
            if (localCmp(d, hDocs[p]!) <= 0) break;
            hDocs[idx] = hDocs[p]!;
            idx = p;
          }
          hDocs[idx] = d;
        } else if (localCmp(d, hDocs[0]!) < 0) {
          let idx = 0;
          const half = hSize >>> 1;
          while (idx < half) {
            let best = (idx << 1) + 1;
            const right = best + 1;
            if (right < hSize && localCmp(hDocs[right]!, hDocs[best]!) > 0) best = right;
            if (localCmp(hDocs[best]!, d) <= 0) break;
            hDocs[idx] = hDocs[best]!;
            idx = best;
          }
          hDocs[idx] = d;
        }
      };

      if (!mask) {
        for (let d = 0; d < nDocs; d++) pushDoc(d);
      } else {
        mask.forEach(pushDoc);
      }

      for (let i = 0; i < hSize; i++) {
        const d = hDocs[i]!;
        const v = extractSortTuple(d, sort, cols, near, kmLng);
        top.offer({ o: order, d, s: 0, v, vin: false, vnot: vnotSet?.has(d) ?? false, cov: 1 });
      }
    }

    return {
      counted: total,
      spanEnd: nDocs - 1,
      complete: true,
      facetCounted: total,
      facets,
      facetsExact: true,
      sortExact: true,
      blocksDecoded,
      blocksSkipped: 0,
      zonesSkipped: 0,
    };
  };

  const execTextSearch: KernelV2['execTextSearch'] = (opts) => {
    const {
      order,
      nDocs,
      mode,
      nTerms,
      required,
      optional,
      excludeTerms,
      phraseNot,
      allowMask,
      rank,
      sort,
      near,
      after,
      verifyAll,
      requestedFacets,
      countLimit,
      facetWindow,
      cols,
      top,
      cmp,
      scratch,
    } = opts;

    const emptyRes = (): KernelSegmentResult => ({
      counted: 0,
      spanEnd: nDocs - 1,
      complete: true,
      facetCounted: 0,
      facets: new Map(requestedFacets.map((f) => [f, new Map()])),
      facetsExact: true,
      sortExact: true,
      blocksDecoded: 0,
      blocksSkipped: 0,
      zonesSkipped: 0,
    });

    if (nDocs === 0) return emptyRes();
    if (allowMask && allowMask.isEmpty) return emptyRes();
    if (mode === 'and' && required.some((c) => c.parts.length === 0)) return emptyRes();
    if (mode === 'or' && optional.every((c) => c.parts.length === 0)) return emptyRes();

    const kmLng = near ? kmPerDegLng(near.lat) : 0;
    const cost = (c: ClauseV2) => {
      let s = 0;
      for (let i = 0; i < c.parts.length; i++) s += c.parts[i]!.df;
      return s;
    };

    // Choose lead clause (cheapest required clause in AND mode; union of all optional terms in OR mode)
    const allScoring: ClauseV2[] = mode === 'and' ? [...required] : [...optional.filter((c) => c.parts.length > 0)];
    let lead: ClauseV2;
    let others: ClauseV2[];
    const partClauseIdx = new Map<Bp128TermView, number>();
    for (let ci = 0; ci < allScoring.length; ci++) {
      for (const p of allScoring[ci]!.parts) partClauseIdx.set(p, ci);
    }

    if (mode === 'and') {
      const sorted = [...required].sort((a, b) => cost(a) - cost(b));
      lead = sorted[0]!;
      others = sorted.slice(1);
    } else {
      lead = { parts: allScoring.flatMap((c) => c.parts), qt: -2, scoring: true };
      others = [];
    }

    // Prepare facet histograms for requested facets (accumulated directly as integer ordinals!)
    const packedLanes: PackedFacetLane[] = [];
    const packedHist: Uint32Array[] = [];
    const wideFields: Array<{ field: string; col: DataView; multi: Uint8Array | null; hist: Uint32Array }> = [];
    for (const f of requestedFacets) {
      const lane = cols.meta.packedFacets.lanes.find((l) => l.field === f);
      const card = cols.facetTables.get(f)?.values.length ?? 0;
      if (lane && cols.packedFacets) {
        packedLanes.push(lane);
        packedHist.push(new Uint32Array(card));
      } else {
        const wide = cols.wideFacets.get(f);
        if (wide) wideFields.push({ field: f, col: wide.col, multi: wide.multi, hist: new Uint32Array(card) });
      }
    }

    // Special ultra-fast cases:
    // 1. Single exact text term, unfiltered (`allowMask === null`), no exclusions, no facets -> total is ALREADY EXACT (`df`)
    //    so Block-Max WAND (score mode) AND Primary-Sort Early-Exit (`sort` matching segment primarySort!) can terminate immediately!
    const isPrimarySort = rank === 'sort' && cols.isPrimarySort;
    const afterHit: KernelHit | null = after ? { ...after, vin: false, vnot: false, cov: 1 } : null;
    const exactTotalKnown =
      mode === 'and' &&
      lead.parts.length === 1 &&
      others.length === 0 &&
      excludeTerms.length === 0 &&
      !allowMask &&
      requestedFacets.length === 0 &&
      (rank === 'score' || isPrimarySort);

    // Secondary single-field numeric/string sort fast pre-check (avoids `extractSortTuple` + `KernelHit` allocs on 99%+ of docs!)
    const fastSortField =
      rank === 'sort' && !isPrimarySort && sort.length === 1 && sort[0]!.field !== '_distance' && !afterHit
        ? sort[0]!
        : null;
    const fastSortCol = fastSortField ? (cols.sortCols.get(fastSortField.field) ?? null) : null;
    const fastSortIsNum =
      fastSortCol !== null && fastSortCol.kind !== SortColKind.Str && fastSortCol.kind !== SortColKind.Mixed;
    const fastSortDesc = fastSortField?.dir === 'desc';
    const fastSortZoneIdx = fastSortIsNum && cols.zones ? cols.zones.fields.indexOf(fastSortField!.field) : -1;

    // Precompute suffix upper bounds for MaxScore pruning across `others`
    const suffixMax = new Float64Array(others.length + 1);
    for (let i = others.length - 1; i >= 0; i--) {
      let cMax = 0;
      for (const t of others[i]!.parts) cMax += t.maxScore;
      suffixMax[i] = suffixMax[i + 1]! + cMax;
    }

    const mayEnterScore = (ub: number, loDoc: number): boolean => {
      if (!top.full) return true;
      const w = top.worst()!;
      if (ub > w.s) return true;
      if (ub < w.s) return false;
      return order < w.o || (order === w.o && loDoc < w.d);
    };

    const denseMask =
      allowMask && allowMask.cardinality() > 4096
        ? allowMask.toDenseBitset(nDocs, scratch.denseBitset ?? undefined)
        : null;
    if (denseMask) scratch.denseBitset = denseMask;

    let counted = 0;
    let facetCounted = 0;
    let spanEnd = -1;
    let complete = false;
    let counting = !exactTotalKnown;
    let blocksDecoded = 0;
    let blocksSkipped = 0;
    let zonesSkipped = 0;
    let primaryOffered = 0;

    // Single-part lead walks blocks directly; multi-part lead walks doc-ranges `[lo, hi]`
    const singleLead = lead.parts.length === 1 ? lead.parts[0]! : null;
    let lo = 0;
    if (isPrimarySort && exactTotalKnown && after) {
      // O(log N) binary search past cursor on primary-sorted docIDs when exact total is already known (`singleLead.df`)
      let bLo = 0;
      let bHi = nDocs;
      while (bLo < bHi) {
        const mid = (bLo + bHi) >>> 1;
        if (compareDocAgainstCursor(order, mid, sort, cols, near, kmLng, after) <= 0) bLo = mid + 1;
        else bHi = mid;
      }
      lo = bLo;
    }

    for (;;) {
      if (lo >= nDocs) {
        if (counting) complete = true;
        break;
      }
      // Primary-sort early exit: once `top.k` primary-sorted docs from this segment have been offered, NO later doc
      // in this segment can ever enter `top`! If exact total is already known, stop decoding immediately!
      if (isPrimarySort && exactTotalKnown && primaryOffered >= top.k && top.full) {
        break;
      }
      // If allowMask is present, advance `lo` directly to the next allowed docID!
      if (allowMask) {
        const nextAllowed = allowMask.nextSetBit(lo);
        if (nextAllowed < 0 || nextAllowed >= nDocs) {
          if (counting) complete = true;
          break;
        }
        lo = nextAllowed;
      }

      const pruning = !counting && rank === 'score' && top.full;
      let hi: number;
      let candCount = 0;
      let blockSkipOffer: boolean;

      if (singleLead) {
        // Superblock skip check when pruning
        if (pruning && singleLead.skip) {
          const s = singleLead.skip.findSuper(lo);
          if (s < 0) break;
          const sLast = singleLead.skip.l0LastDoc(s);
          let ub = singleLead.superBound(s);
          for (let i = 0; i < others.length; i++) {
            for (const t of others[i]!.parts) ub += t.boundInRange(lo, sLast);
          }
          if (!mayEnterScore(ub, lo)) {
            blocksSkipped += SUPER_V2;
            lo = sLast + 1;
            continue;
          }
        }
        const b = singleLead.findBlock(lo);
        if (b < 0) {
          if (counting) complete = true;
          break;
        }
        const [bFirst, bLast] = singleLead.blockDocBounds(b);
        const effLo = lo > bFirst ? lo : bFirst;
        hi = bLast < nDocs - 1 ? bLast : nDocs - 1;

        // If allowMask has NO set bits in `[effLo, hi]`, skip block completely without decoding!
        if (allowMask && allowMask.nextSetBit(effLo) > hi) {
          blocksSkipped++;
          lo = hi + 1;
          continue;
        }

        // Block-Max upper bound check!
        let canSkipScore = false;
        if (rank === 'score' && top.full) {
          let blockUb = singleLead.blockBound(b);
          for (let i = 0; i < others.length; i++) {
            for (const t of others[i]!.parts) blockUb += t.boundInRange(effLo, hi);
          }
          canSkipScore = !mayEnterScore(blockUb, effLo);
          if (pruning && canSkipScore) {
            blocksSkipped++;
            lo = hi + 1;
            continue;
          }
        }
        blockSkipOffer = canSkipScore;

        // ZoneMap pruning for single-key numeric secondary sorts (skip col_sort reads when entire zone loses to worst!)
        if (!blockSkipOffer && fastSortZoneIdx >= 0 && top.full) {
          const z0 = effLo >>> 12;
          if (z0 === hi >>> 12) {
            const wv = top.worst()!.v?.[0];
            if (typeof wv === 'number') {
              const zMin = cols.zones!.min(z0, fastSortZoneIdx);
              const zMax = cols.zones!.max(z0, fastSortZoneIdx);
              if (Number.isNaN(zMin) || (fastSortDesc ? zMax < wv : zMin > wv)) {
                blockSkipOffer = true;
                zonesSkipped++;
              }
            }
          }
        }

        // Decode block: skip BM25 `tfn` scoring if `rank === 'sort'` OR if this block cannot enter Top-K!
        const needScores = rank === 'score' && !canSkipScore;
        if (!singleLead.decodeBlock(b, needScores, scratch.leadScratch)) break;
        blocksDecoded++;

        const lDocs = scratch.leadScratch.docs;
        const lScores = scratch.leadScratch.scores;
        const lCount = scratch.leadScratch.count;
        const ci = partClauseIdx.get(singleLead) ?? 0;
        const bit = 1 << Math.min(ci, 30);

        ensureScratchCapacity(scratch, lCount);
        const cDocs = scratch.candDocs;
        const cScores = scratch.candScores;
        const cMasks = scratch.candMasks;

        if (!allowMask) {
          for (let k = 0; k < lCount; k++) {
            const d = lDocs[k]!;
            if (d < effLo) continue;
            if (d >= nDocs) break;
            cDocs[candCount] = d;
            cScores[candCount] = needScores ? lScores[k]! : 0;
            cMasks[candCount] = bit;
            candCount++;
          }
        } else if (denseMask) {
          for (let k = 0; k < lCount; k++) {
            const d = lDocs[k]!;
            if (d < effLo) continue;
            if (d >= nDocs) break;
            if (((denseMask[d >>> 5]! >>> (d & 31)) & 1) === 0) continue;
            cDocs[candCount] = d;
            cScores[candCount] = needScores ? lScores[k]! : 0;
            cMasks[candCount] = bit;
            candCount++;
          }
        } else {
          for (let k = 0; k < lCount; k++) {
            const d = lDocs[k]!;
            if (d < effLo) continue;
            if (d >= nDocs) break;
            if (!allowMask.has(d)) continue;
            cDocs[candCount] = d;
            cScores[candCount] = needScores ? lScores[k]! : 0;
            cMasks[candCount] = bit;
            candCount++;
          }
        }
        if (candCount === 0 && !singleLead.skip) {
          if (counting) {
            spanEnd = nDocs - 1;
            complete = true;
          }
          break;
        }
        hi = !singleLead.skip ? nDocs - 1 : Math.min(nDocs - 1, scratch.leadScratch.lastDoc);
      } else {
        // Multi-part lead (synonyms / prefix / typos / OR mode)
        let firstDoc = Infinity;
        hi = Infinity;
        let leadUb = 0;
        const active: Array<{ t: Bp128TermView; b: number; first: number; last: number; ub: number }> = [];
        for (let pi = 0; pi < lead.parts.length; pi++) {
          const t = lead.parts[pi]!;
          const b = t.findBlock(lo);
          if (b < 0) continue;
          const [bf, bl] = t.blockDocBounds(b);
          const f = bf > lo ? bf : lo;
          const ub = t.blockBound(b);
          active.push({ t, b, first: f, last: bl, ub });
          if (f < firstDoc) firstDoc = f;
          if (bl < hi) hi = bl;
        }
        if (firstDoc === Infinity) {
          if (counting) complete = true;
          break;
        }
        lo = lo > firstDoc ? lo : firstDoc;
        if (hi >= nDocs) hi = nDocs - 1;
        for (let i = 0; i < active.length; i++) if (active[i]!.first <= hi) leadUb += active[i]!.ub;

        if (allowMask && allowMask.nextSetBit(lo) > hi) {
          blocksSkipped++;
          lo = hi + 1;
          continue;
        }
        let canSkipScore = false;
        if (rank === 'score' && top.full) {
          let blockUb = leadUb;
          for (let i = 0; i < others.length; i++) {
            for (const t of others[i]!.parts) blockUb += t.boundInRange(lo, hi);
          }
          canSkipScore = !mayEnterScore(blockUb, lo);
          if (pruning && canSkipScore) {
            blocksSkipped++;
            lo = hi + 1;
            continue;
          }
        }
        blockSkipOffer = canSkipScore;

        const needScores = rank === 'score' && !canSkipScore;
        candCount = 0;
        for (let i = 0; i < active.length; i++) {
          const a = active[i]!;
          if (a.first > hi) continue;
          const res = a.t.decodeBlockCached(a.b, needScores);
          if (!res) continue;
          if (res.decoded) blocksDecoded++;
          const blk = res.scratch;
          const lc = blk.count;
          if (lc === 0) continue;
          const ld = blk.docs;
          if (ld[0]! > hi || ld[lc - 1]! < lo) continue;

          // Binary search first doc >= lo inside the cached block (O(log 128)!)
          let startK = 0;
          if (ld[0]! < lo) {
            let sLo = 0;
            let sHi = lc;
            while (sLo < sHi) {
              const mid = (sLo + sHi) >>> 1;
              if (ld[mid]! < lo) sLo = mid + 1;
              else sHi = mid;
            }
            startK = sLo;
          }
          if (startK >= lc || ld[startK]! > hi) continue;

          const ci = partClauseIdx.get(a.t) ?? 0;
          const bit = 1 << Math.min(ci, 30);
          const ls = blk.scores;

          if (candCount === 0) {
            // Fast path (90%+ of windows): first active part emitting in `[lo, hi]` writes directly into `cand*`!
            ensureScratchCapacity(scratch, lc - startK);
            const cDocs = scratch.candDocs;
            const cScores = scratch.candScores;
            const cMasks = scratch.candMasks;
            for (let k = startK; k < lc; k++) {
              const d = ld[k]!;
              if (d > hi) break;
              if (allowMask) {
                if (denseMask ? ((denseMask[d >>> 5]! >>> (d & 31)) & 1) === 0 : !allowMask.has(d)) continue;
              }
              cDocs[candCount] = d;
              cScores[candCount] = needScores ? ls[k]! : 0;
              cMasks[candCount] = bit;
              candCount++;
            }
          } else {
            // Zero-allocation linear sorted merge into `merge*` then swap buffers!
            ensureScratchCapacity(scratch, candCount + (lc - startK));
            const aDocs = scratch.candDocs;
            const aScores = scratch.candScores;
            const aMasks = scratch.candMasks;
            const mDocs = scratch.mergeDocs;
            const mScores = scratch.mergeScores;
            const mMasks = scratch.mergeMasks;
            let ai = 0;
            let bi = startK;
            let mi = 0;
            while (bi < lc) {
              const bd = ld[bi]!;
              if (bd > hi) break;
              if (allowMask && (denseMask ? ((denseMask[bd >>> 5]! >>> (bd & 31)) & 1) === 0 : !allowMask.has(bd))) {
                bi++;
                continue;
              }
              while (ai < candCount && aDocs[ai]! < bd) {
                mDocs[mi] = aDocs[ai]!;
                mScores[mi] = aScores[ai]!;
                mMasks[mi] = aMasks[ai]!;
                ai++;
                mi++;
              }
              const bsc = needScores ? ls[bi]! : 0;
              if (ai < candCount && aDocs[ai]! === bd) {
                mDocs[mi] = bd;
                mScores[mi] = aScores[ai]! + bsc;
                mMasks[mi] = aMasks[ai]! | bit;
                ai++;
              } else {
                mDocs[mi] = bd;
                mScores[mi] = bsc;
                mMasks[mi] = bit;
              }
              bi++;
              mi++;
            }
            while (ai < candCount) {
              mDocs[mi] = aDocs[ai]!;
              mScores[mi] = aScores[ai]!;
              mMasks[mi] = aMasks[ai]!;
              ai++;
              mi++;
            }
            scratch.candDocs = mDocs;
            scratch.candScores = mScores;
            scratch.candMasks = mMasks;
            scratch.mergeDocs = aDocs;
            scratch.mergeScores = aScores;
            scratch.mergeMasks = aMasks;
            candCount = mi;
          }
        }
      }

      // Intersect remaining AND clauses synchronously (with MaxScore drop when pruning; skip tfn when block cannot enter Top-K!)
      for (let oi = 0; oi < others.length && candCount > 0; oi++) {
        const clause = others[oi]!;
        if (pruning) {
          const restBound = suffixMax[oi]!;
          let wIdx = 0;
          for (let k = 0; k < candCount; k++) {
            if (mayEnterScore(scratch.candScores[k]! + restBound, scratch.candDocs[k]!)) {
              scratch.candDocs[wIdx] = scratch.candDocs[k]!;
              scratch.candScores[wIdx] = scratch.candScores[k]!;
              scratch.candMasks[wIdx] = scratch.candMasks[k]!;
              wIdx++;
            }
          }
          candCount = wIdx;
          if (candCount === 0) break;
        }
        scratch.hitFlags.fill(0, 0, candCount);
        const wantScore = rank === 'score' && !blockSkipOffer;
        if (wantScore) scratch.probeScores.fill(0, 0, candCount);
        for (let pi = 0; pi < clause.parts.length; pi++) {
          blocksDecoded += probeTermSync(
            clause.parts[pi]!,
            scratch.candDocs,
            candCount,
            scratch.hitFlags,
            wantScore ? scratch.probeScores : null,
            scratch.probeScratch,
          );
        }
        const ci = partClauseIdx.get(clause.parts[0]!) ?? 0;
        const bit = 1 << Math.min(ci, 30);
        let wIdx = 0;
        for (let k = 0; k < candCount; k++) {
          if (scratch.hitFlags[k]) {
            scratch.candDocs[wIdx] = scratch.candDocs[k]!;
            scratch.candScores[wIdx] = scratch.candScores[k]! + (wantScore ? scratch.probeScores[k]! : 0);
            scratch.candMasks[wIdx] = scratch.candMasks[k]! | bit;
            wIdx++;
          }
        }
        candCount = wIdx;
      }

      // Single-term exclusions
      for (let ei = 0; ei < excludeTerms.length && candCount > 0; ei++) {
        scratch.hitFlags.fill(0, 0, candCount);
        blocksDecoded += probeTermSync(
          excludeTerms[ei]!,
          scratch.candDocs,
          candCount,
          scratch.hitFlags,
          null,
          scratch.probeScratch,
        );
        let wIdx = 0;
        for (let k = 0; k < candCount; k++) {
          if (!scratch.hitFlags[k]) {
            scratch.candDocs[wIdx] = scratch.candDocs[k]!;
            scratch.candScores[wIdx] = scratch.candScores[k]!;
            scratch.candMasks[wIdx] = scratch.candMasks[k]!;
            wIdx++;
          }
        }
        candCount = wIdx;
      }

      // Phrase exclusions (mark candidates for stored-doc verification)
      if (candCount > 0) {
        scratch.vnotFlags.fill(0, 0, candCount);
        for (let gi = 0; gi < phraseNot.length; gi++) {
          const group = phraseNot[gi]!;
          const allHit = new Uint8Array(candCount).fill(1);
          for (let ti = 0; ti < group.length; ti++) {
            scratch.hitFlags.fill(0, 0, candCount);
            blocksDecoded += probeTermSync(
              group[ti]!,
              scratch.candDocs,
              candCount,
              scratch.hitFlags,
              null,
              scratch.probeScratch,
            );
            for (let k = 0; k < candCount; k++) if (!scratch.hitFlags[k]) allHit[k] = 0;
          }
          for (let k = 0; k < candCount; k++) if (allHit[k]) scratch.vnotFlags[k] = 1;
        }
      }

      // Facets + counting
      if (candCount > 0) {
        if (counting) {
          if (requestedFacets.length > 0 && facetCounted < facetWindow) {
            const take = Math.min(candCount, facetWindow - facetCounted);
            if (packedLanes.length > 0 && cols.packedFacets) {
              countPackedFacetsArray(
                cols.packedFacets,
                cols.meta.packedFacets.recordBytes,
                packedLanes,
                scratch.candDocs,
                take,
                packedHist,
              );
            }
            if (wideFields.length > 0) {
              for (let k = 0; k < take; k++) {
                const d = scratch.candDocs[k]!;
                for (let wi = 0; wi < wideFields.length; wi++) {
                  const wf = wideFields[wi]!;
                  readWideFacetDoc(wf.col, wf.multi, d, (ord) => {
                    wf.hist[ord]!++;
                  });
                }
              }
            }
            facetCounted += take;
          }
          counted += candCount;
          spanEnd = hi;
          if (counted >= countLimit && rank === 'score') counting = false;
        }

        // Offer candidates to shared Top-K heap (completely skipped when pruned by BMW / ZoneMap / Primary-Sort saturation!)
        if (!blockSkipOffer && !(isPrimarySort && primaryOffered >= top.k && top.full)) {
          for (let k = 0; k < candCount; k++) {
            if (isPrimarySort && primaryOffered >= top.k && top.full) break;
            const d = scratch.candDocs[k]!;
            let s = scratch.candScores[k]!;
            let cov = 1;
            if (mode === 'or') {
              // Count matched query terms (popcount of mask)
              let m = scratch.candMasks[k]!;
              let bits = 0;
              while (m) {
                bits++;
                m &= m - 1;
              }
              cov = Math.min(1, bits / Math.max(1, nTerms));
              s *= cov * cov;
            }
            if (rank === 'score' && top.full && !mayEnterScore(s, d)) continue;

            // Primitive pre-check for single-key numeric sort (skips `extractSortTuple` + `KernelHit` allocs on 99%+ of docs!)
            if (fastSortIsNum && top.full) {
              const w = top.worst()!;
              const wv = w.v?.[0];
              const nv = fastSortCol!.getNumber(d);
              if (Number.isNaN(nv)) {
                if (typeof wv === 'number') continue;
                if (order > w.o || (order === w.o && d > w.d)) continue;
              } else if (typeof wv === 'number') {
                if (fastSortDesc ? nv < wv : nv > wv) continue;
                if (nv === wv && (order > w.o || (order === w.o && d > w.d))) continue;
              }
            }

            const v = rank === 'sort' ? extractSortTuple(d, sort, cols, near, kmLng) : null;
            const e: KernelHit = {
              o: order,
              d,
              s: rank === 'sort' ? 0 : s,
              v,
              vin: verifyAll,
              vnot: scratch.vnotFlags[k] === 1,
              cov,
            };
            if (afterHit && cmp(e, afterHit) <= 0) continue;
            top.offer(e);
            if (isPrimarySort) primaryOffered++;
          }
        }
      } else if (counting) {
        spanEnd = hi;
      }

      lo = hi + 1;
    }

    if (exactTotalKnown) {
      counted = singleLead!.df;
      complete = true;
      spanEnd = nDocs - 1;
    }
    if (spanEnd < 0) spanEnd = Math.max(0, Math.min(nDocs - 1, lo - 1));

    const facets = new Map<string, Map<string, number>>();
    if (packedLanes.length > 0) {
      for (const [f, m] of finalizeFacetCounts(
        packedLanes.map((l) => l.field),
        packedHist,
        cols.facetTables,
      )) {
        facets.set(f, m);
      }
    }
    if (wideFields.length > 0) {
      for (const [f, m] of finalizeFacetCounts(
        wideFields.map((w) => w.field),
        wideFields.map((w) => w.hist),
        cols.facetTables,
      )) {
        facets.set(f, m);
      }
    }
    for (const f of requestedFacets) if (!facets.has(f)) facets.set(f, new Map());

    return {
      counted,
      spanEnd,
      complete,
      facetCounted,
      facets,
      facetsExact: complete && facetCounted >= counted,
      sortExact: true,
      blocksDecoded,
      blocksSkipped,
      zonesSkipped,
    };
  };

  return {
    evalFilterMask,
    applyRowFilters,
    countFacets,
    execBrowseOrSort,
    execTextSearch,
  };
}
