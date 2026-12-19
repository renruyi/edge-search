/**
 * Generic columnar aggregation and multi-dimensional group-by rollup engine over Format v2 segments.
 *
 * Computes exact 1D/ND group-by counts, distinct-value cardinalities per group, and numeric/timestamp
 * rolling-window & fixed-bucket histograms in a single linear pass over packed facet / sortable columns
 * + tombstones — replacing per-row SQLite rollup triggers and full-table database scans.
 *
 * 100% generic & schema-driven — zero hardcoded corpus field names.
 *
 * @module
 */
import {
  decodeFacetValueTables,
  decodeStringTable,
  readPackedFacetOrd,
  readWideFacetDoc,
  SortColumnView,
  type FacetValueTable,
} from './columns.js';
import {
  SEC_COL_FACETS,
  SEC_FV,
  secColFacet,
  secColFacetMulti,
  secColSort,
  secSortStrings,
  unpackHotHeader,
  type PackedFacetLane,
} from './format.js';
import type { RoaringBitmap } from './roaring.js';

// ---- Input View ----------------------------------------------------------------------------------------------------

/** Wide or multi-valued facet column slices for a single field. */
export interface WideFacetColumnView {
  /** `col_f.<field>` bytes (`4 * docs` bytes, little-endian u32). */
  readonly col: Uint8Array;
  /** Optional `col_fm.<field>` multi-value overflow buffer. */
  readonly multi?: Uint8Array | null;
}

/**
 * Decoded columnar view of one Format v2 segment for synchronous rollup scans.
 * Callers may construct this directly from in-memory encoded sections or via {@link rollupViewFromEseg}.
 */
export interface RollupSegmentView {
  /** Total documents in this segment (`docId` in `0 .. docs - 1`). */
  readonly docs: number;
  /** Auto-packed facet layout (`SegmentMetaV2.packedFacets`). */
  readonly packedFacets?: {
    readonly recordBytes: number;
    readonly lanes: readonly PackedFacetLane[];
  };
  /** Interleaved packed facet bytes (`col_facets`). */
  readonly packedBytes?: Uint8Array;
  /** Facet value tables keyed by field name (`fv`). */
  readonly facetTables?: ReadonlyMap<string, FacetValueTable>;
  /** Wide or multi-valued facet columns keyed by field name. */
  readonly wideFacets?: ReadonlyMap<string, WideFacetColumnView>;
  /** Sortable/numeric/string columns keyed by field name (`col_s.<field>`). */
  readonly sortCols?: ReadonlyMap<string, SortColumnView>;
}

/**
 * Unpacks a complete `.eseg` buffer into a {@link RollupSegmentView} with zero copies on column slices.
 */
export function rollupViewFromEseg(esegBytes: Uint8Array): RollupSegmentView {
  const hot = unpackHotHeader(esegBytes);
  const { meta, sections } = hot;

  const sliceSec = (name: string): Uint8Array | undefined => {
    const entry = sections.get(name);
    if (!entry || entry.length === 0) return undefined;
    return esegBytes.subarray(entry.offset, entry.offset + entry.length);
  };

  const fvSlice = sliceSec(SEC_FV);
  const facetTables = fvSlice ? decodeFacetValueTables(fvSlice) : new Map<string, FacetValueTable>();

  const packedBytes = sliceSec(SEC_COL_FACETS);

  const wideFacets = new Map<string, WideFacetColumnView>();
  for (const wf of meta.wideFacets) {
    const col = sliceSec(secColFacet(wf.field));
    if (!col) continue;
    const multi = wf.multiValued ? (sliceSec(secColFacetMulti(wf.field)) ?? null) : null;
    wideFacets.set(wf.field, { col, multi });
  }

  const sortCols = new Map<string, SortColumnView>();
  for (const sc of meta.sortCols) {
    const col = sliceSec(secColSort(sc.field));
    if (!col) continue;
    const sv = sc.hasStrings ? sliceSec(secSortStrings(sc.field)) : undefined;
    const strings = sv ? decodeStringTable(sv) : null;
    sortCols.set(sc.field, new SortColumnView(sc, col, strings));
  }

  return {
    docs: meta.docs,
    packedFacets: meta.packedFacets,
    packedBytes,
    facetTables,
    wideFacets,
    sortCols,
  };
}

