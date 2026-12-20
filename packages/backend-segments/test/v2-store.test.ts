import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  fsStoreV2,
  httpChunkStore,
  memoryStoreV2,
  PageReaderV2,
  r2StoreV2,
  SharedPageCacheV2,
  type CacheLikeV2,
  type R2LikeV2,
  type SegmentStoreV2,
  type StoreOpEvent,
} from '../src/v2/store.js';

function patternBytes(size: number, seed = 17): Uint8Array {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + seed) & 0xff;
  return b;
}

function expectBytesEqual(actual: Uint8Array | null | undefined, expected: Uint8Array): void {
  expect(actual).toBeInstanceOf(Uint8Array);
  expect(actual!.byteLength).toBe(expected.byteLength);
  expect(Buffer.compare(actual!, expected)).toBe(0);
}

function mockCacheApi() {
  const entries = new Map<string, { body: Uint8Array; cacheControl: string }>();
  let matches = 0;
  let puts = 0;
  const cache: CacheLikeV2 = {
    async match(url) {
      matches++;
      const hit = entries.get(url);
      if (!hit) return undefined;
      return {
        async arrayBuffer() {
          return hit.body.slice().buffer;
        },
      };
    },
    async put(url, res) {
      puts++;
      entries.set(url, {
        body: new Uint8Array(await res.arrayBuffer()),
        cacheControl: res.headers.get('cache-control') ?? '',
      });
    },
  };
  return {
    cache,
    entries,
    get matches() {
      return matches;
    },
    get puts() {
      return puts;
    },
  };
}

// ---- r2StoreV2 ---------------------------------------------------------------------------------------------

