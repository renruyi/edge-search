/**
 * Page-cache misses during the synchronous v2 kernel phase must never produce silently wrong results.
 *
 * The kernel reads postings, columns and tombstones synchronously from the page cache. A range that is not resident
 * (evicted under a small page budget, or never prefetched) used to end the posting walk or read as "no data", so
 * exclusions, matches, filters, sorts and tombstones were silently dropped. These tests force misses with a reader that
 * refuses synchronous reads, and with a page budget too small for the query, and compare against the memory backend.
 */
import type { SearchRequest, SearchSchema } from '@edge-search/core';
import { MemoryIndex } from '@edge-search/memory';
import { beforeAll, describe, expect, it } from 'vitest';
import { SegmentsV2Index, type SegmentsV2IndexOptions } from '../src/v2/index.js';
import { createJsKernel, type KernelV2 } from '../src/v2/kernel.js';
import { memoryStoreV2, PageReaderV2, type PageReaderV2Options } from '../src/v2/store.js';

type Item = { id: string; title: string; cat: string; tags: string[]; price: number; name: string };

const SCHEMA: SearchSchema<Item> = {
  id: 'id',
  fields: { title: {} },
  filterable: ['cat', 'tags'],
  facets: ['cat', 'tags'],
  sortable: ['price', 'name'],
};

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

const CATS = ['books', 'games', 'tools', 'music'];
const TAGS = ['new', 'sale', 'gift', 'eco'];
const NAMES = ['amber', 'birch', 'cedar', 'delta', 'ember', 'fjord', 'grove', 'heath'];

function makeItems(n: number, seed: number, prefix = 'd'): Item[] {
  const r = rng(seed);
  return Array.from({ length: n }, (_, i) => {
    const words = [r() < 0.7 ? 'common' : 'rare', r() < 0.35 ? 'blue' : 'green', r() < 0.2 ? 'red' : 'plain'];
    return {
      id: `${prefix}${i}`,
      title: words.join(' '),
      cat: CATS[Math.floor(r() * CATS.length)]!,
      tags: TAGS.filter(() => r() < 0.4),
      price: i * 7 + 1,
      name: `${NAMES[Math.floor(r() * NAMES.length)]} ${String(i).padStart(5, '0')}`,
    };
  });
}

/** Refuses synchronous reads once armed: every distinct range once (`once`) or every read (`always`). */
class FlakyReader extends PageReaderV2 {
  armed = false;
  dropped = 0;
  private readonly seen = new Set<string>();

  constructor(
    store: ConstructorParameters<typeof PageReaderV2>[0],
    o: PageReaderV2Options,
    readonly mode: 'off' | 'once' | 'always',
  ) {
    super(store, o);
  }

  override tryGet(key: string, offset: number, length: number): Uint8Array | null {
    if (this.armed && this.mode !== 'off' && length > 0) {
      const id = `${key}@${offset}+${length}`;
      if (this.mode === 'always' || !this.seen.has(id)) {
        this.seen.add(id);
        this.dropped++;
        return null;
      }
    }
    return super.tryGet(key, offset, length);
  }
}

/** Index whose searches use a `FlakyReader`, armed by the first kernel call (i.e. after every prefetch wave). */
class FlakyIndex extends SegmentsV2Index<Item> {
  mode: 'off' | 'once' | 'always' = 'off';
  last: FlakyReader | null = null;

  constructor(o: SegmentsV2IndexOptions<Item>) {
    const js = createJsKernel();
    const arm = <A extends unknown[], R>(f: (...a: A) => R) =>
      ((...a: A): R => {
        if (this.last) this.last.armed = true;
        return f(...a);
      }) as (...a: A) => R;
    const kernel: KernelV2 = {
      evalFilterMask: arm(js.evalFilterMask),
      applyRowFilters: arm(js.applyRowFilters),
      countFacets: arm(js.countFacets),
      execBrowseOrSort: arm(js.execBrowseOrSort),
      execTextSearch: arm(js.execTextSearch),
    };
    super({ ...o, kernel, sharedCacheBytes: 0 });
  }

  override createReader(override: PageReaderV2Options = {}): PageReaderV2 {
    const reader = new FlakyReader(this.store, { pageSize: 4096, namespace: this.prefix, ...override }, this.mode);
    this.last = reader;
    return reader;
  }
}

/** All ids of a query, paged by cursor, in result order. */
async function allIds(
  ix: { search(r: SearchRequest): Promise<{ hits: { id: string }[]; cursor: string | null }> },
  req: SearchRequest,
): Promise<string[]> {
  const out: string[] = [];
  let res = await ix.search({ ...req, limit: 500 });
  out.push(...res.hits.map((h) => h.id));
  while (res.cursor) {
    res = await ix.search({ ...req, limit: 500, cursor: res.cursor });
    out.push(...res.hits.map((h) => h.id));
  }
  return out;
}