// ---- Rollup Specifications -----------------------------------------------------------------------------------------

/** Inline equality predicate on a single column (evaluated without allocating a filter bitmap). */
export interface RollupEqFilter {
  readonly field: string;
  readonly value: string | number;
}

/** 1D or multi-dimensional group-by count rollup specification. */
export interface GroupRollupSpec {
  /** Caller-chosen result identifier. */
  readonly name: string;
  /** One or more column names (packed facet, wide facet, or sortable column). */
  readonly groupBy: readonly string[];
  /** Optional column whose distinct non-empty values are counted per group (lossless across segment merges). */
  readonly distinctField?: string;
  /** Optional precomputed `RoaringBitmap` filter (only matching docs contribute). */
  readonly where?: RoaringBitmap;
  /** Optional inline equality filters (ANDed with `where` and tombstones). */
  readonly whereEq?: readonly RollupEqFilter[];
  /** When true, skip docs where any `groupBy` field is missing or empty string `""`. Default: `false`. */
  readonly omitEmpty?: boolean;
  /** Optional minimum doc count threshold (applied to emitted groups). */
  readonly minCount?: number;
}

/** Rolling lookback window specification (e.g. last 24h, 7d, 30d). */
export interface TimeWindowSpec {
  readonly label: string;
  /** Lookback span in the same unit as the column (e.g. `86400` seconds for 1 day). */
  readonly span: number;
}

/** Numeric / timestamp window and fixed-width bucket histogram specification. */
export interface TimeBucketRollupSpec {
  readonly name: string;
  /** Numeric sortable column name. */
  readonly field: string;
  /** Reference timestamp/value (same unit as `field`). */
  readonly now: number;
  /** Rolling lookback windows: counts docs with `val >= now - span` (and `<= now` unless `allowFuture` is true). */
  readonly windows?: readonly TimeWindowSpec[];
  /** Fixed-width bucket size (e.g. `86400` for UTC day buckets). Bucket key = `Math.floor(val / bucketWidth) * bucketWidth`. */
  readonly bucketWidth?: number;
  /** Optional inclusive minimum value floor for fixed-width buckets. */
  readonly minValue?: number;
  /** If true, values greater than `now` are included in rolling windows. Default: `true`. */
  readonly allowFuture?: boolean;
  /** Optional `RoaringBitmap` filter. */
  readonly where?: RoaringBitmap;
  /** Optional inline equality filters. */
  readonly whereEq?: readonly RollupEqFilter[];
}

export interface RollupSpecs {
  readonly groups?: readonly GroupRollupSpec[];
  readonly timeBuckets?: readonly TimeBucketRollupSpec[];
}

// ---- Result Types --------------------------------------------------------------------------------------------------

/** One aggregated group tuple in a {@link GroupRollupResult}. */
export interface GroupBucket {
  /** Composite key (`values.join('\0')`). */
  readonly key: string;
  /** Group dimension values in `spec.groupBy` order (`''` for missing/null). */
  readonly values: readonly string[];
  /** Exact count of matching live documents in this group. */
  count: number;
  /** Exact distinct count of `spec.distinctField` values (present when `distinctField` was requested). */
  distinctCount?: number;
  /** Exact distinct value set preserved for lossless multi-segment merges (present when `distinctField` was requested). */
  distinctValues?: Set<string>;
}

export interface GroupRollupResult {
  readonly name: string;
  readonly groupBy: readonly string[];
  readonly distinctField?: string;
  /** Total live documents matching this spec's filter (including any omitted by `omitEmpty` / `minCount`). */
  totalMatched: number;
  /** Aggregated buckets keyed by `values.join('\0')`. */
  readonly buckets: Map<string, GroupBucket>;
}

export interface TimeBucketRollupResult {
  readonly name: string;
  readonly field: string;
  /** Total live documents matching this spec's filter with a finite numeric value. */
  total: number;
  /** Rolling lookback window counts keyed by `window.label`. */
  readonly windows: Record<string, number>;
  /** Fixed-width bucket counts keyed by bucket start value (`Math.floor(v / bucketWidth) * bucketWidth`). */
  readonly buckets: Map<number, number>;
}

