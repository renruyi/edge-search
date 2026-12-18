import { describe, expect, it } from 'vitest';
import { memoryStore, PageReader, SharedPageCache, type CacheLike, type SegmentStore } from '../src/index.js';

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 13 + seed) & 255);

/** A memory store that records every ranged read. */
function recording(objects: Record<string, Uint8Array>) {
  const inner = memoryStore();
  for (const [k, v] of Object.entries(objects)) inner.objects.set(k, { bytes: v, etag: 'e', uploaded: 0 });
  const reads: Array<[string, number, number]> = [];
  const store: SegmentStore = {
    ...inner,
    async read(key, offset, length) {
      reads.push([key, offset, length]);
      return inner.read(key, offset, length);
    },
  };
  const sizeOf = (k: string) => objects[k]?.length ?? 0;
  return { store, reads, sizeOf };
}

/** A Cache API stand-in; `broken` makes match() throw like a cache outage. */
function fakeCache() {
  const entries = new Map<string, Uint8Array>();
  const c = {
    entries,
    broken: false,
    async match(url: string) {
      if (c.broken) throw new Error('cache down');
      const b = entries.get(url);
      return b ? { arrayBuffer: async () => b.slice().buffer } : undefined;
    },
    async put(url: string, r: Response) {
      entries.set(url, new Uint8Array(await r.arrayBuffer()));
    },
  };
  return c satisfies CacheLike;
}

describe('SharedPageCache', () => {
  it('evicts least recently used entries beyond maxBytes and skips oversized ones', () => {
    const c = new SharedPageCache(100);
    c.set('a', new Uint8Array(20));
    c.set('b', new Uint8Array(20));
    c.set('c', new Uint8Array(20));
    expect(c.get('a')).toBeDefined(); // a is now the most recent
    c.set('d', new Uint8Array(25));
    c.set('e', new Uint8Array(25)); // 110 bytes: b (least recent) goes
    expect(c.get('b')).toBeUndefined();
    expect(c.bytes).toBe(90);
    c.set('big', new Uint8Array(26)); // > maxBytes / 4: never cached
    expect(c.get('big')).toBeUndefined();
    c.set('a', new Uint8Array(5)); // replacing adjusts the byte count
    expect(c.bytes).toBe(75);
    c.clear();
    expect(c.bytes).toBe(0);
    expect(c.get('a')).toBeUndefined();
  });
});

