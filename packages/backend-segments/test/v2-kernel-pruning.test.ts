/**
 * Block-Max WAND / MaxScore safety: an index that stops exact counting after one match (so it prunes blocks and
 * superblocks as soon as Top-K is full) must return exactly the same ranked hits as one that never prunes.
 * Also covers multi-part leads (prefix expansions) whose candidate windows outgrow the kernel scratch buffers.
 */
import type { SearchRequest, SearchSchema } from '@edge-search/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { SegmentsV2Index } from '../src/v2/index.js';
import { memoryStoreV2 } from '../src/v2/store.js';

type Doc = { id: string; title: string; body: string; kind: string; rank: number };

const SCHEMA: SearchSchema<Doc> = {
  id: 'id',
  fields: { title: { weight: 3 }, body: {} },
  filterable: ['kind'],
  sortable: ['rank'],
};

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

const VOCAB = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'golf', 'hotel', 'india', 'kilo', 'lima'];
const N = 24_000; // > 2 superblocks (64 × 128 docs) for the common terms

function makeDocs(seed: number, offset: number, n: number): Doc[] {
  const r = rng(seed);
  const docs: Doc[] = [];
  for (let i = 0; i < n; i++) {
    const pick = () => VOCAB[Math.floor(r() * r() * VOCAB.length)]!;
    const title = Array.from({ length: 1 + Math.floor(r() * 4) }, pick);
    // Rare high-impact docs clustered in a few doc ranges so block bounds differ a lot.
    if ((offset + i) % 5000 < 40) title.push('lima', 'lima', 'kilo');
    const body = Array.from({ length: Math.floor(r() * 12) }, pick);
    docs.push({
      id: `p${offset + i}`,
      title: title.join(' '),
      body: body.join(' '),
      kind: r() < 0.5 ? 'a' : 'b',
      rank: Math.floor(r() * 1000),
    });
  }
  return docs;
}

let exact: SegmentsV2Index<Doc>;
let allDocs: Doc[] = [];
let pruned: SegmentsV2Index<Doc>;

beforeAll(async () => {
  const batches = [makeDocs(1, 0, N), makeDocs(2, N, 3_000)];
  exact = new SegmentsV2Index<Doc>({ store: memoryStoreV2(), name: 'exact', schema: SCHEMA, countLimit: 1e9 });
  pruned = new SegmentsV2Index<Doc>({ store: memoryStoreV2(), name: 'pruned', schema: SCHEMA, countLimit: 1 });
  allDocs = batches.flat();
  for (const b of batches) {
    await exact.upsert(b);
    await pruned.upsert(b);
  }
}, 120_000);

async function firstPages(ix: SegmentsV2Index<Doc>, req: SearchRequest, pages: number) {
  const out: Array<[string, number]> = [];
  let res = await ix.search({ ...req, limit: 10, prefix: false, fuzzy: false, boost: false });
  let skipped = Number(res.meta?.blocksSkipped ?? 0);
  for (let p = 0; p < pages; p++) {
    for (const h of res.hits) out.push([h.id, h.score]);
    if (!res.cursor) break;
    res = await ix.search({ ...req, limit: 10, cursor: res.cursor, prefix: false, fuzzy: false, boost: false });
    skipped += Number(res.meta?.blocksSkipped ?? 0);
  }
  return { out, skipped };
}

describe('v2 BMW / MaxScore pruning is exact', () => {
  const queries: SearchRequest[] = [
    { q: 'lima' },
    { q: 'alpha' },
    { q: 'alpha bravo' },
    { q: 'lima kilo' },
    { q: 'alpha bravo charlie' },
    { q: 'kilo', filters: { kind: 'a' } },
    { q: 'alpha lima', filters: { kind: 'b' } },
    { q: 'alpha -bravo' },
  ];
  let totalSkipped = 0;
  for (const req of queries) {
    it(JSON.stringify(req), async () => {
      const a = await firstPages(exact, req, 3);
      const b = await firstPages(pruned, req, 3);
      expect(b.out.map((x) => x[0])).toEqual(a.out.map((x) => x[0]));
      for (let i = 0; i < a.out.length; i++) expect(b.out[i]![1]).toBeCloseTo(a.out[i]![1], 9);
      totalSkipped += b.skipped;
    });
  }
  it('the pruned index actually skipped blocks', () => {
    expect(totalSkipped).toBeGreaterThan(0);
  });
});