export interface RollupResult {
  /** Total live (non-tombstoned) documents scanned across the segment(s). */
  liveDocs: number;
  readonly groups: Record<string, GroupRollupResult>;
  readonly timeBuckets: Record<string, TimeBucketRollupResult>;
}

// ---- Internal Column Accessors -------------------------------------------------------------------------------------

type FieldAccessor =
  | {
      kind: 'packed';
      lane: PackedFacetLane;
      packedBytes: Uint8Array;
      recordBytes: number;
      values: readonly string[];
      /** Ordinal of `""` if present, else `-1`. */
      emptyOrd: number;
    }
  | {
      kind: 'wide';
      dv: DataView;
      multi: Uint8Array | null;
      values: readonly string[];
    }
  | {
      kind: 'sort';
      col: SortColumnView;
    }
  | {
      kind: 'missing';
    };

function buildAccessors(view: RollupSegmentView): Map<string, FieldAccessor> {
  const map = new Map<string, FieldAccessor>();
  if (view.packedFacets && view.packedBytes) {
    const { recordBytes, lanes } = view.packedFacets;
    for (const lane of lanes) {
      const table = view.facetTables?.get(lane.field);
      const values = table?.values ?? [];
      map.set(lane.field, {
        kind: 'packed',
        lane,
        packedBytes: view.packedBytes,
        recordBytes,
        values,
        emptyOrd: values.indexOf(''),
      });
    }
  }
  if (view.wideFacets) {
    for (const [field, wf] of view.wideFacets) {
      const table = view.facetTables?.get(field);
      const values = table?.values ?? [];
      map.set(field, {
        kind: 'wide',
        dv: new DataView(wf.col.buffer, wf.col.byteOffset, wf.col.byteLength),
        multi: wf.multi ?? null,
        values,
      });
    }
  }
  if (view.sortCols) {
    for (const [field, col] of view.sortCols) {
      if (!map.has(field)) {
        map.set(field, { kind: 'sort', col });
      }
    }
  }
  return map;
}

const MISSING_ACCESSOR: FieldAccessor = { kind: 'missing' };

function readSingleString(acc: FieldAccessor, docId: number): string {
  if (acc.kind === 'packed') {
    const ord = readPackedFacetOrd(acc.packedBytes, acc.recordBytes, acc.lane, docId);
    return ord < 0 ? '' : (acc.values[ord] ?? '');
  }
  if (acc.kind === 'sort') {
    const v = acc.col.getValue(docId);
    return v === null ? '' : String(v);
  }
  if (acc.kind === 'wide') {
    let first = '';
    let got = false;
    readWideFacetDoc(acc.dv, acc.multi, docId, (ord) => {
      if (!got) {
        first = acc.values[ord] ?? '';
        got = true;
      }
    });
    return first;
  }
  return '';
}

function readValuesInto(acc: FieldAccessor, docId: number, out: string[]): void {
  out.length = 0;
  if (acc.kind === 'packed') {
    const ord = readPackedFacetOrd(acc.packedBytes, acc.recordBytes, acc.lane, docId);
    out.push(ord < 0 ? '' : (acc.values[ord] ?? ''));
    return;
  }
  if (acc.kind === 'sort') {
    const v = acc.col.getValue(docId);
    out.push(v === null ? '' : String(v));
    return;
  }
  if (acc.kind === 'wide') {
    readWideFacetDoc(acc.dv, acc.multi, docId, (ord) => {
      out.push(acc.values[ord] ?? '');
    });
    if (out.length === 0) out.push('');
    return;
  }
  out.push('');
}

interface CompiledEqFilter {
  acc: FieldAccessor;
  /** For packed facets: resolved ordinal (`-2` = impossible value). */
  targetOrd: number;
  /** For numeric sort cols: numeric target (`NaN` if string). */
  targetNum: number;
  /** String form for string / wide comparisons. */
  targetStr: string;
}