describe('PageReader.read', () => {
  const data = bytes(10_000);

  it('returns exact bytes for any range, with page-aligned coalesced GETs', async () => {
    const { store, reads, sizeOf } = recording({ k: data });
    const pr = new PageReader(store, sizeOf, { pageSize: 1024, maxGet: 3 * 1024 });
    for (const [a, b] of [
      [0, 1],
      [1000, 1100],
      [1023, 1025],
      [0, 10_000],
      [9999, 10_000],
      [5000, 5000],
    ] as const)
      expect(await pr.read('k', a, b)).toEqual(data.slice(a, b));
    // ten pages, at most three per GET, each fetched once
    expect(reads.every(([, off, len]) => off % 1024 === 0 && len <= 3 * 1024)).toBe(true);
    expect(reads.reduce((a, [, , len]) => a + len, 0)).toBe(10_000);
    expect(pr.stats.gets).toBe(reads.length);
    expect(pr.stats.bytes).toBe(10_000);
    expect(pr.stats.hits).toBeGreaterThan(0);
  });

  it('rejects ranges outside the object and reads above half the budget', async () => {
    const { store, sizeOf } = recording({ k: data });
    const pr = new PageReader(store, sizeOf, { pageSize: 1024, budget: 8192 });
    await expect(pr.read('k', -1, 5)).rejects.toMatchObject({ code: 'backend_error' });
    await expect(pr.read('k', 0, 10_001)).rejects.toMatchObject({ code: 'backend_error' });
    await expect(pr.read('k', 6, 5)).rejects.toMatchObject({ code: 'backend_error' });
    await expect(pr.read('k', 0, 4097)).rejects.toMatchObject({ code: 'too_large' });
    expect(await pr.read('k', 0, 4096)).toEqual(data.slice(0, 4096));
  });

  it('holds at most the budget beyond the pages of the current read', async () => {
    const big = bytes(64 * 1024);
    const { store, sizeOf } = recording({ k: big });
    const pr = new PageReader(store, sizeOf, { pageSize: 1024, budget: 4096 });
    for (let p = 0; p < 64; p++)
      expect(await pr.read('k', p * 1024 + 3, p * 1024 + 900)).toEqual(big.slice(p * 1024 + 3, p * 1024 + 900));
    expect(pr.stats.held).toBeLessThanOrEqual(4096);
    expect(pr.stats.peakHeld).toBeLessThanOrEqual(4096 + 1024);
    // evicted pages are fetched again; held pages are hits
    const gets = pr.stats.gets;
    await pr.read('k', 63 * 1024, 63 * 1024 + 10);
    expect(pr.stats.gets).toBe(gets);
    await pr.read('k', 0, 10);
    expect(pr.stats.gets).toBe(gets + 1);
  });

  it('concurrent readers share one fetch per page', async () => {
    const { store, reads, sizeOf } = recording({ k: data });
    const pr = new PageReader(store, sizeOf, { pageSize: 1024 });
    const got = await Promise.all([pr.read('k', 0, 3000), pr.read('k', 100, 2000), pr.read('k', 2048, 4000)]);
    expect(got).toEqual([data.slice(0, 3000), data.slice(100, 2000), data.slice(2048, 4000)]);
    expect(reads.reduce((a, [, , len]) => a + len, 0)).toBe(4096); // pages 0–3, once
  });

  it('a failed GET rejects every waiter and is retried by the next read', async () => {
    const { store, sizeOf } = recording({ k: data });
    let fail = true;
    const flaky: SegmentStore = {
      ...store,
      read: (k, o, l) => (fail ? Promise.reject(new Error('boom')) : store.read(k, o, l)),
    };
    const pr = new PageReader(flaky, sizeOf, { pageSize: 1024 });
    const a = pr.read('k', 0, 100);
    const b = pr.read('k', 50, 150);
    await expect(a).rejects.toThrow('boom');
    await expect(b).rejects.toThrow('boom');
    fail = false;
    expect(await pr.read('k', 0, 100)).toEqual(data.slice(0, 100));
  });

  it('rejects short reads from the store', async () => {
    const { store } = recording({ k: data });
    const pr = new PageReader(store, () => 20_000, { pageSize: 1024 }); // claims a larger object
    await expect(pr.read('k', 9000, 11_000)).rejects.toThrow(/short read/);
  });

  it('uses the shared LRU across readers and the Cache API across isolates', async () => {
    const { store, reads, sizeOf } = recording({ k: data });
    const shared = new SharedPageCache(1 << 20);
    const cache = fakeCache();
    const waited: Array<Promise<unknown>> = [];
    const opts = { pageSize: 1024, shared, cache, namespace: 'ns', waitUntil: (p: Promise<unknown>) => waited.push(p) };
    const a = new PageReader(store, sizeOf, opts);
    expect(await a.read('k', 0, 2048)).toEqual(data.slice(0, 2048));
    await Promise.all(waited);
    expect(cache.entries.size).toBe(2);
    expect([...cache.entries.keys()][0]).toContain('/ns/k?p=0&s=1024');

    const b = new PageReader(store, sizeOf, opts); // same isolate: shared LRU
    expect(await b.read('k', 10, 2000)).toEqual(data.slice(10, 2000));
    expect(b.stats.sharedHits).toBe(2);
    expect(reads).toHaveLength(1);

    shared.clear(); // new isolate: the Cache API still has the pages
    const c = new PageReader(store, sizeOf, opts);
    expect(await c.read('k', 10, 2000)).toEqual(data.slice(10, 2000));
    expect(c.stats.cacheHits).toBe(2);
    expect(reads).toHaveLength(1);

    shared.clear();
    cache.broken = true; // a cache outage is a miss, not an error
    const d = new PageReader(store, sizeOf, opts);
    expect(await d.read('k', 10, 2000)).toEqual(data.slice(10, 2000));
    expect(reads).toHaveLength(2);
  });

  it('pages are keyed by namespace and page size', async () => {
    const one = bytes(4096, 1);
    const two = bytes(4096, 2);
    const shared = new SharedPageCache();
    const a = new PageReader(recording({ k: one }).store, () => 4096, { shared, namespace: 'a', pageSize: 1024 });
    const b = new PageReader(recording({ k: two }).store, () => 4096, { shared, namespace: 'b', pageSize: 1024 });
    expect(await a.read('k', 0, 4096)).toEqual(one);
    expect(await b.read('k', 0, 4096)).toEqual(two);
    const c = new PageReader(recording({ k: two }).store, () => 4096, { shared, namespace: 'a', pageSize: 2048 });
    expect(await c.read('k', 0, 4096)).toEqual(two);
  });
});

