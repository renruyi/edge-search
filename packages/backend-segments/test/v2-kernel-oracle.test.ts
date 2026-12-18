/**
 * Differential tests for the v2 kernel: a multi-segment index (deltas, updates, tombstones) is queried with every
 * browse / sort strategy (doc order, primary sort, `ord.<key>` permutation, bounded heaps, `_distance`), keyword +
 * range + geo filters, text AND/OR queries and exclusions, and compared against a brute-force oracle built from
 * `@edge-search/core` filter semantics. Results are paged with cursors to the end, so cursor seeks are covered too.
 */
import {
  compareValues,
  distanceKm,
  matchesFilters,
  normalizeFilters,
  resolveSchema,
  sortValue,
  type FilterCondition,
  type NearFilter,
  type SearchRequest,
  type SearchSchema,
  type SortKey,
} from '@edge-search/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { SegmentsV2Index } from '../src/v2/index.js';
import { memoryStoreV2 } from '../src/v2/store.js';

type Item = {
  id: string;
  title: string;
  cat: string;
  org: string;
  tags: string[];
  price?: number;
  name?: string;
  rating: number;
  code?: number | string;
  lat?: number;
  lng?: number;
};

const SCHEMA: SearchSchema<Item> = {
  id: 'id',
  fields: { title: {} },
  filterable: ['cat', 'org', 'tags'],
  facets: ['cat', 'org', 'tags'],
  sortable: ['price', 'name', 'rating', 'code'],
  geo: { lat: 'lat', lng: 'lng' },
};
const RESOLVED = resolveSchema(SCHEMA);

/** Deterministic PRNG (mulberry32). */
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

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'golf', 'hotel', 'kilo', 'lima', 'oscar', 'zulu'];
const CATS = ['books', 'games', 'tools', 'music', 'garden'];
const TAGS = ['new', 'sale', 'gift', 'eco', 'local', 'bulk'];

function makeItem(r: () => number, id: string): Item {
  const nWords = 1 + Math.floor(r() * 4);
  const words: string[] = [];
  // Skewed word distribution: `alpha` is common, `zulu` rare.
  for (let i = 0; i < nWords; i++) words.push(WORDS[Math.floor(r() * r() * WORDS.length)]!);
  const tags = TAGS.filter(() => r() < 0.3);
  const it: Item = {
    id,
    title: words.join(' '),
    cat: CATS[Math.floor(r() * CATS.length)]!,
    org: `org${Math.floor(r() * 300)}`,
    tags,
    rating: Math.round(r() * 500) / 100,
  };
  if (r() < 0.85) it.price = Math.floor(r() * 2000) - 200; // negatives + duplicates
  if (r() < 0.8) it.name = `n${String(Math.floor(r() * 400)).padStart(3, '0')}`;
  const c = r();
  if (c < 0.4) it.code = Math.floor(r() * 50);
  else if (c < 0.7) it.code = `c${Math.floor(r() * 20)}`;
  if (r() < 0.7) {
    it.lat = 40 + r() * 2;
    it.lng = -74 + r() * 2;
  }
  return it;
}

const model = new Map<string, Item>();
let ix: SegmentsV2Index<Item>;

beforeAll(async () => {
  const r = rng(0x5eed);
  ix = new SegmentsV2Index<Item>({
    store: memoryStoreV2(),
    name: 'oracle',
    schema: SCHEMA,
    primarySort: [{ field: 'price', dir: 'desc' }],
    secondaryOrders: [[{ field: 'name' }], [{ field: 'rating', dir: 'desc' }]],
    pages: { pageSize: 4096 },
  });
  const batches = [420, 260, 70];
  let next = 0;
  for (const size of batches) {
    const batch: Item[] = [];
    for (let i = 0; i < size; i++) {
      // Later batches rewrite some earlier ids (tombstones in older segments).
      const id = next > 0 && r() < 0.15 ? `d${Math.floor(r() * next)}` : `d${next++}`;
      const item = makeItem(r, id);
      batch.push(item);
    }
    const dedup = new Map(batch.map((b) => [b.id, b]));
    await ix.upsert(dedup.values());
    for (const [id, item] of dedup) model.set(id, item);
  }
  const removed = [...model.keys()].filter(() => r() < 0.05);
  await ix.remove(removed);
  for (const id of removed) model.delete(id);
}, 60_000);

