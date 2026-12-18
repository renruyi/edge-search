/** Regression tests for format v2 bugs found in review. */
import type { SearchSchema } from '@edge-search/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { SegmentsV2Index } from '../src/v2/index.js';
import { memoryStoreV2 } from '../src/v2/store.js';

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
