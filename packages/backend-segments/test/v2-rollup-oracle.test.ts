/**
 * Differential tests for v2 rollups: every group-by path (fast 1D / 2D packed lanes, general N-D, multi-valued
 * cartesian, distinct counts) and time buckets are compared against a brute-force oracle over random rows with
 * nulls, empty strings, tombstones, `where` bitmaps and `whereEq` filters, single- and multi-segment.
 */
import { describe, expect, it } from 'vitest';
import {
  decodeStringTable,
  encodeFacetColumns,
  encodeSortColumn,
  SortColumnView,
  type FacetValueTable,
} from '../src/v2/columns.js';
import { RoaringBitmap } from '../src/v2/roaring.js';
import {
  computeMultiSegmentRollups,
  computeRollups,
  type GroupRollupSpec,
  type RollupEqFilter,
  type RollupSegmentView,
  type TimeBucketRollupSpec,
} from '../src/v2/rollup.js';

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

interface Row {
  region: string | null;
  cat: string | null;
  tags: string[];
  org: string | null;
  score: number | null;
  ts: number | null;
}

function makeRows(seed: number, n: number): Row[] {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  return Array.from({ length: n }, () => ({
    region: r() < 0.1 ? null : pick(['CA', 'TX', 'NY', '', 'WA']),
    cat: r() < 0.05 ? null : `c${Math.floor(r() * 12)}`,
    tags: ['a', 'b', 'c', 'd'].filter(() => r() < 0.35),
    org: r() < 0.1 ? null : `org${Math.floor(r() * 30)}`,
    score: r() < 0.1 ? null : Math.floor(r() * 50),
    ts: r() < 0.05 ? null : 1000 + Math.floor(r() * 100) - 20,
  }));
}

function buildView(rows: readonly Row[]): RollupSegmentView {
  const n = rows.length;
  const facets = encodeFacetColumns(n, [
    { field: 'region', values: rows.map((x) => x.region) },
    { field: 'cat', values: rows.map((x) => x.cat) },
    { field: 'tags', values: rows.map((x) => x.tags) },
  ]);
  const facetTables = new Map<string, FacetValueTable>(facets.tables.map((t) => [t.field, t]));
  const wideFacets = new Map<string, { col: Uint8Array; multi?: Uint8Array | null }>();
  for (const wm of facets.wideMeta) {
    wideFacets.set(wm.field, { col: facets.wideCols.get(wm.field)!, multi: facets.wideMulti.get(wm.field) ?? null });
  }
  const sortCols = new Map<string, SortColumnView>();
  for (const f of ['org', 'score', 'ts'] as const) {
    const enc = encodeSortColumn(
      f,
      rows.map((x) => x[f]),
    );
    sortCols.set(
      f,
      new SortColumnView(enc.meta, enc.bytes, enc.stringTable ? decodeStringTable(enc.stringTable) : null),
    );
  }
  return {
    docs: n,
    packedFacets: facets.packedMeta,
    packedBytes: facets.packedBytes,
    facetTables,
    wideFacets,
    sortCols,
  };
}

/** Values a field contributes for one row ('' for missing). */
function valuesOf(row: Row, field: string): string[] {
  if (field === 'tags') return row.tags.length ? [...new Set(row.tags)] : [''];
  if (!(field in row)) return [''];
  const v = row[field as keyof Row] as string | number | null;
  return [v === null ? '' : String(v)];
}

function eqMatches(row: Row, f: RollupEqFilter): boolean {
  if (typeof f.value === 'number') {
    const v = row[f.field as keyof Row];
    return typeof v === 'number' && v === f.value;
  }
  const vals = valuesOf(row, f.field);
  return vals.includes(f.value);
}

function oracleGroup(rows: Row[], live: (i: number) => boolean, spec: GroupRollupSpec) {
  const buckets = new Map<string, { count: number; distinct: Set<string> }>();
  let totalMatched = 0;
  rows.forEach((row, i) => {
    if (!live(i)) return;
    if (spec.where && !spec.where.has(i)) return;
    if (spec.whereEq && !spec.whereEq.every((f) => eqMatches(row, f))) return;
    totalMatched++;
    const dims = spec.groupBy.map((f) => valuesOf(row, f));
    if (spec.omitEmpty && dims.some((d) => d.length === 1 && d[0] === '')) return;
    let tuples: string[][] = [[]];
    for (const d of dims) {
      const vals = spec.omitEmpty ? d.filter((x) => x !== '') : d;
      tuples = tuples.flatMap((t) => vals.map((v) => [...t, v]));
    }
    const distinct = spec.distinctField ? valuesOf(row, spec.distinctField)[0]! : '';
    for (const t of tuples) {
      const key = t.join('\0');
      const b = buckets.get(key) ?? { count: 0, distinct: new Set<string>() };
      b.count++;
      if (distinct !== '') b.distinct.add(distinct);
      buckets.set(key, b);
    }
  });
  for (const [k, b] of buckets) if (spec.minCount && b.count < spec.minCount) buckets.delete(k);
  return { totalMatched, buckets };
}