function compileEqFilters(
  filters: readonly RollupEqFilter[] | undefined,
  accessors: Map<string, FieldAccessor>,
): { list: CompiledEqFilter[]; impossible: boolean } {
  if (!filters || filters.length === 0) return { list: [], impossible: false };
  const list: CompiledEqFilter[] = [];
  for (const f of filters) {
    const acc = accessors.get(f.field) ?? MISSING_ACCESSOR;
    const targetStr = String(f.value);
    const targetNum = typeof f.value === 'number' ? f.value : Number.NaN;
    if (acc.kind === 'missing') {
      if (targetStr !== '') return { list: [], impossible: true };
      list.push({ acc, targetOrd: -1, targetNum, targetStr });
      continue;
    }
    if (acc.kind === 'packed') {
      // `''` matches missing values and a literal `""` alike (ord -1 path), as for every other column kind.
      const ord = targetStr === '' ? -1 : acc.values.indexOf(targetStr);
      if (ord < 0 && targetStr !== '') return { list: [], impossible: true };
      list.push({ acc, targetOrd: ord, targetNum, targetStr });
      continue;
    }
    list.push({ acc, targetOrd: -1, targetNum, targetStr });
  }
  return { list, impossible: false };
}

function matchesEqFilters(filters: readonly CompiledEqFilter[], docId: number): boolean {
  for (let i = 0; i < filters.length; i++) {
    const f = filters[i]!;
    const acc = f.acc;
    if (acc.kind === 'packed') {
      const ord = readPackedFacetOrd(acc.packedBytes, acc.recordBytes, acc.lane, docId);
      if (f.targetOrd >= 0) {
        if (ord !== f.targetOrd) return false;
      } else {
        // targetStr === '' matches null (-1) or emptyOrd
        if (ord !== -1 && ord !== acc.emptyOrd) return false;
      }
    } else if (acc.kind === 'sort') {
      if (!Number.isNaN(f.targetNum)) {
        if (acc.col.getNumber(docId) !== f.targetNum) return false;
      } else {
        const v = acc.col.getValue(docId);
        if ((v === null ? '' : String(v)) !== f.targetStr) return false;
      }
    } else if (acc.kind === 'wide') {
      let hit = false;
      let any = false;
      readWideFacetDoc(acc.dv, acc.multi, docId, (ord) => {
        any = true;
        if ((acc.values[ord] ?? '') === f.targetStr) hit = true;
      });
      if (!hit && !(f.targetStr === '' && !any)) return false;
    } else {
      if (f.targetStr !== '') return false;
    }
  }
  return true;
}

// ---- Single-Pass Segment Rollup Execution --------------------------------------------------------------------------

interface CompiledGroupJob {
  spec: GroupRollupSpec;
  dims: FieldAccessor[];
  distinctAcc: FieldAccessor | null;
  whereDense: Uint32Array | null;
  eqFilters: CompiledEqFilter[];
  impossible: boolean;
  /** Fast path: 1D packed facet without distinctField → direct Uint32Array! */
  fast1D: Uint32Array | null;
  /** Fast path: 2D packed facets without distinctField and product <= 65536 → flat Uint32Array! */
  fast2D: { counts: Uint32Array; stride: number; card0: number; card1: number } | null;
  /** Scratch per-dimension value arrays for general multi-value cartesian path. */
  dimScratch: string[][];
  /** General map (used when not fast1D / fast2D). */
  buckets: Map<string, GroupBucket>;
  totalMatched: number;
}

interface CompiledTimeJob {
  spec: TimeBucketRollupSpec;
  col: SortColumnView | null;
  whereDense: Uint32Array | null;
  eqFilters: CompiledEqFilter[];
  impossible: boolean;
  allowFuture: boolean;
  windowCutoffs: number[];
  windowCounts: Uint32Array;
  windowLabels: string[];
  bucketWidth: number;
  minValue: number;
  buckets: Map<number, number>;
  total: number;
}

const FAST_2D_MAX_CELLS = 65536;

/**
 * Computes exact 1D/ND group-by rollups and numeric/timestamp histograms over one segment in a SINGLE linear pass
 * over live documents.
 *
 * Fast paths:
 * - 1D packed facet without `distinctField`: flat `Uint32Array(cardinality + 1)` — ZERO string or Map allocations
 *   inside the document loop!
 * - 2D packed facets without `distinctField` (`(card0 + 1) * (card1 + 1) <= 65536`): flat 2D `Uint32Array` — ZERO
 *   string or Map allocations inside the document loop!
 */
