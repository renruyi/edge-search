/** `documents`: text kept outside the index, read by id. */
import type { Doc, SearchSchema } from '@edge-search/core';
import { describe, expect, it } from 'vitest';
import { memoryStoreV2, SegmentsV2Index, type DocumentSourceV2 } from '../src/v2/index.js';

const docs = [
  { id: 'a', title: 'Star Wars', body: 'A long time ago', genre: 'space' },
  { id: 'b', title: 'Wars of a star', body: 'Two houses', genre: 'drama' },
  { id: 'c', title: 'Spider-Man', body: 'The star of many wars', genre: 'hero' },
  { id: 'd', title: '東京物語', body: 'Tokyo Story', genre: 'drama' },
  { id: 'e', title: 'Man and spider', body: 'A nature film', genre: 'nature' },
];
const schema: SearchSchema = {
  id: 'id',
  fields: { title: { weight: 3 }, body: {} },
  filterable: ['genre'],
  facets: ['genre'],
};
const byReference: SearchSchema = { ...schema, stored: ['id'] };

function source(rows: readonly Doc[] = docs): DocumentSourceV2 & { calls: string[][] } {
  const byId = new Map(rows.map((d) => [String(d.id), d]));
  const calls: string[][] = [];
  return {
    calls,
    get: async (ids) => {
      calls.push([...ids]);
      return new Map(ids.flatMap((id) => (byId.has(id) ? [[id, byId.get(id)!] as const] : [])));
    },
  };
}

async function index(s: SearchSchema, documents?: DocumentSourceV2, rows: readonly Doc[] = docs) {
  const ix = new SegmentsV2Index({ store: memoryStoreV2(), name: 'docs', schema: s, documents });
  await ix.upsert([...rows]);
  return ix;
}

describe('v2 document source', () => {
  it('finds the same documents, highlights and totals as an index that stores the text', async () => {
    const full = await index(schema);
    const ref = await index(byReference, source());
    const bare = await index(byReference);
    for (const q of ['"star wars"', 'spider-man', '東京物語', 'star -"star wars"', 'star', '']) {
      const req = { q, prefix: false, fuzzy: false as const, highlight: true, facets: ['genre'] };
      const [want, got] = [await full.search(req), await ref.search(req)];
      const { took: _a, meta: _b, ...expected } = want;
      const { took: _c, meta: _d, ...actual } = got;
      expect(actual, q).toEqual(expected);
      expect(got.hits.length, q).toBeGreaterThan(0);
    }
    // What the option is for: without it, a phrase can't be checked.
    expect((await bare.search({ q: '"star wars"' })).hits).toEqual([]);
  });

  it('reads each document once per search', async () => {
    const documents = source();
    const ix = await index(byReference, documents);
    const res = await ix.search({ q: '"star wars"', prefix: false, fuzzy: false });
    expect(res.hits.map((h) => h.id)).toEqual(['a']);
    const asked = documents.calls.flat();
    expect(new Set(asked).size).toBe(asked.length);
  });

  it('is not called when nothing matches', async () => {
    const documents = source();
    const ix = await index(byReference, documents);
    expect((await ix.search({ q: 'zebra', fuzzy: false })).hits).toEqual([]);
    expect(await ix.get(['nope'])).toEqual([]);
    expect(documents.calls).toEqual([]);
  });

  it('serves get(), with stored fields winning over the source', async () => {
    const s = { ...schema, stored: ['id', 'genre'] };
    const ix = await index(s, source([{ id: 'a', title: 'Star Wars', genre: 'changed later' }]));
    expect(await ix.get(['a', 'nope'])).toEqual([{ id: 'a', title: 'Star Wars', genre: 'space' }]);
  });

  it('fails when the source lacks a document, instead of dropping the hit', async () => {
    const ix = await index(byReference, source([]));
    const error = { code: 'backend_error', message: expect.stringContaining('"a"') };
    await expect(ix.search({ q: 'long time' })).rejects.toMatchObject(error);
    await expect(ix.get(['a'])).rejects.toMatchObject(error);
  });

  it('reads only the page shown when collapsing', async () => {
    const documents = source();
    const s: SearchSchema = { id: 'id', fields: { title: {} }, filterable: ['genre'], stored: ['id', 'genre'] };
    const res = await (await index(s, documents)).search({ collapse: { field: 'genre' }, limit: 2 });
    expect(res.hits).toHaveLength(2);
    expect(documents.calls.flat().sort()).toEqual(res.hits.map((h) => h.id).sort());
  });

  it('leaves upsertChanged comparing stored fields only', async () => {
    const documents = source();
    const ix = await index(byReference, documents);
    expect(await ix.upsertChanged([...docs])).toEqual({ written: 0, skipped: docs.length, count: 0 });
    expect(documents.calls).toEqual([]);
  });
});
