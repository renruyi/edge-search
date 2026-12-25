/** Regression tests for format v2 bugs found in review. */
import type { SearchSchema } from '@edge-search/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { decodeAsciiFast } from '../src/bytes.js';
import { decodeFacetValueTablesLazy, encodeFacetValueTables } from '../src/v2/columns.js';
import { EngineCacheV2, SegmentsV2Index } from '../src/v2/index.js';
import { memoryStoreV2, type CacheLikeV2 } from '../src/v2/store.js';

describe('v2 range filters on mixed number/string sortable columns', () => {
  // Regression: zone maps only track numeric min/max, so a zone whose numbers all fail a numeric bound was pruned even
  // though a string value in it satisfies the bound under string comparison (core semantics).
  it('keeps string values that satisfy a numeric bound', async () => {
    const small = new SegmentsV2Index({
      store: memoryStoreV2(),
      name: 'mixed-zone',
      schema: { id: 'id', fields: { t: {} }, sortable: ['p'] } as SearchSchema,
    });
    await small.upsert([
      { id: 'a', t: 'x', p: 'zzz' },
      { id: 'b', t: 'x', p: 1 },
    ]);
    const browse = await small.search({ filters: { p: { gte: 5 } } });
    expect(browse.hits.map((h) => h.id)).toEqual(['a']);
    expect(browse.total).toBe(1);
    const text = await small.search({ q: 'x', prefix: false, filters: { p: { gte: 5 } } });
    expect(text.hits.map((h) => h.id)).toEqual(['a']);
  });
});
describe('v2 exclusions of multi-block text terms', () => {
  // Regression: exclusion and phrase-exclusion views were built with a doc-only (keyword) layout, so text postings
  // spanning more than one 128-doc block were decoded through a mis-sized skip table and excluded the wrong docs.
  const N = 600;
  let small: SegmentsV2Index;
  const docs = Array.from({ length: N }, (_, i) => ({
    id: `x${i}`,
    title: `${i % 2 === 0 ? 'common' : 'other'} ${i % 3 === 0 ? 'red' : 'blue'} ${i % 5 === 0 ? 'common red' : ''}`,
    body: i % 7 === 0 ? 'common' : 'plain',
  }));
  const has = (s: string, w: string) => s.split(/\s+/).includes(w);
  const hasPhrase = (s: string, a: string, b: string) => ` ${s.split(/\s+/).join(' ')} `.includes(` ${a} ${b} `);

  beforeAll(async () => {
    small = new SegmentsV2Index({
      store: memoryStoreV2(),
      name: 'excl',
      schema: { id: 'id', fields: { title: { weight: 2 }, body: {} } } as SearchSchema,
    });
    await small.upsert(docs);
  });

  async function ids(q: string): Promise<string[]> {
    const out: string[] = [];
    let res = await small.search({ q, limit: 1000, prefix: false, fuzzy: false });
    out.push(...res.hits.map((h) => h.id));
    while (res.cursor) {
      res = await small.search({ q, limit: 1000, cursor: res.cursor, prefix: false, fuzzy: false });
      out.push(...res.hits.map((h) => h.id));
    }
    return out.sort();
  }
  const want = (pred: (d: (typeof docs)[number]) => boolean) =>
    docs
      .filter(pred)
      .map((d) => d.id)
      .sort();

  it('text query with a multi-block exclusion', async () => {
    expect(await ids('blue -common')).toEqual(
      want((d) => has(d.title, 'blue') && !has(d.title, 'common') && !has(d.body, 'common')),
    );
  });

  it('browse with only a multi-block exclusion', async () => {
    expect(await ids('-common')).toEqual(want((d) => !has(d.title, 'common') && !has(d.body, 'common')));
  });

  it('phrase exclusion of multi-block terms', async () => {
    expect(await ids('blue -"common red"')).toEqual(
      want((d) => has(d.title, 'blue') && !hasPhrase(d.title, 'common', 'red') && !hasPhrase(d.body, 'common', 'red')),
    );
  });
});

describe('v2 builder sort keys without dir', () => {
  // Regression: `SortKey.dir` defaults to 'asc' everywhere else, but `primarySort` / `secondaryOrders` without `dir`
  // threw `invalid sort dir undefined` on the first upsert.
  it('defaults primarySort and secondaryOrders dir to asc', async () => {
    const ix = new SegmentsV2Index({
      store: memoryStoreV2(),
      name: 'nodir',
      schema: { id: 'id', fields: { t: {} }, sortable: ['n', 's'] } as SearchSchema,
      primarySort: [{ field: 'n' }],
      secondaryOrders: [[{ field: 's' }]],
    });
    await ix.upsert([
      { id: 'a', t: 'x', n: 3, s: 'b' },
      { id: 'b', t: 'x', n: 1, s: 'c' },
      { id: 'c', t: 'x', n: 2, s: 'a' },
    ]);
    const byN = await ix.search({ sort: [{ field: 'n' }] });
    expect(byN.hits.map((h) => h.id)).toEqual(['b', 'c', 'a']);
    const byS = await ix.search({ sort: [{ field: 's', dir: 'asc' }] });
    expect(byS.hits.map((h) => h.id)).toEqual(['c', 'a', 'b']);
  });
});