describe('r2StoreV2', () => {
  function createMockR2() {
    const objects = new Map<string, { bytes: Uint8Array; etag: string; uploaded: Date; meta?: unknown }>();
    let seq = 0;
    let getCalls = 0;
    let headCalls = 0;
    let putCalls = 0;
    let cancelled = 0;

    const bucket: R2LikeV2 & { head: (k: string) => Promise<unknown> } = {
      async head() {
        headCalls++;
        throw new Error('r2StoreV2 must NEVER call bucket.head()');
      },
      async get(key, opts) {
        getCalls++;
        const o = objects.get(key);
        if (!o) return null;
        const slice = opts?.range
          ? o.bytes.slice(opts.range.offset, opts.range.offset + opts.range.length)
          : o.bytes.slice();
        return {
          etag: o.etag,
          size: opts?.range ? slice.byteLength : o.bytes.byteLength,
          body: {
            cancel() {
              cancelled++;
            },
          },
          async arrayBuffer() {
            return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
          },
        };
      },
      async put(key, value, opts) {
        putCalls++;
        const cur = objects.get(key);
        if (opts?.onlyIf) {
          if (opts.onlyIf instanceof Headers) {
            if (opts.onlyIf.get('if-none-match') === '*' && cur) return null;
          } else if (typeof opts.onlyIf === 'object' && 'etagMatches' in opts.onlyIf) {
            const want = (opts.onlyIf as { etagMatches: string }).etagMatches;
            if (!cur || cur.etag !== want) return null;
          }
        }
        const bytes =
          typeof value === 'string'
            ? new TextEncoder().encode(value)
            : value instanceof ArrayBuffer
              ? new Uint8Array(value.slice(0))
              : new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
        const etag = `r2-e${++seq}`;
        objects.set(key, { bytes, etag, uploaded: new Date(), meta: opts?.httpMetadata });
        return { etag };
      },
      async delete(keys) {
        const arr = Array.isArray(keys) ? keys : [keys];
        for (const k of arr) objects.delete(k);
      },
      async list(opts) {
        const prefix = opts?.prefix ?? '';
        const all = [...objects.entries()].filter(([k]) => k.startsWith(prefix)).sort((a, b) => (a[0] < b[0] ? -1 : 1));
        const start = opts?.cursor ? Number(opts.cursor) : 0;
        const limit = Math.min(opts?.limit ?? 1000, 2); // force pagination in tests
        const page = all.slice(start, start + limit);
        const truncated = start + limit < all.length;
        return {
          objects: page.map(([key, v]) => ({ key, size: v.bytes.byteLength, uploaded: v.uploaded, etag: v.etag })),
          truncated,
          cursor: truncated ? String(start + limit) : undefined,
        };
      },
      async createMultipartUpload(key, opts) {
        const chunks: Uint8Array[] = [];
        return {
          async uploadPart(n, val) {
            const b =
              val instanceof ArrayBuffer
                ? new Uint8Array(val.slice(0))
                : new Uint8Array(val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength));
            chunks[n - 1] = b;
            return { partNumber: n, etag: `p${n}` };
          },
          async complete() {
            const total = chunks.reduce((s, c) => s + c.byteLength, 0);
            const out = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              out.set(c, off);
              off += c.byteLength;
            }
            objects.set(key, { bytes: out, etag: `r2-e${++seq}`, uploaded: new Date(), meta: opts?.httpMetadata });
          },
          async abort() {
            chunks.length = 0;
          },
        };
      },
    };

    return {
      bucket,
      objects,
      counts: () => ({ getCalls, headCalls, putCalls, cancelled }),
    };
  }

  it('fetches small objects in 1 bucket.get() with 0 head() calls and enforces maxBytes', async () => {
    const mock = createMockR2();
    const events: StoreOpEvent[] = [];
    const store = r2StoreV2(mock.bucket, { instrumentation: { onOp: (e) => events.push(e) } });

    expect(await store.getSmall('idx/CURRENT')).toBeNull();
    expect(mock.counts().headCalls).toBe(0);
    expect(mock.counts().getCalls).toBe(1);
    expect(store.stats.classB).toBe(1);

    await store.put('idx/CURRENT', '{"gen":1}', {
      contentType: 'application/json',
      cacheControl: 'no-cache',
    });
    expect(mock.objects.get('idx/CURRENT')?.meta).toEqual({
      contentType: 'application/json',
      cacheControl: 'no-cache',
    });

    const got = await store.getSmall('idx/CURRENT', 1024);
    expect(got).not.toBeNull();
    expect(new TextDecoder().decode(got!.bytes)).toBe('{"gen":1}');
    expect(got!.etag).toBe('r2-e1');
    expect(mock.counts().headCalls).toBe(0);
    expect(mock.counts().getCalls).toBe(2);
    expect(store.stats.classA).toBe(1);
    expect(store.stats.classB).toBe(2);
    expect(store.stats.bytesRead).toBe(9);
    expect(store.stats.bytesWritten).toBe(9);

    // Oversized object cancels body stream and throws too_large
    await store.put('idx/big', new Uint8Array(500));
    await expect(store.getSmall('idx/big', 100)).rejects.toThrow(/larger than 100/);
    expect(mock.counts().cancelled).toBe(1);
    expect(events.length).toBeGreaterThanOrEqual(4);
  });

  it('supports conditional putIf (null & etagMatches), pagination list, delete, and exact multipart cuts', async () => {
    const mock = createMockR2();
    const store = r2StoreV2(mock.bucket, { partSize: 5 << 20 });

    // Create-if-not-exists
    expect(await store.putIf('idx/CURRENT', 'v1', null)).toBe(true);
    expect(await store.putIf('idx/CURRENT', 'v2', null)).toBe(false);

    const cur = await store.getSmall('idx/CURRENT');
    expect(cur).not.toBeNull();
    expect(await store.putIf('idx/CURRENT', 'v2', 'wrong-etag')).toBe(false);
    expect(await store.putIf('idx/CURRENT', 'v2', cur!.etag)).toBe(true);

    // Parallel range reads share 1 RTT wave while still counting exact Class B ops
    await store.put('seg/a.eseg', patternBytes(1024));
    await store.put('seg/b.eseg', patternBytes(1024, 99));
    await store.put('seg/c.eseg', patternBytes(1024, 55));
    store.resetStats();

    const [r1, r2] = await Promise.all([store.getRange('seg/a.eseg', 100, 50), store.getRange('seg/b.eseg', 200, 60)]);
    expect(r1.byteLength).toBe(50);
    expect(r2.byteLength).toBe(60);
    expect(store.stats.classB).toBe(2);
    expect(store.stats.rtts).toBe(1);

    // Paginated list
    const listed: string[] = [];
    for await (const x of store.list('seg/')) listed.push(x.key);
    expect(listed).toEqual(['seg/a.eseg', 'seg/b.eseg', 'seg/c.eseg']);

    // Delete
    await store.delete(['seg/c.eseg']);
    expect(mock.objects.has('seg/c.eseg')).toBe(false);

    // Multipart writer: non-trailing parts cut at exact 5 MiB
    const partSizes: number[] = [];
    const origCreate = mock.bucket.createMultipartUpload.bind(mock.bucket);
    mock.bucket.createMultipartUpload = async (k, o) => {
      const mpu = await origCreate(k, o);
      return {
        ...mpu,
        async uploadPart(n, v) {
          partSizes.push(v.byteLength);
          return mpu.uploadPart(n, v);
        },
      };
    };
    const w = await store.writer('seg/huge.eseg', { cacheControl: 'public, max-age=31536000, immutable' });
    const chunk = new Uint8Array(1_500_000);
    for (let i = 0; i < 8; i++) await w.write(chunk); // 12 MB total
    const written = await w.close();
    expect(written).toBe(12_000_000);
    expect(partSizes.slice(0, -1).every((n) => n === 5 << 20)).toBe(true);
    expect(partSizes.reduce((a, b) => a + b, 0)).toBe(12_000_000);
  });
});

// ---- httpChunkStore ----------------------------------------------------------------------------------------

