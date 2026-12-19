/**
 * `-word` exclusions over text terms whose postings span several blocks (v1 segments): the cursor must read the
 * text postings layout (per-field skip maxima) even though an exclusion does not score the term.
 */
import { describe, expect, it } from 'vitest';
import type { Doc, SearchRequest, SearchSchema } from '@edge-search/core';
import { MemoryIndex } from '@edge-search/memory';
import { memoryStore, SegmentsIndex } from '../src/index.js';

interface Item extends Doc {
  id: string;
  title: string;
  body: string;
}

const SCHEMA: SearchSchema<Item> = { id: 'id', fields: { title: { weight: 2 }, body: {} }, stored: ['title', 'body'] };

// "common" is in ~2/3 of 1,000 docs (several 128-doc blocks, so the postings have skip tables).
const DOCS: Item[] = Array.from({ length: 1000 }, (_, i) => ({
  id: `d${i}`,
  title: i % 3 ? 'common lamp' : 'desk lamp',
  body: i % 5 === 0 ? 'oak common' : 'steel',
}));

const ids = async (ix: { search(r: SearchRequest): Promise<{ hits: Array<{ id: string }> }> }, r: SearchRequest) =>
  (await ix.search({ ...r, limit: 1000 })).hits.map((h) => h.id).sort();

describe('segments v1: exclusions of multi-block text terms', () => {
  it.each<SearchRequest>([{ q: 'lamp -common' }, { q: 'steel -common' }, { q: 'lamp -"oak common"' }])(
    '%j matches the memory backend',
    async (r) => {
      const ix = new SegmentsIndex<Item>({ store: memoryStore(), name: 'items', schema: SCHEMA });
      await ix.upsert(DOCS.slice(0, 600));
      await ix.upsert(DOCS.slice(600));
      const mem = new MemoryIndex<Item>('items', SCHEMA, '1', DOCS);
      const want = await ids(mem, r);
      expect(want.length).toBeGreaterThan(0);
      expect(await ids(ix, r)).toEqual(want);
    },
  );
});