function oracleTime(rows: Row[], live: (i: number) => boolean, spec: TimeBucketRollupSpec) {
  let total = 0;
  const windows: Record<string, number> = {};
  for (const w of spec.windows ?? []) windows[w.label] = 0;
  const buckets = new Map<number, number>();
  rows.forEach((row, i) => {
    if (!live(i)) return;
    if (spec.where && !spec.where.has(i)) return;
    if (spec.whereEq && !spec.whereEq.every((f) => eqMatches(row, f))) return;
    const v = row[spec.field as keyof Row];
    if (typeof v !== 'number') return;
    total++;
    if (spec.allowFuture !== false || v <= spec.now) {
      for (const w of spec.windows ?? []) if (v >= spec.now - w.span) windows[w.label]!++;
    }
    if (spec.bucketWidth && v >= (spec.minValue ?? -Infinity)) {
      const b = Math.floor(v / spec.bucketWidth) * spec.bucketWidth;
      buckets.set(b, (buckets.get(b) ?? 0) + 1);
    }
  });
  return { total, windows, buckets };
}

const N = 1500;
const rows = makeRows(1, N);
const view = buildView(rows);
const r = rng(2);
const tomb = RoaringBitmap.fromSorted(Array.from({ length: N }, (_, i) => i).filter(() => r() < 0.1));
const where = RoaringBitmap.fromSorted(Array.from({ length: N }, (_, i) => i).filter(() => r() < 0.5));

const GROUPS: GroupRollupSpec[] = [];
const dimsList: string[][] = [
  ['region'],
  ['cat'],
  ['region', 'cat'],
  ['tags'],
  ['org'],
  ['score'],
  ['missingField'],
  ['region', 'tags'],
  ['tags', 'org', 'cat'],
];
const filters: Array<Pick<GroupRollupSpec, 'where' | 'whereEq' | 'omitEmpty' | 'distinctField' | 'minCount'>> = [
  {},
  { omitEmpty: true },
  { distinctField: 'org' },
  { distinctField: 'tags', minCount: 20 },
  { where },
  { where: RoaringBitmap.EMPTY },
  { whereEq: [{ field: 'region', value: 'CA' }] },
  { whereEq: [{ field: 'region', value: 'nowhere' }] },
  { whereEq: [{ field: 'tags', value: 'b' }] },
  { whereEq: [{ field: 'tags', value: '' }] },
  { whereEq: [{ field: 'region', value: '' }] },
  { whereEq: [{ field: 'score', value: 7 }] },
  { whereEq: [{ field: 'org', value: 'org3' }] },
  { whereEq: [{ field: 'org', value: '' }] },
  { whereEq: [{ field: 'missingField', value: '' }] },
  { whereEq: [{ field: 'missingField', value: 'x' }] },
  { whereEq: [{ field: 'cat', value: 'c1' }], where, omitEmpty: true, distinctField: 'region' },
];
let gi = 0;
for (const dims of dimsList) {
  for (const f of filters) GROUPS.push({ name: `g${gi++}`, groupBy: dims, ...f });
}

const TIMES: TimeBucketRollupSpec[] = [
  {
    name: 't0',
    field: 'ts',
    now: 1050,
    windows: [
      { label: '10', span: 10 },
      { label: '50', span: 50 },
    ],
    bucketWidth: 7,
  },
  {
    name: 't1',
    field: 'ts',
    now: 1050,
    windows: [{ label: '10', span: 10 }],
    allowFuture: false,
    bucketWidth: 5,
    minValue: 1000,
  },
  {
    name: 't2',
    field: 'score',
    now: 25,
    windows: [{ label: 'w', span: 5 }],
    where,
    whereEq: [{ field: 'region', value: 'TX' }],
  },
  { name: 't3', field: 'nope', now: 0, windows: [{ label: 'w', span: 5 }] },
];