export function computeRollups(
  view: RollupSegmentView,
  specs: RollupSpecs,
  tombstones?: RoaringBitmap | ReadonlySet<number>,
): RollupResult {
  const nDocs = view.docs;
  const accessors = buildAccessors(view);

  // Convert tombstones into O(1) word-bit dense array when RoaringBitmap is provided.
  let tombDense: Uint32Array | null = null;
  let tombSet: ReadonlySet<number> | null = null;
  if (tombstones) {
    if ('toDenseBitset' in tombstones) {
      if (!tombstones.isEmpty) tombDense = tombstones.toDenseBitset(nDocs);
    } else if (tombstones.size > 0) {
      tombSet = tombstones;
    }
  }

  // Compile group-by jobs
  const groupJobs: CompiledGroupJob[] = [];
  for (const spec of specs.groups ?? []) {
    const dims = spec.groupBy.map((f) => accessors.get(f) ?? MISSING_ACCESSOR);
    const distinctAcc = spec.distinctField ? (accessors.get(spec.distinctField) ?? MISSING_ACCESSOR) : null;
    const { list: eqFilters, impossible: eqImp } = compileEqFilters(spec.whereEq, accessors);
    const whereImp = spec.where !== undefined && spec.where.isEmpty;
    const impossible = eqImp || whereImp;
    const whereDense = !impossible && spec.where ? spec.where.toDenseBitset(nDocs) : null;

    let fast1D: Uint32Array | null = null;
    let fast2D: { counts: Uint32Array; stride: number; card0: number; card1: number } | null = null;

    if (!impossible && !distinctAcc) {
      if (dims.length === 1 && dims[0]!.kind === 'packed') {
        // Slot 0 = missing/null, slot ord+1 = ordinal `ord`
        fast1D = new Uint32Array(dims[0]!.lane.cardinality + 1);
      } else if (dims.length === 2 && dims[0]!.kind === 'packed' && dims[1]!.kind === 'packed') {
        const c0 = dims[0]!.lane.cardinality + 1;
        const c1 = dims[1]!.lane.cardinality + 1;
        if (c0 * c1 <= FAST_2D_MAX_CELLS) {
          fast2D = {
            counts: new Uint32Array(c0 * c1),
            stride: c1,
            card0: dims[0]!.lane.cardinality,
            card1: dims[1]!.lane.cardinality,
          };
        }
      }
    }

    groupJobs.push({
      spec,
      dims,
      distinctAcc,
      whereDense,
      eqFilters,
      impossible,
      fast1D,
      fast2D,
      dimScratch: dims.map(() => []),
      buckets: new Map(),
      totalMatched: 0,
    });
  }

  // Compile time-bucket jobs
  const timeJobs: CompiledTimeJob[] = [];
  for (const spec of specs.timeBuckets ?? []) {
    const col = view.sortCols?.get(spec.field) ?? null;
    const { list: eqFilters, impossible: eqImp } = compileEqFilters(spec.whereEq, accessors);
    const whereImp = spec.where !== undefined && spec.where.isEmpty;
    const impossible = !col || eqImp || whereImp;
    const whereDense = !impossible && spec.where ? spec.where.toDenseBitset(nDocs) : null;
    const wins = spec.windows ?? [];
    timeJobs.push({
      spec,
      col,
      whereDense,
      eqFilters,
      impossible,
      allowFuture: spec.allowFuture !== false,
      windowCutoffs: wins.map((w) => spec.now - w.span),
      windowCounts: new Uint32Array(wins.length),
      windowLabels: wins.map((w) => w.label),
      bucketWidth: spec.bucketWidth ?? 0,
      minValue: spec.minValue ?? -Infinity,
      buckets: new Map(),
      total: 0,
    });
  }

  // ---- Single linear pass over 0 .. nDocs - 1 ----
  let liveDocs = 0;
  const nGroup = groupJobs.length;
  const nTime = timeJobs.length;

  for (let docId = 0; docId < nDocs; docId++) {
    if (tombDense && (tombDense[docId >>> 5]! & (1 << (docId & 31))) !== 0) continue;
    if (tombSet && tombSet.has(docId)) continue;
    liveDocs++;

    // Execute all group-by specs on this doc
    for (let gi = 0; gi < nGroup; gi++) {
      const job = groupJobs[gi]!;
      if (job.impossible) continue;
      if (job.whereDense && (job.whereDense[docId >>> 5]! & (1 << (docId & 31))) === 0) continue;
      if (job.eqFilters.length > 0 && !matchesEqFilters(job.eqFilters, docId)) continue;
      job.totalMatched++;

      // Fast 1D packed facet path
      if (job.fast1D) {
        const d0 = job.dims[0] as Extract<FieldAccessor, { kind: 'packed' }>;
        const ord = readPackedFacetOrd(d0.packedBytes, d0.recordBytes, d0.lane, docId);
        job.fast1D[ord + 1]!++;
        continue;
      }

      // Fast 2D packed facet path
      if (job.fast2D) {
        const d0 = job.dims[0] as Extract<FieldAccessor, { kind: 'packed' }>;
        const d1 = job.dims[1] as Extract<FieldAccessor, { kind: 'packed' }>;
        const o0 = readPackedFacetOrd(d0.packedBytes, d0.recordBytes, d0.lane, docId);
        const o1 = readPackedFacetOrd(d1.packedBytes, d1.recordBytes, d1.lane, docId);
        job.fast2D.counts[(o0 + 1) * job.fast2D.stride + (o1 + 1)]!++;
        continue;
      }

      // General N-D path (handles single-value, multi-value wide facets, sort columns, and distinctField)
      const nDims = job.dims.length;
      const omitEmpty = job.spec.omitEmpty === true;
      let anyMulti = false;
      let skipDoc = false;
      for (let d = 0; d < nDims; d++) {
        const arr = job.dimScratch[d]!;
        readValuesInto(job.dims[d]!, docId, arr);
        if (arr.length > 1) anyMulti = true;
        if (omitEmpty && arr.length === 1 && arr[0] === '') {
          skipDoc = true;
          break;
        }
      }
      if (skipDoc) continue;

      const distinctVal = job.distinctAcc ? readSingleString(job.distinctAcc, docId) : '';

      if (!anyMulti) {
        // Common single-value tuple path
        const key = nDims === 1 ? job.dimScratch[0]![0]! : buildSingleTupleKey(job.dimScratch, nDims);
        let bucket = job.buckets.get(key);
        if (!bucket) {
          const vals = new Array<string>(nDims);
          for (let d = 0; d < nDims; d++) vals[d] = job.dimScratch[d]![0]!;
          bucket = job.distinctAcc
            ? { key, values: vals, count: 0, distinctCount: 0, distinctValues: new Set<string>() }
            : { key, values: vals, count: 0 };
          job.buckets.set(key, bucket);
        }
        bucket.count++;
        if (bucket.distinctValues && distinctVal !== '') bucket.distinctValues.add(distinctVal);
      } else {
        // Multi-valued cartesian product across dimensions
        emitCartesian(job, 0, [], omitEmpty, distinctVal);
      }
    }

    // Execute all time-bucket specs on this doc
    for (let ti = 0; ti < nTime; ti++) {
      const job = timeJobs[ti]!;
      if (job.impossible) continue;
      if (job.whereDense && (job.whereDense[docId >>> 5]! & (1 << (docId & 31))) === 0) continue;
      if (job.eqFilters.length > 0 && !matchesEqFilters(job.eqFilters, docId)) continue;

      const val = job.col!.getNumber(docId);
      if (Number.isNaN(val)) continue;
      job.total++;

      const nWin = job.windowCutoffs.length;
      if (nWin > 0 && (job.allowFuture || val <= job.spec.now)) {
        for (let wi = 0; wi < nWin; wi++) {
          if (val >= job.windowCutoffs[wi]!) job.windowCounts[wi]!++;
        }
      }

      if (job.bucketWidth > 0 && val >= job.minValue) {
        const bStart = Math.floor(val / job.bucketWidth) * job.bucketWidth;
        job.buckets.set(bStart, (job.buckets.get(bStart) ?? 0) + 1);
      }
    }
  }

  // ---- Materialize results (resolve ordinals -> strings ONCE after loop!) ----
  const groupsOut: Record<string, GroupRollupResult> = {};
  for (const job of groupJobs) {
    const omitEmpty = job.spec.omitEmpty === true;
    const minCount = job.spec.minCount ?? 0;

    if (job.fast1D) {
      const d0 = job.dims[0] as Extract<FieldAccessor, { kind: 'packed' }>;
      // Slot 0 = missing/null (`""`), slots 1..card = ordinals 0..card-1
      const add1D = (val: string, cnt: number) => {
        if (cnt === 0) return;
        if (omitEmpty && val === '') return;
        const prev = job.buckets.get(val);
        if (prev) prev.count += cnt;
        else job.buckets.set(val, { key: val, values: [val], count: cnt });
      };
      add1D('', job.fast1D[0]!);
      for (let ord = 0; ord < d0.lane.cardinality; ord++) {
        const cnt = job.fast1D[ord + 1]!;
        if (cnt > 0) add1D(d0.values[ord] ?? '', cnt);
      }
    } else if (job.fast2D) {
      const d0 = job.dims[0] as Extract<FieldAccessor, { kind: 'packed' }>;
      const d1 = job.dims[1] as Extract<FieldAccessor, { kind: 'packed' }>;
      const { counts, stride, card0, card1 } = job.fast2D;
      for (let i0 = 0; i0 <= card0; i0++) {
        const v0 = i0 === 0 ? '' : (d0.values[i0 - 1] ?? '');
        if (omitEmpty && v0 === '') continue;
        const rowOff = i0 * stride;
        for (let i1 = 0; i1 <= card1; i1++) {
          const cnt = counts[rowOff + i1]!;
          if (cnt === 0) continue;
          const v1 = i1 === 0 ? '' : (d1.values[i1 - 1] ?? '');
          if (omitEmpty && v1 === '') continue;
          const key = `${v0}\0${v1}`;
          const prev = job.buckets.get(key);
          if (prev) prev.count += cnt;
          else job.buckets.set(key, { key, values: [v0, v1], count: cnt });
        }
      }
    }

    // Finalize distinctCount and apply minCount filter
    for (const [k, b] of job.buckets) {
      if (b.distinctValues) b.distinctCount = b.distinctValues.size;
      if (minCount > 0 && b.count < minCount) job.buckets.delete(k);
    }

    groupsOut[job.spec.name] = {
      name: job.spec.name,
      groupBy: job.spec.groupBy,
      ...(job.spec.distinctField ? { distinctField: job.spec.distinctField } : {}),
      totalMatched: job.totalMatched,
      buckets: job.buckets,
    };
  }

  const timeOut: Record<string, TimeBucketRollupResult> = {};
  for (const job of timeJobs) {
    const windowsObj: Record<string, number> = {};
    for (let wi = 0; wi < job.windowLabels.length; wi++) {
      windowsObj[job.windowLabels[wi]!] = job.windowCounts[wi]!;
    }
    timeOut[job.spec.name] = {
      name: job.spec.name,
      field: job.spec.field,
      total: job.total,
      windows: windowsObj,
      buckets: job.buckets,
    };
  }

  return { liveDocs, groups: groupsOut, timeBuckets: timeOut };
}

