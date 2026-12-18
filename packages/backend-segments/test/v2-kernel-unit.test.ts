/** Unit tests for the synchronous v2 kernel primitives (filter masks, facet histograms, heaps, comparators). */
import { describe, expect, it } from 'vitest';
import type { FacetValueTable } from '../src/v2/columns.js';
import type { SegmentMetaV2 } from '../src/v2/format.js';
import {
  createJsKernel,
  makeHitCompare,
  TopKHeap,
  valueInRange,
  type KernelHit,
  type SegmentColumnViews,
} from '../src/v2/kernel.js';
import { CONTAINER_ARRAY, CONTAINER_BITMAP, CONTAINER_RUN, RoaringBitmap } from '../src/v2/roaring.js';

const kernel = createJsKernel();

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Column views holding only single-valued wide facet columns (`u32` ordinal + 1 per doc, 0 = missing). */
function wideOnlyViews(nDocs: number, fields: Record<string, { ords: Int32Array; values: string[] }>) {
  const wideFacets = new Map<string, { col: DataView; multi: Uint8Array | null }>();
  const facetTables = new Map<string, FacetValueTable>();
  for (const [field, { ords, values }] of Object.entries(fields)) {
    const col = new DataView(new ArrayBuffer(nDocs * 4));
    const counts = new Uint32Array(values.length);
    for (let d = 0; d < nDocs; d++) {
      const o = ords[d]!;
      col.setUint32(d * 4, o < 0 ? 0 : o + 1, true);
      if (o >= 0) counts[o]!++;
    }
    wideFacets.set(field, { col, multi: null });
    facetTables.set(field, { field, values, counts });
  }
  const cols: SegmentColumnViews = {
    meta: { packedFacets: { recordBytes: 0, lanes: [] } } as unknown as SegmentMetaV2,
    packedFacets: null,
    wideFacets,
    facetTables,
    sortCols: new Map(),
    geo: null,
    zones: null,
    orderTable: null,
    isPrimarySort: false,
  };
  return cols;
}

function naiveCounts(docs: Iterable<number>, ords: Int32Array, values: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const d of docs) {
    const o = ords[d]!;
    if (o >= 0) m.set(values[o]!, (m.get(values[o]!) ?? 0) + 1);
  }
  return m;
}

describe('countFacets over wide single-valued columns', () => {
  const nDocs = 140_000; // three 65,536-doc chunks
  const r = rng(7);
  const values = Array.from({ length: 50 }, (_, i) => `v${i}`);
  const ords = new Int32Array(nDocs);
  for (let d = 0; d < nDocs; d++) ords[d] = r() < 0.1 ? -1 : Math.floor(r() * values.length);
  const cols = wideOnlyViews(nDocs, { org: { ords, values } });

  const sparse = [3, 17, 4095, 65_536, 70_001, 139_999];
  const everyOther = Array.from({ length: 32_768 }, (_, i) => 65_536 + i * 2); // bitmap container
  const contiguous = Array.from({ length: 10_000 }, (_, i) => 70_000 + i); // run container
  const cases: Array<[string, number[], number]> = [
    ['array', sparse, CONTAINER_ARRAY],
    ['bitmap', everyOther, CONTAINER_BITMAP],
    ['run', contiguous, CONTAINER_RUN],
  ];
  for (const [label, docs, type] of cases) {
    it(`${label} container mask`, () => {
      const mask = RoaringBitmap.fromSorted(docs);
      expect(mask.chunks.some((c) => c.container.type === type)).toBe(true);
      const got = kernel.countFacets(nDocs, mask, ['org'], cols);
      expect(got.get('org')).toEqual(naiveCounts(docs, ords, values));
    });
  }

  it('mixed containers across chunks', () => {
    const docs = [...sparse.filter((d) => d < 65_536), ...everyOther.slice(0, 100), ...contiguous].sort(
      (a, b) => a - b,
    );
    const uniq = [...new Set(docs)];
    const got = kernel.countFacets(nDocs, RoaringBitmap.fromSorted(uniq), ['org'], cols);
    expect(got.get('org')).toEqual(naiveCounts(uniq, ords, values));
  });

  it('unfiltered uses whole-segment table counts', () => {
    const got = kernel.countFacets(nDocs, null, ['org'], cols);
    expect(got.get('org')).toEqual(
      naiveCounts(
        Array.from({ length: nDocs }, (_, i) => i),
        ords,
        values,
      ),
    );
  });

  it('unknown facets, empty masks and empty segments yield empty maps', () => {
    const got = kernel.countFacets(nDocs, RoaringBitmap.fromSorted([1, 2]), ['nope'], cols);
    expect(got.get('nope')).toEqual(new Map());
    expect(kernel.countFacets(nDocs, RoaringBitmap.EMPTY, ['org'], cols).get('org')).toEqual(new Map());
    expect(kernel.countFacets(0, null, ['org'], cols).size).toBe(0);
    expect(kernel.countFacets(nDocs, null, [], cols).size).toBe(0);
  });
});