describe('PageReader.readExact', () => {
  const data = bytes(5000);

  it('reads the exact range once, then from its own pages, the shared LRU or the Cache API', async () => {
    const { store, reads, sizeOf } = recording({ k: data });
    const shared = new SharedPageCache();
    const cache = fakeCache();
    const waited: Array<Promise<unknown>> = [];
    const opts = { shared, cache, waitUntil: (p: Promise<unknown>) => waited.push(p) };
    const a = new PageReader(store, sizeOf, opts);
    expect(await a.readExact('k', 123, 456)).toEqual(data.slice(123, 456));
    expect(reads).toEqual([['k', 123, 333]]);
    expect(await a.readExact('k', 123, 456)).toEqual(data.slice(123, 456));
    expect(a.stats.hits).toBe(1);
    await Promise.all(waited);
    expect(cache.entries.size).toBe(1);

    const b = new PageReader(store, sizeOf, opts);
    expect(await b.readExact('k', 123, 456)).toEqual(data.slice(123, 456));
    expect(b.stats.sharedHits).toBe(1);
    shared.clear();
    const c = new PageReader(store, sizeOf, opts);
    expect(await c.readExact('k', 123, 456)).toEqual(data.slice(123, 456));
    expect(c.stats.cacheHits).toBe(1);
    cache.broken = true;
    shared.clear();
    const d = new PageReader(store, sizeOf, opts);
    expect(await d.readExact('k', 123, 456)).toEqual(data.slice(123, 456));
    expect(reads).toHaveLength(2);
  });

  it('rejects reads above half the budget and short reads', async () => {
    const { store, sizeOf } = recording({ k: data });
    const pr = new PageReader(store, sizeOf, { pageSize: 1024, budget: 4096 });
    await expect(pr.readExact('k', 0, 2049)).rejects.toMatchObject({ code: 'too_large' });
    await expect(pr.readExact('k', 4900, 5100)).rejects.toThrow(/short read/);
    expect(pr.stats.held).toBe(0); // nothing truncated was kept
  });
});

describe('PageReader.prefetch and track', () => {
  it('prefetch loads pages up to the object end and a quarter of the budget', async () => {
    const data = bytes(64 * 1024);
    const { store, reads, sizeOf } = recording({ k: data });
    const pr = new PageReader(store, sizeOf, { pageSize: 1024, budget: 16 * 1024 });
    await pr.prefetch('k', 0, 1 << 30);
    expect(reads.reduce((a, [, , len]) => a + len, 0)).toBe(4096);
    await pr.prefetch('k', 70_000, 80_000); // past the end: nothing
    expect(reads).toHaveLength(1);
    await pr.read('k', 0, 4096);
    expect(reads).toHaveLength(1);
  });

  it('track records decoded bytes and their peak', () => {
    const pr = new PageReader(memoryStore(), () => 0);
    pr.track(100);
    pr.track(50);
    pr.track(-120);
    expect(pr.stats.decoded).toBe(30);
    expect(pr.stats.peakDecoded).toBe(150);
  });
});
