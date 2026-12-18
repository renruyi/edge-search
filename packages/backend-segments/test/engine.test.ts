/**
 * Engine correctness on a multi-block corpus: block-max pruning must return exactly what exhaustive scoring returns,
 * across several segments, with tombstones; counts / filters / sorts agree with the memory backend.
 */
import { MemoryIndex } from '@edge-search/memory';
import type { SearchRequest } from '@edge-search/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { jobs, jobSchema, type Job } from '../../../bench/generator/jobs.js';
import { suite } from '../../../bench/queries.js';
import { memoryStore, SegmentsIndex } from '../src/index.js';

const N = 12_000;
const corpus = [...jobs({ seed: 7, count: N })];

let pruned: SegmentsIndex<Job>;
let exhaustive: SegmentsIndex<Job>;
let mem: MemoryIndex<Job>;

beforeAll(async () => {
  const store = memoryStore();
  pruned = new SegmentsIndex<Job>({
    store,
    name: 'jobs',
    schema: jobSchema as never,
    pages: { pageSize: 8192, budget: 1 << 20 },
    window: 200,
    countLimit: 500,
    maxWriteDocs: N,
  });
  // three segments of different sizes, then a few deletes and an update
  await pruned.upsert(corpus.slice(0, 7000));
  await pruned.upsert(corpus.slice(7000, 11000));
  await pruned.upsert(corpus.slice(11000));
  await pruned.remove(['j7-5', 'j7-7005', 'j7-11005']);
  await pruned.upsert([{ ...corpus[10]!, title: 'Principal Zebra Wrangler' }]);
  exhaustive = new SegmentsIndex<Job>({
    store,
    name: 'jobs',
    schema: jobSchema as never,
    pages: { pageSize: 8192, budget: 1 << 20 },
    window: 1e9,
    countLimit: 1e9,
    sortScanLimit: 1e9,
  });
  const live = corpus.filter((j) => !['j7-5', 'j7-7005', 'j7-11005', 'j7-10'].includes(j.id));
  mem = new MemoryIndex<Job>('m', jobSchema as never, '1', [
    ...live,
    { ...corpus[10]!, title: 'Principal Zebra Wrangler' },
  ]);
}, 120_000);

const ids = (r: { hits: Array<{ id: string }> }) => r.hits.map((h) => h.id);

describe('segments engine', () => {
  it('has four segments and the right count', async () => {
    expect((await pruned.manifest()).segments).toHaveLength(4);
    expect(await pruned.count()).toBe(N - 3);
  });

  it('block-max pruning returns exactly the exhaustive top-k', async () => {
    for (const q of suite) {
      const req: SearchRequest = { ...q.req, facets: undefined };
      const a = await pruned.search(req);
      const b = await exhaustive.search(req);
      expect(ids(a), JSON.stringify(req)).toEqual(ids(b));
      expect(a.hits.map((h) => h.score)).toEqual(b.hits.map((h) => h.score));
    }
  }, 60_000);

  it('exhaustive totals equal the memory backend', async () => {
    for (const q of suite.filter((x) => x.kind !== 'typo' && x.kind !== 'prefix')) {
      const a = await exhaustive.search({ ...q.req, facets: undefined });
      const m = mem.searchSync({ ...q.req, facets: undefined });
      expect(a.totalExact).toBe(true);
      expect(a.total, JSON.stringify(q.req)).toBe(m.total);
    }
  }, 60_000);

  it('estimates totals within 25% beyond the count limit', async () => {
    const a = await pruned.search({ q: 'engineer', prefix: false });
    const b = await exhaustive.search({ q: 'engineer', prefix: false });
    expect(a.totalExact).toBe(false);
    expect(Math.abs(a.total - b.total) / b.total).toBeLessThan(0.25);
  });

  it('facets are exact when complete and scaled otherwise', async () => {
    const req = { q: 'nurse', prefix: false, facets: ['state', 'category'] };
    const b = await exhaustive.search(req);
    const m = mem.searchSync(req);
    expect(b.facetsExact).toBe(true);
    expect(b.facets).toEqual(m.facets);
    const a = await pruned.search(req);
    expect(Object.keys(a.facets.state!)[0]).toBe(Object.keys(m.facets.state!)[0]);
  });

  it('filters and sorts match the memory backend exactly', async () => {
    const reqs: SearchRequest[] = [
      { filters: { state: 'TX', remote: false }, sort: [{ field: 'posted_day', dir: 'desc' }], limit: 30 },
      { q: 'data', prefix: false, sort: [{ field: 'salary_max', dir: 'desc' }], limit: 25 },
      { filters: { salary_max: { gte: 200000 } }, sort: [{ field: 'salary_max' }], limit: 40 },
      { q: 'python', prefix: false, filters: { category: { not: ['Data & AI'] } }, sort: [{ field: 'posted_day' }] },
    ];
    for (const req of reqs) {
      const a = await pruned.search(req);
      const m = mem.searchSync(req);
      expect(
        a.hits.map((h) => h.sort),
        JSON.stringify(req),
      ).toEqual(m.hits.map((h) => h.sort));
    }
  });

  it('deleted and replaced documents are gone; the update is searchable', async () => {
    expect(ids(await pruned.search({ q: 'zebra wrangler' }))).toEqual(['j7-10']);
    expect(await pruned.get(['j7-5', 'j7-10', 'j7-6'])).toHaveLength(2);
    const r = await pruned.search({ filters: { company: corpus[5]!.company }, limit: 1000 });
    expect(ids(r)).not.toContain('j7-5');
  });

  it('cursor walks visit every match once, in order', async () => {
    for (const req of [
      { q: 'senior engineer', prefix: false },
      { filters: { state: 'WA' } },
      { q: 'nurse', sort: [{ field: 'salary_max', dir: 'desc' as const }] },
    ]) {
      const all = ids(await exhaustive.search({ ...req, limit: 1000 }));
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 200; i++) {
        const r = await pruned.search({ ...req, limit: 97, cursor });
        seen.push(...ids(r));
        if (!r.cursor) break;
        cursor = r.cursor;
      }
      expect(seen.slice(0, all.length)).toEqual(all);
    }
  }, 60_000);
});
