/**
 * Opening a segments index (format v1 and v2) with a schema other than the one its segments were built with.
 *
 * Text postings store one term-frequency lane per text field, in schema order, and the query side maps field
 * positions by the current schema. That is only safe because the schema fingerprint covers the text field names in
 * order: adding, removing, renaming or reordering a text field must be refused (`schema_mismatch`) on every read and
 * write path instead of misdecoding old segments. Field weights are deliberately left out of the fingerprint — they
 * are applied at query time — so changing them must give exactly what a rebuild with the new weights gives.
 */
import { describe, expect, it } from 'vitest';
import type { Doc, SearchRequest, SearchSchema } from '@edge-search/core';
import { MemoryIndex } from '@edge-search/memory';
import { memoryStore, memoryStoreV2, SegmentsIndex, SegmentsV2Index } from '../src/index.js';

interface Item extends Doc {
  id: string;
  title: string;
  body: string;
  tags: string;
  cat: string;
}

const BASE: SearchSchema<Item> = {
  id: 'id',
  fields: { title: { weight: 3 }, body: {}, tags: { weight: 0.5 } },
  filterable: ['cat'],
  stored: ['title', 'body', 'tags', 'cat'],
};

const WORDS = ['red', 'blue', 'green', 'lamp', 'chair', 'table', 'oak', 'steel', 'soft', 'loud', 'quiet', 'bright'];

/** Deterministic docs where the same word appears in different fields, so field weights change the ranking. */
function makeItems(n: number): Item[] {
  const out: Item[] = [];
  let x = 12345;
  const rnd = (k: number) => {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    return (x >>> 16) % k;
  };
  const words = (k: number) => Array.from({ length: k }, () => WORDS[rnd(WORDS.length)]).join(' ');
  for (let i = 0; i < n; i++) {
    out.push({
      id: `d${i}`,
      title: words(1 + rnd(3)),
      body: words(3 + rnd(12)),
      tags: words(rnd(4)),
      cat: i % 3 === 0 ? 'home' : 'office',
    });
  }
  return out;
}

const DOCS = makeItems(400);

const withFields = (fields: SearchSchema<Item>['fields']): SearchSchema<Item> => ({
  ...BASE,
  fields,
  stored: [...new Set([...Object.keys(fields), 'title', 'body', 'tags', 'cat'])],
});

/** Text-field changes that alter the postings layout. */
const LAYOUT_CHANGES: Array<[string, SearchSchema<Item>]> = [
  ['added text field', withFields({ ...BASE.fields, cat: {} })],
  ['removed text field', withFields({ title: { weight: 3 }, body: {} })],
  ['reordered text fields', withFields({ body: {}, title: { weight: 3 }, tags: { weight: 0.5 } })],
  ['renamed text field', withFields({ title: { weight: 3 }, body: {}, labels: { weight: 0.5 } })],
];

/** Same fields in the same order, new weights: a query-time change. */
const REWEIGHTED = withFields({ title: { weight: 0.5 }, body: { weight: 4 }, tags: { weight: 2 } });

const QUERIES: SearchRequest[] = [
  { q: 'red lamp' },
  { q: 'oak' },
  { q: 'quiet bright chair' },
  { q: 'steel -soft' },
  { q: 'tab' },
  { q: 'green', fields: ['body'] },
  { q: 'blue table', fields: ['title', 'tags'] },
  { q: 'loud', filters: { cat: 'home' } },
];

async function v2Index(schema: SearchSchema<Item>, store = memoryStoreV2()): Promise<SegmentsV2Index<Item>> {
  return new SegmentsV2Index<Item>({ store, name: 'items', schema, manifestTtlMs: 0 });
}

async function buildV2(schema: SearchSchema<Item>) {
  const store = memoryStoreV2();
  const ix = await v2Index(schema, store);
  // Two segments plus an update, so multi-segment statistics and tombstones are exercised too.
  await ix.upsert(DOCS.slice(0, 250));
  await ix.upsert(DOCS.slice(250));
  return { store, ix };
}

async function buildV1(schema: SearchSchema<Item>) {
  const store = memoryStore();
  const ix = new SegmentsIndex<Item>({ store, name: 'items', schema });
  await ix.upsert(DOCS.slice(0, 250));
  await ix.upsert(DOCS.slice(250));
  return { store, ix };
}