function buildSingleTupleKey(scratch: readonly string[][], nDims: number): string {
  let k = scratch[0]![0]!;
  for (let d = 1; d < nDims; d++) k += '\0' + scratch[d]![0]!;
  return k;
}

function emitCartesian(
  job: CompiledGroupJob,
  dimIdx: number,
  cur: string[],
  omitEmpty: boolean,
  distinctVal: string,
): void {
  if (dimIdx === job.dims.length) {
    const key = cur.join('\0');
    let bucket = job.buckets.get(key);
    if (!bucket) {
      bucket = job.distinctAcc
        ? { key, values: cur.slice(), count: 0, distinctCount: 0, distinctValues: new Set<string>() }
        : { key, values: cur.slice(), count: 0 };
      job.buckets.set(key, bucket);
    }
    bucket.count++;
    if (bucket.distinctValues && distinctVal !== '') bucket.distinctValues.add(distinctVal);
    return;
  }
  const vals = job.dimScratch[dimIdx]!;
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i]!;
    if (omitEmpty && v === '') continue;
    cur.push(v);
    emitCartesian(job, dimIdx + 1, cur, omitEmpty, distinctVal);
    cur.pop();
  }
}

// ---- Multi-Segment Merge -------------------------------------------------------------------------------------------

/**
 * Merges {@link RollupResult}s produced across multiple segments (e.g., base + delta segments whose tombstones
 * were already excluded per segment), preserving exact counts and exact `distinctCount` via `distinctValues` union.
 */