describe('httpChunkStore', () => {
  it('fetches byte ranges with Range header, distinguishes CDN vs origin hits, and handles 200 fallback', async () => {
    const payload = patternBytes(2048, 7);
    let call = 0;
    const seenUrls: string[] = [];
    const seenRanges: Array<string | null> = [];

    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      call++;
      const url = String(input);
      seenUrls.push(url);
      const hdrs = new Headers(init?.headers);
      const range = hdrs.get('range');
      seenRanges.push(range);

      if (url.endsWith('/missing')) {
        return new Response('not found', { status: 404, headers: { 'cf-cache-status': 'MISS' } });
      }
      if (url.endsWith('/CURRENT')) {
        return new Response('{"gen":42}', {
          status: 200,
          headers: { etag: '"e42"', 'cf-cache-status': 'MISS', 'content-length': '10' },
        });
      }
      if (range) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
        const start = Number(m[1]);
        const end = Number(m[2]);
        // Simulate 1st fetch = CDN MISS (origin), 2nd fetch = CDN HIT, 3rd fetch = 200 full-body fallback
        if (call === 3) {
          return new Response(payload as BodyInit, {
            status: 200,
            headers: { 'x-cache': 'HIT from edge' },
          });
        }
        return new Response(payload.subarray(start, end + 1) as BodyInit, {
          status: 206,
          headers: {
            'cf-cache-status': call === 1 ? 'MISS' : 'HIT',
            'cache-control': 'public, max-age=31536000, immutable',
          },
        });
      }
      return new Response(payload as BodyInit, { status: 200 });
    };

    const store = httpChunkStore('https://cdn.example.com/idx/', {
      fetch: mockFetch,
      alignChunks: false,
    });
    expect(store.readOnly).toBe(true);
    expect(store.preferAlignedChunks).toBe(false);

    // 1st call: CDN MISS -> originHits=1, classB=1, cdnHits=0
    const a = await store.getRange('seg/s1.eseg', 100, 256);
    expect(a).toEqual(payload.subarray(100, 356));
    expect(seenUrls[0]).toBe('https://cdn.example.com/idx/seg/s1.eseg');
    expect(seenRanges[0]).toBe('bytes=100-355');
    expect(store.stats.originHits).toBe(1);
    expect(store.stats.classB).toBe(1);
    expect(store.stats.cdnHits).toBe(0);

    // 2nd call: CDN HIT -> cdnHits=1, classB STILL 1!
    const b = await store.getRange('seg/s1.eseg', 100, 256);
    expect(b).toEqual(payload.subarray(100, 356));
    expect(store.stats.cdnHits).toBe(1);
    expect(store.stats.classB).toBe(1);

    // 3rd call: 200 OK full body fallback + x-cache HIT
    const c = await store.getRange('seg/s1.eseg', 500, 64);
    expect(c).toEqual(payload.subarray(500, 564));
    expect(store.stats.cdnHits).toBe(2);
    expect(store.stats.classB).toBe(1);

    // getSmall + 404 + too_large
    const cur = await store.getSmall('CURRENT', 1024);
    expect(cur?.etag).toBe('"e42"');
    expect(new TextDecoder().decode(cur!.bytes)).toBe('{"gen":42}');
    expect(await store.getSmall('missing', 1024)).toBeNull();
    await expect(store.getSmall('CURRENT', 5)).rejects.toThrow(/larger than 5/);

    // Read-only mutations rejected
    await expect(store.put('k', 'v')).rejects.toThrow(/read-only/);
    await expect(store.putIf('k', 'v', null)).rejects.toThrow(/read-only/);
    await expect(store.delete(['k'])).rejects.toThrow(/read-only/);
    await expect(store.writer('k')).rejects.toThrow(/read-only/);
  });

  it('supports chunk URL mode', async () => {
    const data = patternBytes(512, 3);
    const urls: string[] = [];
    const store = httpChunkStore('https://cdn.example.com', {
      mode: 'chunk',
      alignChunks: false,
      fetch: async (input) => {
        urls.push(String(input));
        const u = new URL(String(input));
        const off = Number(u.searchParams.get('offset'));
        const len = Number(u.searchParams.get('length'));
        return new Response(data.subarray(off, off + len) as BodyInit, {
          status: 200,
          headers: { age: '600' },
        });
      },
    });
    const out = await store.getRange('a/b.eseg', 64, 128);
    expect(out).toEqual(data.subarray(64, 192));
    expect(urls[0]).toBe('https://cdn.example.com/a/b.eseg?offset=64&length=128');
    expect(store.stats.cdnHits).toBe(1);
    expect(store.stats.classB).toBe(0);
  });

  it('defaults to fixed aligned 64 KiB CDN chunks so distinct unaligned reads hit the same PoP cache key', async () => {
    const payload = patternBytes(160 << 10, 19); // 160 KiB
    const popCache = new Map<string, Uint8Array>();
    const seenRanges: string[] = [];

    const cdnFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const range = new Headers(init?.headers).get('range') ?? '';
      seenRanges.push(range);
      const cacheKey = `${url}|${range}`;
      const hit = popCache.get(cacheKey);
      if (hit) {
        return new Response(hit as BodyInit, {
          status: 206,
          headers: { 'cf-cache-status': 'HIT', 'cache-control': 'public, max-age=31536000, immutable' },
        });
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      const start = Number(m[1]);
      const end = Number(m[2]);
      const slice = payload.slice(start, Math.min(payload.byteLength, end + 1));
      popCache.set(cacheKey, slice);
      return new Response(slice as BodyInit, {
        status: 206,
        headers: { 'cf-cache-status': 'MISS', 'cache-control': 'public, max-age=31536000, immutable' },
      });
    };

    const store = httpChunkStore('https://cdn.example.com/idx', { fetch: cdnFetch });
    expect(store.preferAlignedChunks).toBe(true);

    // Read 1: [100, 400) -> fetches canonical chunk 0 [0, 65535] (CDN MISS)
    const r1 = await store.getRange('seg/s1.docs', 100, 300);
    expectBytesEqual(r1, payload.subarray(100, 400));
    expect(seenRanges[0]).toBe('bytes=0-65535');
    expect(store.stats.classB).toBe(1);
    expect(store.stats.cdnHits).toBe(0);

    // Read 2: completely different unaligned range [42_000, 43_000) in chunk 0 -> 100% CDN HIT, 0 origin Class B!
    const r2 = await store.getRange('seg/s1.docs', 42_000, 1_000);
    expectBytesEqual(r2, payload.subarray(42_000, 43_000));
    expect(seenRanges[1]).toBe('bytes=0-65535');
    expect(store.stats.classB).toBe(1);
    expect(store.stats.cdnHits).toBe(1);

    // Read 3: spans chunks 0 and 1 ([60_000, 72_000)) -> chunk 0 HIT + chunk 1 MISS in 1 parallel RTT wave!
    const r3 = await store.getRange('seg/s1.docs', 60_000, 12_000);
    expectBytesEqual(r3, payload.subarray(60_000, 72_000));
    expect(seenRanges.slice(2)).toEqual(['bytes=0-65535', 'bytes=65536-131071']);
    expect(store.stats.classB).toBe(2);
    expect(store.stats.cdnHits).toBe(2);
  });

  it('supports configurable 256 KiB CDN chunkSize and auto-aligns PageReaderV2 pageSize', async () => {
    const payload = patternBytes(400 << 10, 31); // 400 KiB = 2 x 256 KiB chunks
    const popCache = new Map<string, Uint8Array>();
    const seenRanges: string[] = [];

    const cdnFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const range = new Headers(init?.headers).get('range') ?? '';
      seenRanges.push(range);
      const key = `${String(input)}|${range}`;
      const hit = popCache.get(key);
      if (hit) {
        return new Response(hit as BodyInit, {
          status: 206,
          headers: { 'cf-cache-status': 'HIT' },
        });
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      const start = Number(m[1]);
      const end = Number(m[2]);
      const slice = payload.slice(start, Math.min(payload.byteLength, end + 1));
      popCache.set(key, slice);
      return new Response(slice as BodyInit, {
        status: 206,
        headers: { 'cf-cache-status': 'MISS' },
      });
    };

    const store = httpChunkStore('https://cdn.example.com/idx', {
      fetch: cdnFetch,
      chunkSize: 256 << 10,
    });
    expect(store.chunkSize).toBe(256 << 10);

    // PageReaderV2 inherits 256 KiB pageSize automatically from store.chunkSize!
    const reader1 = new PageReaderV2(store, { sizeOf: () => payload.byteLength });
    expect(reader1.pageSize).toBe(256 << 10);
    const out1 = await reader1.readAlignedMany([
      { key: 'seg/base.docs', offset: 1_000, length: 2_000 },
      { key: 'seg/base.docs', offset: 300_000, length: 2_000 },
    ]);
    expectBytesEqual(out1[0], payload.subarray(1_000, 3_000));
    expectBytesEqual(out1[1], payload.subarray(300_000, 302_000));
    expect(seenRanges).toEqual(['bytes=0-262143', 'bytes=262144-524287']);
    expect(store.stats.classB).toBe(2);

    // Second cold browser reading different offsets inside those 256 KiB chunks gets 100% CDN PoP hits!
    const reader2 = new PageReaderV2(store, { sizeOf: () => payload.byteLength });
    const out2 = await reader2.readAlignedMany([
      { key: 'seg/base.docs', offset: 150_000, length: 4_000 },
      { key: 'seg/base.docs', offset: 350_000, length: 4_000 },
    ]);
    expectBytesEqual(out2[0], payload.subarray(150_000, 154_000));
    expectBytesEqual(out2[1], payload.subarray(350_000, 354_000));
    expect(store.stats.classB).toBe(2); // ZERO extra origin reads!
    expect(store.stats.cdnHits).toBe(2);
  });
});