describe('v2 cold & cache-api zero-cost optimizations', () => {
  it('decodeAsciiFast handles lengths 0..20 and >1024 accurately', () => {
    const sample = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (let len = 0; len <= 20; len++) {
      const s = sample.slice(0, len);
      const b = new TextEncoder().encode(s);
      expect(decodeAsciiFast(b, 0, b.length)).toBe(s);
    }
    const longStr = 'a'.repeat(1500) + 'z'.repeat(700);
    const longBuf = new TextEncoder().encode(longStr);
    expect(decodeAsciiFast(longBuf, 0, longBuf.length)).toBe(longStr);
  });

  it('decodeFacetValueTablesLazy preserves full Map semantics including UTF-8 values', () => {
    const buf = encodeFacetValueTables([
      { field: 'state', values: ['CA', 'NY'], counts: new Uint32Array([10, 5]) },
      { field: 'city', values: ['München', 'São Paulo', 'Tokyo'], counts: new Uint32Array([3, 2, 1]) },
    ]);
    const lazy = decodeFacetValueTablesLazy(buf);
    expect(lazy.size).toBe(2);
    expect(lazy.has('state')).toBe(true);
    expect(lazy.has('city')).toBe(true);
    expect(lazy.has('missing')).toBe(false);
    expect([...lazy.keys()]).toEqual(['state', 'city']);
    expect(lazy.get('state')?.values).toEqual(['CA', 'NY']);
    expect(Array.from(lazy.get('state')!.counts)).toEqual([10, 5]);
    expect(lazy.get('city')?.values).toEqual(['München', 'São Paulo', 'Tokyo']);
    expect([...lazy.entries()].map(([k]) => k)).toEqual(['state', 'city']);
  });

  it('keeps TypoVocabV2 undecoded on cold exact queries and decodes lazily on fuzzy miss', async () => {
    const store = memoryStoreV2();
    const engineCache = new EngineCacheV2();
    const ix = new SegmentsV2Index({
      store,
      name: 'lazy-typo',
      schema: { id: 'id', fields: { title: {} }, facets: ['state'], sortable: ['salary'] } as SearchSchema,
      engineCache,
    });
    await ix.upsert([
      { id: '1', title: 'kubernetes platform engineer', state: 'CA', salary: 220000 },
      { id: '2', title: 'machine learning scientist', state: 'NY', salary: 240000 },
    ]);

    // Cold exact query must NOT decode TypoVocabV2 eagerly.
    const exact = await ix.search({ q: 'kubernetes', facets: ['state'] });
    expect(exact.hits.map((h) => h.id)).toEqual(['1']);
    const segs = [...engineCache.segments.values()];
    expect(segs.length).toBeGreaterThan(0);
    expect(segs.every((s) => s.getDecodedTypoVocabSync() === null)).toBe(true);

    // Fuzzy miss decodes TypoVocabV2 lazily and returns the right match + suggestion.
    const fuzzyRes = await ix.search({ q: 'kubrnetes', facets: ['state'] });
    expect(fuzzyRes.hits.map((h) => h.id)).toEqual(['1']);
    expect(fuzzyRes.suggestion).toBe('kubernetes');
    expect(segs.some((s) => s.getDecodedTypoVocabSync() !== null)).toBe(true);
  });

  it('coalesces contiguous column sections into single Cache API entries on cold isolates', async () => {
    const store = memoryStoreV2();
    const map = new Map<string, Uint8Array>();
    let matchCalls = 0;
    const fakeCache: CacheLikeV2 = {
      async match(req) {
        matchCalls++;
        const hit = map.get(req);
        return hit ? new Response(new Uint8Array(hit)) : undefined;
      },
      async put(req, res) {
        map.set(req, new Uint8Array(await res.arrayBuffer()));
      },
    };
    const schema: SearchSchema = {
      id: 'id',
      fields: { title: {} },
      facets: ['state', 'role'],
      sortable: ['posted', 'salary'],
      ranking: { recency: { field: 'posted', unit: 's', scale: 86400, weight: 0.25 }, depth: 100 },
    };
    const writer = new SegmentsV2Index({ store, name: 'col-bundle', schema });
    const docs = Array.from({ length: 1200 }, (_, i) => ({
      id: `d${i}`,
      title: i % 3 === 0 ? 'rust distributed systems engineer' : 'typescript edge worker developer',
      state: i % 2 === 0 ? 'CA' : 'NY',
      role: i % 4 === 0 ? 'Systems' : 'Backend',
      posted: 1_700_000_000 + i * 60,
      salary: 150_000 + (i % 100) * 1000,
    }));
    await writer.upsert(docs);

    // Cold reader #1 populates Cache API with exact column spans (using small 4 KiB pages to span multiple pages).
    const r1 = new SegmentsV2Index({
      store,
      name: 'col-bundle',
      schema,
      pages: { pageSize: 4096, maxGet: 256 << 10, coalesceGap: 64 << 10, cache: fakeCache },
    });
    const res1 = await r1.search({ q: 'rust', facets: ['state', 'role'] });
    expect(res1.total).toBe(400);

    // Cold reader #2 (fresh isolate, empty RAM) reads Hot Header + merged column span from Cache API.
    matchCalls = 0;
    const r2 = new SegmentsV2Index({
      store,
      name: 'col-bundle',
      schema,
      pages: { pageSize: 4096, maxGet: 256 << 10, coalesceGap: 64 << 10, cache: fakeCache },
    });
    const res2 = await r2.search({ q: 'rust', facets: ['state', 'role'] });
    expect(res2.total).toBe(400);
    expect(res2.facets?.state?.CA).toBe(res1.facets?.state?.CA);
    // Exact cache entries (Hot Header + merged column bundle) must be present and served from Cache API with 0 store gets.
    expect(r2.lastStats?.gets).toBe(0);
    expect(r2.lastStats?.cacheHits).toBeGreaterThan(0);
    expect(matchCalls).toBeLessThan(20);
  });
});