describe('v2 multi-part lead with wide candidate windows', () => {
  // Twelve prefix completions on disjoint docs: each term's 128-doc block spans ~1,500 docs, so one window merges
  // more candidates than the initial scratch capacity (8 blocks) and forces buffer growth mid-merge.
  const parts = Array.from({ length: 12 }, (_, i) => `zeta${String.fromCharCode(97 + i)}`);
  let ix: SegmentsV2Index;
  const n = 6_000;
  beforeAll(async () => {
    ix = new SegmentsV2Index({
      store: memoryStoreV2(),
      name: 'wide',
      schema: { id: 'id', fields: { t: {} }, sortable: ['r'] } as SearchSchema,
    });
    await ix.upsert(Array.from({ length: n }, (_, i) => ({ id: `w${i}`, t: `${parts[i % 12]} filler`, r: i })));
  });

  it('prefix query returns every doc exactly once', async () => {
    const seen: string[] = [];
    let res = await ix.search({ q: 'zeta', limit: 1000, sort: [{ field: 'r' }], fuzzy: false });
    expect(res.total).toBe(n);
    for (;;) {
      seen.push(...res.hits.map((h) => h.id));
      if (!res.cursor) break;
      res = await ix.search({ q: 'zeta', limit: 1000, sort: [{ field: 'r' }], cursor: res.cursor, fuzzy: false });
    }
    expect(seen).toEqual(Array.from({ length: n }, (_, i) => `w${i}`));
  });

  it('relevance mode counts every doc', async () => {
    const res = await ix.search({ q: 'zeta', limit: 5, fuzzy: false });
    expect(res.total).toBe(n);
    expect(res.totalExact).toBe(true);
  });
});

describe('v2 large-segment browse paths (zone maps, cursors, exclusions)', () => {
  const words = (d: Doc) => new Set(`${d.title} ${d.body}`.split(' '));
  const phrase = (d: Doc, a: string, b: string) =>
    ` ${d.title} `.includes(` ${a} ${b} `) || ` ${d.body} `.includes(` ${a} ${b} `);

  async function pageIds(req: SearchRequest, limit: number, maxPages = 1e9) {
    const ids: string[] = [];
    const sorts: unknown[] = [];
    let res = await exact.search({ ...req, limit, prefix: false, fuzzy: false });
    const first = res;
    for (let p = 0; p < maxPages; p++) {
      for (const h of res.hits) {
        ids.push(h.id);
        sorts.push(h.sort?.[0]);
      }
      if (!res.cursor) break;
      res = await exact.search({ ...req, limit, cursor: res.cursor, prefix: false, fuzzy: false });
    }
    return { first, ids, sorts };
  }

  it('range + keyword filter over > 4,096 allowed docs prunes zones exactly', async () => {
    const want = allDocs.filter((d) => d.kind === 'a' && d.rank >= 990).map((d) => d.id);
    const { first, ids } = await pageIds({ filters: { kind: 'a', rank: { gte: 990 } } }, 100);
    expect(first.total).toBe(want.length);
    expect(ids.sort()).toEqual(want.sort());
  });

  it('primary-sort cursor paging (rank desc) seeks past the cursor', async () => {
    const want = allDocs
      .filter((d) => d.kind === 'b')
      .map((d) => d.rank)
      .sort((a, b) => b - a)
      .slice(0, 60);
    const { sorts } = await pageIds({ filters: { kind: 'b' }, sort: [{ field: 'rank', dir: 'desc' }] }, 20, 3);
    expect(sorts).toEqual(want);
  });

  it('browse with a multi-block single-term and phrase exclusion', async () => {
    const want = allDocs.filter((d) => !words(d).has('kilo') && !phrase(d, 'lima', 'alpha')).length;
    const res = await exact.search({ q: '-kilo -"lima alpha"', limit: 5, prefix: false, fuzzy: false });
    // Phrase exclusions are verified on stored docs for the returned page only.
    const termOnly = allDocs.filter((d) => !words(d).has('kilo')).length;
    expect(res.total).toBeLessThanOrEqual(termOnly);
    // When the page held rejected phrase matches the total is extrapolated (and flagged as inexact).
    if (res.totalExact) expect(res.total).toBe(want);
    for (const h of res.hits) {
      const d = allDocs.find((x) => x.id === h.id)!;
      expect(words(d).has('kilo')).toBe(false);
      expect(phrase(d, 'lima', 'alpha')).toBe(false);
    }
  });
});