describe('evalFilterMask', () => {
  const bm = (xs: number[]) => RoaringBitmap.fromSorted(xs);
  it('returns null when nothing constrains the segment', () => {
    expect(kernel.evalFilterMask(10, [], [], null)).toBeNull();
    expect(kernel.evalFilterMask(10, [], [RoaringBitmap.EMPTY], RoaringBitmap.EMPTY)).toBeNull();
  });
  it('returns EMPTY for empty segments and empty intersections', () => {
    expect(kernel.evalFilterMask(0, [], [], null)!.isEmpty).toBe(true);
    expect(kernel.evalFilterMask(10, [bm([1, 2]), bm([3])], [], null)!.isEmpty).toBe(true);
    expect(kernel.evalFilterMask(3, [], [bm([0, 1, 2])], null)!.isEmpty).toBe(true);
    expect(kernel.evalFilterMask(3, [bm([1])], [], bm([1]))!.isEmpty).toBe(true);
  });
  it('intersects required, subtracts excluded and tombstones', () => {
    const m = kernel.evalFilterMask(10, [bm([1, 2, 3, 4, 5]), bm([2, 3, 4, 5, 6])], [bm([3])], bm([5]));
    expect(m!.toArray()).toEqual([2, 4]);
    expect(kernel.evalFilterMask(5, [], [bm([1])], bm([3]))!.toArray()).toEqual([0, 2, 4]);
  });
});

describe('applyRowFilters', () => {
  it('passes the mask through when there are no row filters and short-circuits empty masks', () => {
    const cols = wideOnlyViews(4, {});
    const m = RoaringBitmap.fromSorted([1]);
    expect(kernel.applyRowFilters(4, m, [], null, cols).mask).toBe(m);
    const r = kernel.applyRowFilters(4, RoaringBitmap.EMPTY, [{ op: 'range', field: 'x', gte: 1 }], null, cols);
    expect(r.mask!.isEmpty).toBe(true);
  });
  it('a range on a field without a sort column matches nothing', () => {
    const cols = wideOnlyViews(4, {});
    const r = kernel.applyRowFilters(4, null, [{ op: 'range', field: 'x', gte: 1 }], null, cols);
    expect(r.mask!.isEmpty).toBe(true);
  });
});

describe('valueInRange', () => {
  it('compares numbers numerically and anything else as strings (core semantics)', () => {
    expect(valueInRange(null, { op: 'range', field: 'f', gte: 0 })).toBe(false);
    expect(valueInRange(5, { op: 'range', field: 'f', gt: 4, lt: 6 })).toBe(true);
    expect(valueInRange(5, { op: 'range', field: 'f', gt: 5 })).toBe(false);
    expect(valueInRange(5, { op: 'range', field: 'f', lte: 5, gte: 5 })).toBe(true);
    expect(valueInRange(10, { op: 'range', field: 'f', lt: '9' })).toBe(true); // '10' < '9' as strings
    expect(valueInRange('b', { op: 'range', field: 'f', gte: 'a', lt: 'c' })).toBe(true);
    expect(valueInRange('zzz', { op: 'range', field: 'f', gte: 5 })).toBe(true);
    expect(valueInRange('b', { op: 'range', field: 'f', lte: 'a' })).toBe(false);
  });
});

describe('TopKHeap + makeHitCompare', () => {
  const hit = (o: number, d: number, s: number, v: KernelHit['v'] = null): KernelHit => ({
    o,
    d,
    s,
    v,
    vin: false,
    vnot: false,
    cov: 1,
  });

  it('keeps the best k by score, ties broken by segment then doc', () => {
    const cmp = makeHitCompare('score', []);
    const heap = new TopKHeap(3, cmp);
    const r = rng(3);
    const all: KernelHit[] = [];
    for (let i = 0; i < 200; i++) {
      const h = hit(Math.floor(r() * 3), i, Math.floor(r() * 10));
      all.push(h);
      heap.offer(h);
    }
    expect(heap.full).toBe(true);
    expect(heap.size).toBe(3);
    expect(heap.sorted()).toEqual([...all].sort(cmp).slice(0, 3));
    expect(heap.worst()).toEqual([...all].sort(cmp)[2]);
  });

  it('k = 0 keeps nothing', () => {
    const heap = new TopKHeap(0, makeHitCompare('doc', []));
    heap.offer(hit(0, 0, 1));
    expect(heap.size).toBe(0);
    expect(heap.sorted()).toEqual([]);
  });

  it('sort rank puts nulls last in both directions', () => {
    const asc = makeHitCompare('sort', [{ field: 'x', dir: 'asc' }]);
    const desc = makeHitCompare('sort', [{ field: 'x', dir: 'desc' }]);
    const hs = [hit(0, 0, 0, [null]), hit(0, 1, 0, [2]), hit(0, 2, 0, ['a']), hit(0, 3, 0, [1])];
    expect([...hs].sort(asc).map((h) => h.d)).toEqual([3, 1, 2, 0]);
    expect([...hs].sort(desc).map((h) => h.d)).toEqual([2, 1, 3, 0]);
    // Missing tuple behaves like all-null; doc rank ignores scores.
    expect(asc(hit(0, 0, 0, null), hit(0, 1, 0, [1]))).toBeGreaterThan(0);
    expect(makeHitCompare('doc', [])(hit(1, 0, 9), hit(0, 5, 0))).toBeGreaterThan(0);
  });
});