function tokens(s: string): string[] {
  return s.toLowerCase().split(/\s+/).filter(Boolean);
}

function sortTuple(d: Item, sort: readonly SortKey[], near?: NearFilter): Array<number | string | null> {
  return sort.map((k) => {
    if (k.field === '_distance') {
      if (!near || d.lat === undefined || d.lng === undefined) return null;
      return distanceKm(near, d.lat, d.lng);
    }
    return sortValue((d as Record<string, unknown>)[k.field]);
  });
}

function compareTuples(
  a: Array<number | string | null>,
  b: Array<number | string | null>,
  sort: readonly SortKey[],
): number {
  for (let i = 0; i < sort.length; i++) {
    const x = a[i] ?? null;
    const y = b[i] ?? null;
    const c = compareValues(x, y);
    if (c !== 0) return sort[i]!.dir === 'desc' && x !== null && y !== null ? -c : c;
  }
  return 0;
}

interface OracleQuery {
  words?: string[];
  mode?: 'and' | 'or';
  notWords?: string[];
  filters?: Record<string, FilterCondition>;
  near?: NearFilter;
}

function oracle(q: OracleQuery): Item[] {
  const nf = normalizeFilters(RESOLVED, q.filters);
  return [...model.values()].filter((d) => {
    if (!matchesFilters(d, nf)) return false;
    const toks = tokens(d.title);
    if (q.words && q.words.length > 0) {
      const hit = q.words.map((w) => toks.includes(w));
      if (q.mode === 'or' ? !hit.some(Boolean) : !hit.every(Boolean)) return false;
    }
    if (q.notWords?.some((w) => toks.includes(w))) return false;
    if (q.near) {
      if (d.lat === undefined || d.lng === undefined) return false;
      if (distanceKm(q.near, d.lat, d.lng) > q.near.radiusKm) return false;
    }
    return true;
  });
}

async function pageAll(req: SearchRequest, limit: number) {
  const hits: Array<{ id: string; sort?: Array<number | string | null> }> = [];
  let cursor: string | undefined;
  const first = await ix.search({ ...req, limit, prefix: false, fuzzy: false });
  let res = first;
  for (let guard = 0; guard < 500; guard++) {
    for (const h of res.hits) hits.push({ id: h.id, sort: h.sort });
    if (!res.cursor) break;
    cursor = res.cursor;
    res = await ix.search({ ...req, limit, cursor, prefix: false, fuzzy: false });
  }
  return { first, hits };
}

function queryString(q: OracleQuery): string {
  return [...(q.words ?? []), ...(q.notWords ?? []).map((w) => `-${w}`)].join(' ');
}

const FILTERS: Array<{ label: string; filters?: Record<string, FilterCondition>; near?: NearFilter }> = [
  { label: 'none' },
  { label: 'keyword eq (narrow)', filters: { cat: 'tools' } },
  { label: 'keyword any + not', filters: { cat: { any: ['books', 'games', 'music'] }, tags: { not: ['sale'] } } },
  { label: 'multi-valued all', filters: { tags: { all: ['new', 'gift'] } } },
  { label: 'numeric range', filters: { price: { gte: 100, lt: 900 } } },
  { label: 'string range', filters: { name: { gt: 'n100', lte: 'n250' } } },
  { label: 'mixed-column numeric range', filters: { code: { gte: 10 } } },
  { label: 'range + keyword', filters: { rating: { gt: 2.5 }, cat: { not: ['garden'] } } },
];