// ---- memoryStoreV2 & fsStoreV2 -----------------------------------------------------------------------------

describe.each([
  {
    name: 'memoryStoreV2',
    make: async () => ({
      store: memoryStoreV2({ maxRead: 64 << 10 }),
      cleanup: async () => undefined,
    }),
  },
  {
    name: 'fsStoreV2',
    make: async () => {
      const dir = await mkdtemp(join(tmpdir(), 'edge-search-v2-store-'));
      return {
        store: fsStoreV2(dir, { maxRead: 64 << 10 }),
        cleanup: async () => rm(dir, { recursive: true, force: true }),
      };
    },
  },
])('$name contract', ({ make }) => {
  it('supports put, getSmall, putIf CAS, getRange, list, delete, writer, and maxRead', async () => {
    const { store, cleanup } = await make();
    try {
      expect(await store.getSmall('idx/CURRENT')).toBeNull();
      expect(await store.putIf('idx/CURRENT', '{"gen":1}', null)).toBe(true);
      expect(await store.putIf('idx/CURRENT', '{"gen":2}', null)).toBe(false);

      const s1 = await store.getSmall('idx/CURRENT', 1024);
      expect(s1).not.toBeNull();
      expect(await store.putIf('idx/CURRENT', '{"gen":2}', 'bad')).toBe(false);
      expect(await store.putIf('idx/CURRENT', '{"gen":2}', s1!.etag)).toBe(true);

      const data = patternBytes(4096, 11);
      const w = await store.writer('idx/seg/01.eseg');
      await w.write(data.subarray(0, 1500));
      await w.write(data.subarray(1500));
      expect(await w.close()).toBe(4096);

      const slice = await store.getRange('idx/seg/01.eseg', 1000, 512);
      expect(slice).toEqual(data.subarray(1000, 1512));

      await expect(store.getRange('idx/seg/01.eseg', 0, 128 << 10)).rejects.toThrow(/exceeds maxRead/);
      await expect(store.getSmall('idx/seg/01.eseg', 100)).rejects.toThrow(/larger than 100/);

      const keys: string[] = [];
      for await (const o of store.list('idx/')) keys.push(o.key);
      expect(keys).toEqual(['idx/CURRENT', 'idx/seg/01.eseg']);

      await store.delete(['idx/seg/01.eseg']);
      await expect(store.getRange('idx/seg/01.eseg', 0, 10)).rejects.toThrow(/missing object/);

      expect(store.stats.classA).toBeGreaterThan(0);
      expect(store.stats.classB).toBeGreaterThan(0);
    } finally {
      await cleanup();
    }
  });
});