function expectGroups(got: ReturnType<typeof computeRollups>, live: (i: number) => boolean) {
  for (const spec of GROUPS) {
    const want = oracleGroup(rows, live, spec);
    const g = got.groups[spec.name]!;
    const label = `${spec.name} ${JSON.stringify({ ...spec, where: spec.where ? spec.where.cardinality() : undefined })}`;
    expect(g.totalMatched, label).toBe(want.totalMatched);
    expect(new Map([...g.buckets].map(([k, b]) => [k, b.count])), label).toEqual(
      new Map([...want.buckets].map(([k, b]) => [k, b.count])),
    );
    if (spec.distinctField) {
      for (const [k, b] of g.buckets) expect(b.distinctCount, `${label} ${k}`).toBe(want.buckets.get(k)!.distinct.size);
    }
    for (const [k, b] of g.buckets) expect(b.values.join('\0')).toBe(k);
  }
}

function expectTimes(got: ReturnType<typeof computeRollups>, live: (i: number) => boolean) {
  for (const spec of TIMES) {
    const want = oracleTime(rows, live, spec);
    const t = got.timeBuckets[spec.name]!;
    expect(t.total, spec.name).toBe(want.total);
    expect(t.windows, spec.name).toEqual(want.windows);
    expect(t.buckets, spec.name).toEqual(want.buckets);
  }
}

describe('v2 rollups vs brute-force oracle', { timeout: 60_000 }, () => {
  it('single segment, no tombstones', () => {
    const got = computeRollups(view, { groups: GROUPS, timeBuckets: TIMES });
    expect(got.liveDocs).toBe(N);
    expectGroups(got, () => true);
    expectTimes(got, () => true);
  });

  it('single segment with Roaring tombstones and with a Set of tombstones', () => {
    const live = (i: number) => !tomb.has(i);
    const a = computeRollups(view, { groups: GROUPS, timeBuckets: TIMES }, tomb);
    expect(a.liveDocs).toBe(N - tomb.cardinality());
    expectGroups(a, live);
    expectTimes(a, live);
    const b = computeRollups(view, { groups: GROUPS, timeBuckets: TIMES }, new Set(tomb.toArray()));
    expectGroups(b, live);
    expect(computeRollups(view, {}, RoaringBitmap.EMPTY).liveDocs).toBe(N);
    expect(computeRollups(view, {}, new Set()).liveDocs).toBe(N);
  });

  it('splitting rows into segments and merging gives the same result (minCount applied after the merge)', () => {
    const cut = 1234;
    const seg = (from: number, to: number) => {
      const sub = rows.slice(from, to);
      const t = tomb
        .toArray()
        .filter((d) => d >= from && d < to)
        .map((d) => d - from);
      return { view: buildView(sub), tombstones: RoaringBitmap.fromSorted(t) };
    };
    const specs = { groups: GROUPS.filter((g) => !g.where), timeBuckets: TIMES.filter((t) => !t.where) };
    const merged = computeMultiSegmentRollups([seg(0, cut), seg(cut, N)], specs);
    const whole = computeRollups(view, { groups: specs.groups, timeBuckets: specs.timeBuckets }, tomb);
    expect(merged.liveDocs).toBe(whole.liveDocs);
    for (const g of specs.groups) {
      const a = merged.groups[g.name]!;
      const b = whole.groups[g.name]!;
      expect(a.totalMatched).toBe(b.totalMatched);
      expect(new Map([...a.buckets].map(([k, x]) => [k, [x.count, x.distinctCount]]))).toEqual(
        new Map([...b.buckets].map(([k, x]) => [k, [x.count, x.distinctCount]])),
      );
    }
    for (const t of specs.timeBuckets) expect(merged.timeBuckets[t.name]).toEqual(whole.timeBuckets[t.name]);
  });
});

describe('v2 rollup whereEq on empty values', () => {
  // Regression: on a packed facet that also holds a literal "" value, `whereEq: ''` matched only the literal ""
  // docs and dropped the missing (null) ones, unlike every other column kind and the group-by key ('' for both).
  it('matches missing and literal "" values alike on packed facets', () => {
    const rs: Row[] = [
      { region: null, cat: 'x', tags: [], org: null, score: null, ts: null },
      { region: '', cat: 'x', tags: [], org: null, score: null, ts: null },
      { region: 'CA', cat: 'x', tags: [], org: null, score: null, ts: null },
    ];
    const v = buildView(rs);
    const res = computeRollups(v, {
      groups: [{ name: 'g', groupBy: ['cat'], whereEq: [{ field: 'region', value: '' }] }],
    });
    expect(res.groups.g!.totalMatched).toBe(2);
  });
});