const SORTS: Array<{ label: string; sort: SortKey[] }> = [
  { label: 'primary price desc', sort: [{ field: 'price', dir: 'desc' }] },
  { label: 'ord.name asc', sort: [{ field: 'name' }] },
  { label: 'ord.rating desc', sort: [{ field: 'rating', dir: 'desc' }] },
  { label: 'price asc (heap)', sort: [{ field: 'price', dir: 'asc' }] },
  { label: 'name desc (string heap)', sort: [{ field: 'name', dir: 'desc' }] },
  { label: 'mixed column asc', sort: [{ field: 'code' }] },
  {
    label: 'multi-key rating+name',
    sort: [
      { field: 'rating', dir: 'asc' },
      { field: 'name', dir: 'desc' },
    ],
  },
  {
    label: 'multi-key name+price',
    sort: [
      { field: 'name', dir: 'asc' },
      { field: 'price', dir: 'desc' },
    ],
  },
];

function expectSameSet(got: Array<{ id: string }>, want: Item[]): void {
  const ids = got.map((h) => h.id);
  expect(new Set(ids).size, 'duplicate hits across pages').toBe(ids.length);
  expect([...ids].sort()).toEqual(want.map((d) => d.id).sort());
}

describe('v2 kernel vs brute-force oracle', () => {
  it('index holds the expected live document count', async () => {
    expect(await ix.count()).toBe(model.size);
  });

  describe('browse in doc order', () => {
    for (const f of FILTERS) {
      it(`filter: ${f.label}`, async () => {
        const want = oracle({ filters: f.filters, near: f.near });
        const { first, hits } = await pageAll({ filters: f.filters, near: f.near }, 37);
        expect(first.total).toBe(want.length);
        expect(first.totalExact).toBe(true);
        expectSameSet(hits, want);
      });
    }
  });

  describe('exact sorts paged by cursor', () => {
    for (const s of SORTS) {
      for (const f of FILTERS) {
        for (const limit of [7, 64]) {
          it(`${s.label} | ${f.label} | limit ${limit}`, async () => {
            const want = oracle({ filters: f.filters });
            const { first, hits } = await pageAll({ filters: f.filters, sort: s.sort }, limit);
            expect(first.total).toBe(want.length);
            expectSameSet(hits, want);
            const wantTuples = want.map((d) => sortTuple(d, s.sort)).sort((a, b) => compareTuples(a, b, s.sort));
            expect(hits.map((h) => h.sort)).toEqual(wantTuples);
          });
        }
      }
    }
  });

  describe('text queries', () => {
    const TEXT: OracleQuery[] = [
      { words: ['alpha'] },
      { words: ['zulu'] },
      { words: ['alpha', 'bravo'] },
      { words: ['bravo', 'charlie', 'delta'] },
      { words: ['alpha'], notWords: ['bravo'] },
      { words: ['charlie'], notWords: ['alpha', 'delta'] },
    ];
    for (const q of TEXT) {
      for (const f of FILTERS.slice(0, 6)) {
        it(`"${queryString(q)}" | ${f.label} (relevance)`, async () => {
          const want = oracle({ ...q, filters: f.filters });
          const { first, hits } = await pageAll({ q: queryString(q), filters: f.filters }, 25);
          if (want.length === 0 && (q.words?.length ?? 0) > 1) return; // AND → OR fallback, covered below
          expect(first.total).toBe(want.length);
          expectSameSet(hits, want);
        });
        for (const s of SORTS.slice(0, 5)) {
          it(`"${queryString(q)}" | ${f.label} | ${s.label}`, async () => {
            const want = oracle({ ...q, filters: f.filters });
            if (want.length === 0 && (q.words?.length ?? 0) > 1) return;
            const { first, hits } = await pageAll({ q: queryString(q), filters: f.filters, sort: s.sort }, 9);
            expect(first.total).toBe(want.length);
            expectSameSet(hits, want);
            const wantTuples = want.map((d) => sortTuple(d, s.sort)).sort((a, b) => compareTuples(a, b, s.sort));
            expect(hits.map((h) => h.sort)).toEqual(wantTuples);
          });
        }
      }
    }

    it('falls back to OR mode when no document has every word', async () => {
      const q: OracleQuery = { words: ['zulu', 'oscar', 'kilo', 'lima'] };
      const and = oracle(q);
      if (and.length > 0) return; // corpus has an AND match; fallback not exercised
      const want = oracle({ ...q, mode: 'or' });
      const { first, hits } = await pageAll({ q: queryString(q) }, 50);
      expect(first.total).toBe(want.length);
      expectSameSet(hits, want);
    });
  });

  describe('facets', () => {
    function oracleFacets(items: Item[], field: 'cat' | 'org' | 'tags'): Record<string, number> {
      const out: Record<string, number> = {};
      for (const d of items) {
        const v = d[field];
        for (const x of new Set(Array.isArray(v) ? v : [v])) out[x] = (out[x] ?? 0) + 1;
      }
      return out;
    }
    const cases: Array<{ label: string; q?: OracleQuery; filters?: Record<string, FilterCondition> }> = [
      { label: 'unfiltered browse' },
      { label: 'filtered browse', filters: { cat: { any: ['books', 'tools'] } } },
      { label: 'range-filtered browse', filters: { price: { lt: 500 } } },
      { label: 'text', q: { words: ['alpha'] } },
      { label: 'text + filter', q: { words: ['bravo'] }, filters: { tags: 'eco' } },
    ];
    for (const c of cases) {
      it(c.label, async () => {
        const want = oracle({ ...c.q, filters: c.filters });
        const res = await ix.search({
          q: c.q ? queryString(c.q) : undefined,
          filters: c.filters,
          facets: ['cat', 'org', 'tags'],
          facetLimit: 1000,
          prefix: false,
          fuzzy: false,
        });
        expect(res.facetsExact).toBe(true);
        for (const f of ['cat', 'org', 'tags'] as const) expect(res.facets[f]).toEqual(oracleFacets(want, f));
      });
    }
  });

  describe('geo radius', () => {
    const near: NearFilter = { lat: 41, lng: -73, radiusKm: 60 };
    // f32 equirectangular distances differ from haversine by < 0.002 km; ignore docs right on the circle.
    const fuzzyEdge = (d: Item) =>
      d.lat !== undefined && Math.abs(distanceKm(near, d.lat, d.lng!) - near.radiusKm) < 0.05;

    it('near filter matches the oracle and _distance sorts ascending', async () => {
      const want = oracle({ near }).filter((d) => !fuzzyEdge(d));
      const { hits } = await pageAll({ near, sort: [{ field: '_distance' }] }, 11);
      const got = hits.filter((h) => !fuzzyEdge(model.get(h.id)!));
      expectSameSet(got, want);
      const dists = hits.map((h) => h.sort![0] as number);
      for (let i = 1; i < dists.length; i++) expect(dists[i]!).toBeGreaterThanOrEqual(dists[i - 1]!);
      for (const h of hits) {
        const d = model.get(h.id)!;
        expect(Math.abs((h.sort![0] as number) - distanceKm(near, d.lat!, d.lng!))).toBeLessThan(0.01);
      }
    });

    it('_distance desc + keyword filter + text', async () => {
      const q: OracleQuery = { words: ['alpha'], filters: { cat: { not: ['books'] } }, near };
      const want = oracle(q).filter((d) => !fuzzyEdge(d));
      const { hits } = await pageAll(
        { q: 'alpha', filters: q.filters, near, sort: [{ field: '_distance', dir: 'desc' }] },
        6,
      );
      expectSameSet(
        hits.filter((h) => !fuzzyEdge(model.get(h.id)!)),
        want,
      );
      const dists = hits.map((h) => h.sort![0] as number);
      for (let i = 1; i < dists.length; i++) expect(dists[i]!).toBeLessThanOrEqual(dists[i - 1]!);
    });
  });
});