it('fsStoreV2 rejects path traversal and supports simulated latencyMs hook', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'edge-search-v2-fs-'));
  try {
    const store = fsStoreV2(dir, { instrumentation: { latencyMs: 5 } });
    await expect(store.put('../escape', 'nope')).rejects.toThrow(/bad key/);
    await store.put('ok/file', 'hello');
    expect(store.stats.ioMs).toBeGreaterThanOrEqual(4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- SharedPageCacheV2 -------------------------------------------------------------------------------------

describe('SharedPageCacheV2', () => {
  it('stores zero-copy subarrays, tracks exact backing ArrayBuffer bytes, and compacts fragmented buffers', () => {
    const cache = new SharedPageCacheV2(256 << 10); // 256 KiB budget
    // One 256 KiB coalesced ArrayBuffer split into 4 x 64 KiB views
    const big = patternBytes(256 << 10, 5);
    for (let i = 0; i < 4; i++) {
      cache.set(`p${i}`, big.subarray(i * (64 << 10), (i + 1) * (64 << 10)));
    }

    expect(cache.size).toBe(4);
    expect(cache.bufferCount).toBe(1);
    expect(cache.retainedBytes).toBe(256 << 10);
    expect(cache.logicalBytes).toBe(256 << 10);
    // Zero-copy verified: same backing ArrayBuffer!
    expect(cache.get('p3')!.buffer).toBe(big.buffer);

    // Delete 3 of the 4 pages (>50% dead -> automatic compaction frees 192 KiB!)
    cache.delete('p0');
    cache.delete('p1');
    cache.delete('p2');
    expect(cache.size).toBe(1);
    expect(cache.retainedBytes).toBe(64 << 10);
    expectBytesEqual(cache.get('p3'), big.subarray(192 << 10, 256 << 10));
    expect(cache.get('p3')!.buffer).not.toBe(big.buffer);

    // Inserting many new pages strictly never exceeds maxBytes
    for (let i = 0; i < 20; i++) {
      cache.set(`n${i}`, patternBytes(32 << 10, i));
      expect(cache.retainedBytes).toBeLessThanOrEqual(cache.maxBytes);
    }
  });

  it('keeps pinned entries alive during normal LRU churn while never violating maxBytes', () => {
    const cache = new SharedPageCacheV2(128 << 10);
    const hot = patternBytes(32 << 10, 1);
    cache.set('hot-header', hot, true);
    for (let i = 0; i < 12; i++) {
      cache.set(`cold-${i}`, patternBytes(32 << 10, i + 2));
      expect(cache.retainedBytes).toBeLessThanOrEqual(128 << 10);
    }
    expectBytesEqual(cache.peek('hot-header'), hot);
  });
});

// ---- PageReaderV2 ------------------------------------------------------------------------------------------

describe('PageReaderV2', () => {
  it('coalesces nearby pages across gaps into 1 getRange() and serves zero-copy sync tryGet()', async () => {
    const store = memoryStoreV2();
    const data = patternBytes(512 << 10, 23); // 512 KiB = 16 x 32 KiB pages
    await store.put('seg/01.eseg', data);
    store.resetStats();

    const shared = new SharedPageCacheV2(4 << 20);
    const reader = new PageReaderV2(store, {
      pageSize: 32 << 10,
      budget: 2 << 20,
      maxGet: 512 << 10,
      coalesceGap: 64 << 10, // merge up to 2-page gaps!
      shared,
      sizeOf: () => data.byteLength,
    });

    // Cold sync tryGet returns null
    expect(reader.tryGet('seg/01.eseg', 0, 100)).toBeNull();

    // Request pages 0, 2 (gap = 1 page <= 2 -> merged into 1 GET of [0..2]),
    // AND page 10 (gap = 7 pages > 2 -> separate GET in SAME parallel wave!)
    await reader.prefetchMany([
      { key: 'seg/01.eseg', offset: 100, length: 400 },
      { key: 'seg/01.eseg', offset: 64 << 10, length: 4096 },
      { key: 'seg/01.eseg', offset: 320 << 10, length: 1024 },
    ]);

    expect(store.stats.classB).toBe(2); // 2 coalesced GETs instead of 3!
    expect(store.stats.rtts).toBe(1); // 1 parallel wave!
    expect(reader.stats.waves).toBe(1);
    expect(reader.stats.coalescedPages).toBe(1); // page 1 was merged across gap

    // Synchronous zero-copy tryGet works for requested pages AND the coalesced gap page (page 1)!
    const v0 = reader.tryGet('seg/01.eseg', 100, 400);
    const vSpan = reader.tryGet('seg/01.eseg', 16 << 10, 64 << 10); // spans pages 0, 1, 2!
    const v10 = reader.tryGet('seg/01.eseg', 320 << 10, 1024);
    expectBytesEqual(v0, data.subarray(100, 500));
    expectBytesEqual(vSpan, data.subarray(16 << 10, 80 << 10));
    expectBytesEqual(v10, data.subarray(320 << 10, (320 << 10) + 1024));

    // Zero-copy across page boundaries (pages 0, 1, 2 came from same coalesced ArrayBuffer)!
    expect(v0!.buffer).toBe(vSpan!.buffer);
    expect(store.stats.classB).toBe(2); // zero extra store reads!
  });

  it('deduplicates concurrent misses via singleflight across readers sharing SharedPageCacheV2', async () => {
    const store = memoryStoreV2({ instrumentation: { latencyMs: 15 } });
    const data = patternBytes(128 << 10, 9);
    await store.put('seg/sf.eseg', data);
    store.resetStats();

    const shared = new SharedPageCacheV2(4 << 20);
    const makeReader = () =>
      new PageReaderV2(store, {
        pageSize: 32 << 10,
        shared,
        sizeOf: () => data.byteLength,
      });

    const readers = [makeReader(), makeReader(), makeReader(), makeReader(), makeReader()];
    const results = await Promise.all(readers.map((r) => r.read('seg/sf.eseg', 1000, 40_000)));

    for (const out of results) {
      expectBytesEqual(out, data.subarray(1000, 41_000));
    }
    // Only 1 store GET total across all 5 concurrent readers!
    expect(store.stats.classB).toBe(1);
    const totalSfHits = readers.reduce((s, r) => s + r.stats.singleflightHits, 0);
    expect(totalSfHits).toBeGreaterThanOrEqual(4);
  });

  it('does not share inflight promises across readers when shareInflight is false, while still sharing cached bytes', async () => {
    const store = memoryStoreV2({ instrumentation: { latencyMs: 15 } });
    const data = patternBytes(128 << 10, 11);
    await store.put('seg/no-sf.eseg', data);
    store.resetStats();

    const shared = new SharedPageCacheV2(4 << 20, { shareInflight: false });
    const makeReader = () => new PageReaderV2(store, { pageSize: 32 << 10, shared, sizeOf: () => data.byteLength });
    const readers = [makeReader(), makeReader()];
    const results = await Promise.all(readers.map((r) => r.read('seg/no-sf.eseg', 1000, 40_000)));
    for (const out of results) expectBytesEqual(out, data.subarray(1000, 41_000));
    expect(readers.reduce((s, r) => s + r.stats.singleflightHits, 0)).toBe(0);
    expect(store.stats.classB).toBe(2);

    // Subsequent reader hits the shared bytes cache with 0 store GETs.
    const r3 = makeReader();
    const out3 = await r3.read('seg/no-sf.eseg', 1000, 40_000);
    expectBytesEqual(out3, data.subarray(1000, 41_000));
    expect(store.stats.classB).toBe(2);
    expect(r3.stats.sharedHits).toBeGreaterThanOrEqual(2);
  });

  it('integrates with Cloudflare Cache API (immutable) for 0 origin reads on cold isolate', async () => {
    const store = memoryStoreV2();
    const data = patternBytes(128 << 10, 41);
    await store.put('seg/c.eseg', data);
    store.resetStats();

    const mockCache = mockCacheApi();
    const pendingPuts: Promise<unknown>[] = [];

    // Isolate 1: cold read populates Cache API via waitUntil
    const r1 = new PageReaderV2(store, {
      pageSize: 32 << 10,
      cache: mockCache.cache,
      namespace: 'jobs',
      waitUntil: (p) => pendingPuts.push(p),
      sizeOf: () => data.byteLength,
    });
    const b1 = await r1.read('seg/c.eseg', 0, 50_000);
    await Promise.all(pendingPuts);
    expectBytesEqual(b1, data.subarray(0, 50_000));
    expect(store.stats.classB).toBe(1);
    expect(mockCache.puts).toBe(2); // 2 aligned 32 KiB pages
    for (const entry of mockCache.entries.values()) {
      expect(entry.cacheControl).toContain('immutable');
    }

    // Isolate 2: completely fresh reader & fresh shared cache -> 100% Cache API hits, 0 store reads!
    const r2 = new PageReaderV2(store, {
      pageSize: 32 << 10,
      cache: mockCache.cache,
      namespace: 'jobs',
      sizeOf: () => data.byteLength,
    });
    const b2 = await r2.read('seg/c.eseg', 0, 50_000);
    expectBytesEqual(b2, data.subarray(0, 50_000));
    expect(store.stats.classB).toBe(1); // ZERO new origin reads!
    expect(r2.stats.cacheHits).toBe(2);
  });

  it('coalesces scattered readExactMany calls (e.g. .docs blocks) with zero-copy subarrays', async () => {
    const store = memoryStoreV2();
    const data = patternBytes(256 << 10, 77);
    await store.put('seg/01.docs', data);
    store.resetStats();

    const reader = new PageReaderV2(store, {
      pageSize: 64 << 10,
      coalesceGap: 4 << 10,
      maxGet: 64 << 10,
    });

    // Ranges 0 and 1 are 2 KiB apart (<= 4 KiB gap -> coalesced into 1 GET); range 2 is far away -> 2nd GET
    const slices = await reader.readExactMany([
      { key: 'seg/01.docs', offset: 1000, length: 500 },
      { key: 'seg/01.docs', offset: 3500, length: 700 },
      { key: 'seg/01.docs', offset: 200_000, length: 600 },
    ]);

    expect(slices[0]).toEqual(data.subarray(1000, 1500));
    expect(slices[1]).toEqual(data.subarray(3500, 4200));
    expect(slices[2]).toEqual(data.subarray(200_000, 200_600));
    expect(slices[0]!.buffer).toBe(slices[1]!.buffer); // zero-copy from single coalesced fetch!
    expect(store.stats.classB).toBe(2);
    expect(store.stats.rtts).toBe(1);

    // Subsequent sync tryGetExact hits with 0 store calls
    expect(reader.tryGetExact('seg/01.docs', 1000, 500)).toEqual(data.subarray(1000, 1500));
    expect(store.stats.classB).toBe(2);
  });

  it('strictly enforces ArrayBuffer budget across large sequential and random scans', async () => {
    const store = memoryStoreV2();
    const totalSize = 2 << 20; // 2 MiB object
    const data = patternBytes(totalSize, 13);
    await store.put('seg/big.eseg', data);

    const budget = 128 << 10; // 128 KiB strict budget
    const reader = new PageReaderV2(store, {
      pageSize: 16 << 10,
      budget,
      maxGet: 64 << 10,
      sizeOf: () => totalSize,
    });

    for (let off = 0; off < totalSize; off += 24 << 10) {
      const len = Math.min(20 << 10, totalSize - off);
      const got = await reader.read('seg/big.eseg', off, len);
      expectBytesEqual(got, data.subarray(off, off + len));
      expect(reader.stats.held).toBeLessThanOrEqual(budget);
    }
    expect(reader.stats.peakHeld).toBeLessThanOrEqual(budget);
  });

  it('routes readExactMany through fixed aligned chunks when Cache API is active so distinct .docs blocks hit cache', async () => {
    const store = memoryStoreV2();
    const data = patternBytes(192 << 10, 55); // 3 x 64 KiB chunks
    await store.put('seg/01.docs', data);
    store.resetStats();

    const mockCache = mockCacheApi();
    const pending: Promise<unknown>[] = [];

    // Cold isolate 1 fetches 2 small blocks in chunks 0 and 2 via readExactMany
    const r1 = new PageReaderV2(store, {
      pageSize: 64 << 10,
      cache: mockCache.cache,
      namespace: 'idx',
      waitUntil: (p) => pending.push(p),
      sizeOf: () => data.byteLength,
    });
    const out1 = await r1.readExactMany([
      { key: 'seg/01.docs', offset: 1_000, length: 500 },
      { key: 'seg/01.docs', offset: 140_000, length: 700 },
    ]);
    await Promise.all(pending);
    expectBytesEqual(out1[0], data.subarray(1_000, 1_500));
    expectBytesEqual(out1[1], data.subarray(140_000, 140_700));
    // Chunks 0 and 2 have a 1-page (64 KiB) gap <= default coalesceGap -> coalesced into 1 origin Class B op!
    expect(store.stats.classB).toBe(1);
    expect(mockCache.puts).toBe(3);

    // Brand-new cold isolate 2 fetches DIFFERENT blocks inside chunks 0 and 2 -> 100% Cache API hits, 0 origin reads!
    const r2 = new PageReaderV2(store, {
      pageSize: 64 << 10,
      cache: mockCache.cache,
      namespace: 'idx',
      sizeOf: () => data.byteLength,
    });
    const out2 = await r2.readAlignedMany([
      { key: 'seg/01.docs', offset: 25_000, length: 900 },
      { key: 'seg/01.docs', offset: 160_000, length: 800 },
    ]);
    expectBytesEqual(out2[0], data.subarray(25_000, 25_900));
    expectBytesEqual(out2[1], data.subarray(160_000, 160_800));
    expect(store.stats.classB).toBe(1); // ZERO new origin reads!
    expect(r2.stats.cacheHits).toBe(2);
  });

  it('shares the exact maxBytes budget between raw pages and decoded objects in SharedPageCacheV2', () => {
    const shared = new SharedPageCacheV2(128 << 10); // 128 KiB unified budget
    shared.set('raw-1', patternBytes(64 << 10, 1));
    shared.setDecoded('doc-block-0', [{ id: 'a' }], 32 << 10);
    expect(shared.retainedBytes).toBe(64 << 10);
    expect(shared.decodedBytes).toBe(32 << 10);
    expect(shared.bytes).toBe(96 << 10);
    expect(shared.getDecoded<Array<{ id: string }>>('doc-block-0')).toEqual([{ id: 'a' }]);

    // Adding more decoded blocks evicts LRU raw/decoded entries so total bytes NEVER exceeds 128 KiB
    for (let i = 1; i <= 10; i++) {
      shared.setDecoded(`doc-block-${i}`, [{ id: `d${i}` }], 32 << 10);
      expect(shared.bytes).toBeLessThanOrEqual(128 << 10);
    }
    expect(shared.has('raw-1')).toBe(false);
    expect(shared.getDecoded<Array<{ id: string }>>('doc-block-10')).toEqual([{ id: 'd10' }]);

    // PageReaderV2 passthrough shares the same SharedPageCacheV2 decoded cache across queries
    const store = memoryStoreV2();
    const readerA = new PageReaderV2(store, { shared, namespace: 'ns' });
    const readerB = new PageReaderV2(store, { shared, namespace: 'ns' });
    readerA.setDecoded('blk#7', [{ id: 'seven' }], 4096);
    expect(readerB.getDecoded<Array<{ id: string }>>('blk#7')).toEqual([{ id: 'seven' }]);
    expect(shared.bytes).toBeLessThanOrEqual(128 << 10);

    // Pinned Hot Headers are protected from being evicted by oversized unpinned decoded columns
    const cache2 = new SharedPageCacheV2(128 << 10);
    const hotHeader = patternBytes(48 << 10, 99);
    cache2.set('hot-hdr', hotHeader, true);
    // Attempt to cache a 100 KiB unpinned column (> 128 - 48 = 80 KiB available for unpinned) -> rejected!
    cache2.setDecoded('huge-col', { big: true }, 100 << 10, false);
    expect(cache2.peek('hot-hdr')).toBe(hotHeader);
    expect(cache2.peekDecoded('huge-col')).toBeUndefined();
    expect(cache2.bytes).toBe(48 << 10);

    // A 64 KiB unpinned column fits cleanly alongside the 48 KiB pinned Hot Header
    cache2.setDecoded('col-facets', { packed: true }, 64 << 10, false);
    expect(cache2.getDecoded('col-facets')).toEqual({ packed: true });
    expect(cache2.peek('hot-hdr')).toBe(hotHeader);
    expect(cache2.bytes).toBe(112 << 10);
  });
});

// Type-check helper: ensure all stores satisfy SegmentStoreV2
const _typeCheck: SegmentStoreV2[] = [memoryStoreV2(), httpChunkStore('https://example.com')];
void _typeCheck;