export function mergeRollups(
  results: readonly RollupResult[],
  opts?: { minCount?: Record<string, number> },
): RollupResult {
  const merged: RollupResult = { liveDocs: 0, groups: {}, timeBuckets: {} };
  for (const r of results) {
    merged.liveDocs += r.liveDocs;

    for (const [name, gr] of Object.entries(r.groups)) {
      let dst = merged.groups[name];
      if (!dst) {
        dst = {
          name: gr.name,
          groupBy: gr.groupBy,
          ...(gr.distinctField ? { distinctField: gr.distinctField } : {}),
          totalMatched: 0,
          buckets: new Map(),
        };
        merged.groups[name] = dst;
      }
      dst.totalMatched += gr.totalMatched;
      for (const [k, b] of gr.buckets) {
        const cur = dst.buckets.get(k);
        if (!cur) {
          const dv = b.distinctValues ? new Set(b.distinctValues) : undefined;
          dst.buckets.set(k, {
            key: b.key,
            values: b.values,
            count: b.count,
            ...(dv ? { distinctValues: dv, distinctCount: dv.size } : {}),
          });
        } else {
          cur.count += b.count;
          if (b.distinctValues) {
            cur.distinctValues ??= new Set();
            for (const v of b.distinctValues) cur.distinctValues.add(v);
            cur.distinctCount = cur.distinctValues.size;
          }
        }
      }
    }

    for (const [name, tr] of Object.entries(r.timeBuckets)) {
      let dst = merged.timeBuckets[name];
      if (!dst) {
        dst = { name: tr.name, field: tr.field, total: 0, windows: {}, buckets: new Map() };
        merged.timeBuckets[name] = dst;
      }
      dst.total += tr.total;
      for (const [label, cnt] of Object.entries(tr.windows)) {
        dst.windows[label] = (dst.windows[label] ?? 0) + cnt;
      }
      for (const [bStart, cnt] of tr.buckets) {
        dst.buckets.set(bStart, (dst.buckets.get(bStart) ?? 0) + cnt);
      }
    }
  }

  // Apply post-merge minCount thresholds if requested
  if (opts?.minCount) {
    for (const [name, min] of Object.entries(opts.minCount)) {
      const gr = merged.groups[name];
      if (!gr || min <= 0) continue;
      for (const [k, b] of gr.buckets) {
        if (b.count < min) gr.buckets.delete(k);
      }
    }
  }

  return merged;
}

/**
 * Convenience helper: computes rollups across a list of segments (base + deltas) with per-segment tombstones,
 * applying `minCount` thresholds only AFTER global merge so groups split across segments are never dropped early.
 */
export function computeMultiSegmentRollups(
  segments: readonly { readonly view: RollupSegmentView; readonly tombstones?: RoaringBitmap | ReadonlySet<number> }[],
  specs: RollupSpecs,
): RollupResult {
  const minCountMap: Record<string, number> = {};
  const unprunedGroups = (specs.groups ?? []).map((g) => {
    if (g.minCount && g.minCount > 0) minCountMap[g.name] = g.minCount;
    return g.minCount ? { ...g, minCount: 0 } : g;
  });
  const unprunedSpecs: RollupSpecs = { groups: unprunedGroups, timeBuckets: specs.timeBuckets };
  const partials = segments.map((s) => computeRollups(s.view, unprunedSpecs, s.tombstones));
  return mergeRollups(partials, { minCount: minCountMap });
}