const QUERIES: Array<{ label: string; req: SearchRequest; ordered: boolean }> = [
  { label: 'text query with a multi-block exclusion', req: { q: 'blue -common' }, ordered: false },
  { label: 'browse with only an exclusion', req: { q: '-common' }, ordered: false },
  { label: 'phrase exclusion', req: { q: 'blue -"common red"' }, ordered: false },
  { label: 'AND text query', req: { q: 'common blue' }, ordered: false },
  { label: 'text query + keyword filter', req: { q: 'common', filters: { cat: 'books' } }, ordered: false },
  { label: 'browse + keyword filters', req: { filters: { cat: ['games', 'music'], tags: 'sale' } }, ordered: false },
  {
    label: 'browse sorted by a string column',
    req: { filters: { tags: 'gift' }, sort: [{ field: 'name' }] },
    ordered: true,
  },
  { label: 'text query sorted by price', req: { q: 'red', sort: [{ field: 'price', dir: 'desc' }] }, ordered: true },
  { label: 'browse excluding a filter value', req: { filters: { cat: { not: ['tools'] } } }, ordered: false },
];

describe('v2 synchronous reads that miss the page cache', () => {
  let ix: FlakyIndex;
  let mem: MemoryIndex<Item>;

  beforeAll(async () => {
    ix = new FlakyIndex({ store: memoryStoreV2(), name: 'miss', schema: SCHEMA, inlineTombstoneMaxBytes: 0 });
    mem = new MemoryIndex<Item>('miss', SCHEMA);
    // Two segments, an update batch (tombstones in the older segment) and removals, stored as an external `.del`.
    const a = makeItems(1400, 1);
    const b = makeItems(300, 2).map((x, i) => ({
      ...x,
      id: `d${i * 4}`,
      price: 100_000 + i,
      name: `${x.name} updated`,
    }));
    for (const batch of [a, b]) {
      await ix.upsert(batch);
      await mem.upsert(batch);
    }
    const removed = a.filter((_, i) => i % 11 === 3).map((x) => x.id);
    await ix.remove(removed);
    await mem.remove(removed);
  }, 60_000);

  for (const { label, req, ordered } of QUERIES) {
    it(`${label}: every synchronous read missing once is refetched and gives exact results`, async () => {
      ix.mode = 'off';
      const want = await allIds(mem, req);
      const clean = await ix.search({ ...req, facets: ['cat', 'tags'], limit: 20 });
      expect(ordered ? await allIds(ix, req) : (await allIds(ix, req)).sort()).toEqual(
        ordered ? want : [...want].sort(),
      );

      ix.mode = 'once';
      const flakyFirst = await ix.search({ ...req, facets: ['cat', 'tags'], limit: 20 });
      expect(ix.last!.dropped).toBeGreaterThan(0);
      expect(flakyFirst.total).toBe(want.length);
      expect(flakyFirst.totalExact).toBe(clean.totalExact);
      expect(flakyFirst.facets).toEqual(clean.facets);
      expect(flakyFirst.hits.map((h) => h.id)).toEqual(clean.hits.map((h) => h.id));
      const got = await allIds(ix, req);
      expect(ordered ? got : got.sort()).toEqual(ordered ? want : [...want].sort());
      ix.mode = 'off';
    });
  }

  it('fails with too_large instead of returning partial results when reads keep missing', async () => {
    ix.mode = 'always';
    try {
      await expect(ix.search({ q: 'blue -common' })).rejects.toMatchObject({ code: 'too_large' });
      await expect(ix.search({ filters: { cat: 'books' } })).rejects.toMatchObject({ code: 'too_large' });
    } finally {
      ix.mode = 'off';
    }
  });

  it('get() still skips deleted documents when the tombstones were evicted', async () => {
    ix.mode = 'once';
    // `get` never calls the kernel, so arm the reader for the whole call.
    const orig = ix.createReader.bind(ix);
    ix.createReader = (o?: PageReaderV2Options) => {
      const r = orig(o) as FlakyReader;
      r.armed = true;
      return r;
    };
    try {
      const got = await ix.get(['d3', 'd14', 'd1', 'd2']);
      expect(got.map((d) => d.id).sort()).toEqual(['d1', 'd2']);
    } finally {
      ix.createReader = orig;
      ix.mode = 'off';
    }
  });
});

describe('v2 page budget smaller than a query needs', () => {
  it('never returns wrong results: exact or too_large', async () => {
    const items = makeItems(9000, 7);
    const schema: SearchSchema<Item> = { id: 'id', fields: { title: {} }, filterable: ['cat'] };
    const ix = new SegmentsV2Index<Item>({
      store: memoryStoreV2(),
      name: 'tiny',
      schema,
      pages: { pageSize: 4096, budget: 16 << 10 },
      sharedCacheBytes: 0,
    });
    const mem = new MemoryIndex<Item>('tiny', schema);
    await ix.upsert(items);
    await mem.upsert(items);
    let tooLarge = 0;
    for (const q of ['blue -common', '-common', 'common red', 'rare']) {
      const want = await mem.search({ q, limit: 1 });
      try {
        const got = await ix.search({ q, limit: 1 });
        expect(got.total).toBe(want.total);
      } catch (e) {
        expect(e).toMatchObject({ code: 'too_large' });
        tooLarge++;
      }
    }
    // The `common` posting alone is larger than the whole budget.
    expect(tooLarge).toBeGreaterThan(0);
  }, 60_000);
});
