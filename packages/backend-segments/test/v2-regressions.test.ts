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