const ranked = async (
  ix: { search(r: SearchRequest): Promise<{ hits: Array<{ id: string; score: number }> }> },
  r: SearchRequest,
) => (await ix.search({ ...r, limit: 50 })).hits.map((h) => ({ id: h.id, score: h.score }));

describe('segments v2: schema changes against existing segments', () => {
  for (const [label, schema] of LAYOUT_CHANGES) {
    it(`${label}: every read and write path is refused with schema_mismatch`, async () => {
      const { store } = await buildV2(BASE);
      const other = await v2Index(schema, store);
      const mismatch = { code: 'schema_mismatch' };
      await expect(other.search({ q: 'red' })).rejects.toMatchObject(mismatch);
      await expect(other.search({})).rejects.toMatchObject(mismatch);
      await expect(other.get(['d1'])).rejects.toMatchObject(mismatch);
      await expect(other.count()).rejects.toMatchObject(mismatch);
      await expect(other.upsert([DOCS[0]!])).rejects.toMatchObject(mismatch);
      await expect(other.remove(['d1'])).rejects.toMatchObject(mismatch);
      await expect(other.compact()).rejects.toMatchObject(mismatch);
      // The original schema still reads the untouched index.
      expect(await (await v2Index(BASE, store)).count()).toBe(DOCS.length);
    });
  }

  it('changed weights score old segments exactly like a rebuild with the new weights', async () => {
    const { store } = await buildV2(BASE);
    const reopened = await v2Index(REWEIGHTED, store);
    const { ix: rebuilt } = await buildV2(REWEIGHTED);
    for (const r of QUERIES) {
      const got = await ranked(reopened, r);
      expect(got.length, JSON.stringify(r)).toBeGreaterThan(0);
      expect(got, JSON.stringify(r)).toEqual(await ranked(rebuilt, r));
    }
  });

  it('changed weights match the same documents as the memory backend built with the new weights', async () => {
    const { store } = await buildV2(BASE);
    const reopened = await v2Index(REWEIGHTED, store);
    const mem = new MemoryIndex<Item>('items', REWEIGHTED, '1', DOCS);
    for (const r of QUERIES) {
      const want = (await mem.search({ ...r, limit: 1000 })).hits.map((h) => h.id);
      const got = (await reopened.search({ ...r, limit: 1000 })).hits.map((h) => h.id);
      // Same match set. Order and scores are checked exactly against a rebuild above: across backends they differ
      // (per-segment field lengths, 8-bit tf, no head-field bonus, newest-first ties — docs/limitations.md).
      expect([...got].sort(), JSON.stringify(r)).toEqual([...want].sort());
    }
  });

  it('changed weights actually change the ranking (the test above is not vacuous)', async () => {
    const { ix } = await buildV2(BASE);
    const { store } = await buildV2(BASE);
    const reopened = await v2Index(REWEIGHTED, store);
    let differs = 0;
    for (const r of QUERIES) {
      const a = (await ranked(ix, r)).map((h) => h.id).join();
      const b = (await ranked(reopened, r)).map((h) => h.id).join();
      if (a !== b) differs++;
    }
    expect(differs).toBeGreaterThan(QUERIES.length / 2);
  });
});

describe('segments v1: schema changes against existing segments', () => {
  for (const [label, schema] of LAYOUT_CHANGES) {
    it(`${label}: reads and writes are refused with schema_mismatch`, async () => {
      const { store } = await buildV1(BASE);
      const other = new SegmentsIndex<Item>({ store, name: 'items', schema });
      const mismatch = { code: 'schema_mismatch' };
      await expect(other.search({ q: 'red' })).rejects.toMatchObject(mismatch);
      await expect(other.get(['d1'])).rejects.toMatchObject(mismatch);
      await expect(other.upsert([DOCS[0]!])).rejects.toMatchObject(mismatch);
      await expect(other.remove(['d1'])).rejects.toMatchObject(mismatch);
    });
  }

  it('changed weights score old segments exactly like a rebuild with the new weights', async () => {
    const { store } = await buildV1(BASE);
    const reopened = new SegmentsIndex<Item>({ store, name: 'items', schema: REWEIGHTED });
    const { ix: rebuilt } = await buildV1(REWEIGHTED);
    for (const r of QUERIES) {
      const got = await ranked(reopened, r);
      expect(got.length, JSON.stringify(r)).toBeGreaterThan(0);
      expect(got, JSON.stringify(r)).toEqual(await ranked(rebuilt, r));
    }
  });
});
