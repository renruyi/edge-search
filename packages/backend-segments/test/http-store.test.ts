/**
 * The HTTP store protocol end to end: the Node client (`httpStore`) talks to `handleStoreRequest` over a fetch stub
 * backed by an in-memory R2 bucket, so ranged reads, conditional puts, listings, deletes and multipart uploads are
 * exercised through real Request / Response objects.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobs, jobSchema, type Job } from '../../../bench/generator/jobs.js';
import { httpStore } from '../node/index.js';
import { handleStoreRequest, SegmentsIndex, type R2Multipart } from '../src/index.js';

const BASE = 'https://store.test/v1/store';

interface FakeObject {
  bytes: Uint8Array;
  etag: string;
  uploaded: Date;
}

/** An in-memory bucket with the R2 binding surface the handler uses (ranges, onlyIf, multipart, cursors). */
function fakeBucket() {
  const objects = new Map<string, FakeObject>();
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  let seq = 0;
  const bytesOf = (v: ArrayBuffer | ArrayBufferView | string) =>
    typeof v === 'string'
      ? new TextEncoder().encode(v)
      : v instanceof ArrayBuffer
        ? new Uint8Array(v.slice(0))
        : new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  const body = (b: Uint8Array, etag: string) => ({
    etag,
    size: b.length,
    arrayBuffer: async () => b.slice().buffer,
  });
  const mpu = (key: string, uploadId: string) => ({
    uploadId,
    async uploadPart(n: number, v: ArrayBuffer | ArrayBufferView | ReadableStream) {
      const u = uploads.get(uploadId);
      if (!u || u.key !== key) throw new Error(`no upload ${uploadId}`);
      u.parts.set(n, bytesOf(v as ArrayBufferView));
      return { partNumber: n, etag: `p${n}-${u.parts.get(n)!.length}` };
    },
    async complete(parts: Array<{ partNumber: number; etag: string }>) {
      const u = uploads.get(uploadId);
      if (!u) throw new Error(`no upload ${uploadId}`);
      const chunks = parts.map((p) => u.parts.get(p.partNumber)!);
      const out = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.length;
      }
      objects.set(key, { bytes: out, etag: `e${++seq}`, uploaded: new Date() });
      uploads.delete(uploadId);
      return {};
    },
    async abort() {
      uploads.delete(uploadId);
    },
  });
  const bucket: R2Multipart = {
    async get(key, options) {
      const o = objects.get(key);
      if (!o) return null;
      if (!options?.range) return body(o.bytes, o.etag);
      const { offset, length } = options.range;
      return body(o.bytes.slice(offset, offset + length), o.etag);
    },
    async head(key) {
      const o = objects.get(key);
      return o ? { etag: o.etag, size: o.bytes.length } : null;
    },
    async put(key, value, options) {
      const cur = objects.get(key);
      const onlyIf = options?.onlyIf as Headers | { etagMatches: string } | undefined;
      if (onlyIf instanceof Headers) {
        if (onlyIf.get('if-none-match') === '*' && cur) return null;
      } else if (onlyIf && cur?.etag !== onlyIf.etagMatches) return null;
      objects.set(key, { bytes: bytesOf(value), etag: `e${++seq}`, uploaded: new Date() });
      return {};
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    async list(options) {
      const all = [...objects.keys()].filter((k) => k.startsWith(options?.prefix ?? '')).sort();
      const from = options?.cursor ? Number(options.cursor) : 0;
      const limit = Math.min(options?.limit ?? 1000, 2); // tiny pages: exercise cursors
      const page = all.slice(from, from + limit);
      return {
        objects: page.map((key) => ({
          key,
          size: objects.get(key)!.bytes.length,
          uploaded: objects.get(key)!.uploaded,
        })),
        truncated: from + limit < all.length,
        cursor: String(from + limit),
      };
    },
    async createMultipartUpload(key) {
      const id = `u${++seq}`;
      uploads.set(id, { key, parts: new Map() });
      return mpu(key, id);
    },
    resumeMultipartUpload: (key, uploadId) => mpu(key, uploadId),
  };
  return { bucket, objects, uploads };
}

interface Served {
  bucket: R2Multipart;
  objects: Map<string, FakeObject>;
  uploads: Map<string, unknown>;
  requests: Array<{ method: string; url: string; auth: string | null }>;
  /** Responses to send instead of the handler's, consumed first. */
  faults: Array<Fault>;
  /** Per-request fault (checked when `faults` is empty): `lost` runs the handler, then drops its response. */
  faultOn?: (method: string, url: URL) => Fault | undefined;
}

type Fault = 'network' | 'lost' | number;

/** Routes global fetch to `handleStoreRequest` mounted at {@link BASE}. */
function serve(allow?: (key: string) => boolean): Served {
  const s: Served = { ...fakeBucket(), requests: [], faults: [] };
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const req = new Request(input, init);
    s.requests.push({ method: req.method, url: req.url, auth: req.headers.get('authorization') });
    const fault = s.faults.shift() ?? s.faultOn?.(req.method, new URL(req.url));
    if (fault === 'network') throw new TypeError('fetch failed');
    if (typeof fault === 'number') return new Response('injected', { status: fault });
    const path = new URL(req.url).pathname.slice(new URL(BASE).pathname.length);
    const r = (await handleStoreRequest(req, path, s.bucket, allow)) ?? new Response('no route', { status: 404 });
    if (fault === 'lost') {
      await r.arrayBuffer(); // the server finished; the client never hears back
      throw new TypeError('fetch failed');
    }
    return r;
  });
  return s;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Requests of one kind: `create`, `part`, `done`, `abort`, `head` (multipart + HEAD) or `list`. */
const kind = (method: string, url: URL): string => {
  const p = url.pathname;
  if (p.endsWith('/list')) return 'list';
  if (method === 'HEAD') return 'head';
  if (!p.includes('/mpu/')) return 'other';
  if (method === 'DELETE') return 'abort';
  if (method === 'PUT') return 'part';
  return url.searchParams.has('done') ? 'done' : 'create';
};
const kinds = (s: Served) => s.requests.map((r) => kind(r.method, new URL(r.url)));

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);

describe('httpStore ↔ handleStoreRequest', () => {
  it('round-trips puts, ranged reads, small reads, listings and deletes', async () => {
    const s = serve();
    const st = httpStore({ url: `${BASE}/`, token: 'secret', retries: 0 });
    const data = bytes(1000);
    await st.put('ix/seg/a b/post', data);
    await st.put('ix/CURRENT', 'héllo');
    expect(s.requests.every((r) => r.auth === 'Bearer secret')).toBe(true);
    expect(s.objects.has('ix/seg/a b/post')).toBe(true); // key with a space survives the URL encoding

    expect(await st.read('ix/seg/a b/post', 100, 50)).toEqual(data.slice(100, 150));
    expect(await st.read('ix/seg/a b/post', 990, 50)).toEqual(data.slice(990)); // short read at the end
    expect(await st.read('ix/seg/a b/post', 10, 0)).toEqual(new Uint8Array(0));

    const small = await st.getSmall('ix/CURRENT', 64);
    expect(new TextDecoder().decode(small!.bytes)).toBe('héllo');
    expect(small!.etag).toBe(s.objects.get('ix/CURRENT')!.etag);
    expect(await st.getSmall('ix/none', 64)).toBeNull();

    for (const k of ['ix/x/1', 'ix/x/2', 'ix/x/3', 'other/1']) await st.put(k, 'v');
    const listed: string[] = [];
    for await (const o of st.list('ix/x/')) listed.push(o.key);
    expect(listed).toEqual(['ix/x/1', 'ix/x/2', 'ix/x/3']); // across several bucket pages

    await st.delete(['ix/x/1', 'ix/x/3']);
    expect([...s.objects.keys()].filter((k) => k.startsWith('ix/x/'))).toEqual(['ix/x/2']);
  });

  it('putIf creates once, then swaps only on the current etag', async () => {
    serve();
    const st = httpStore({ url: BASE, retries: 0 });
    expect(await st.putIf('ix/CURRENT', 'a', null)).toBe(true);
    expect(await st.putIf('ix/CURRENT', 'b', null)).toBe(false);
    const e1 = (await st.getSmall('ix/CURRENT', 10))!.etag;
    expect(await st.putIf('ix/CURRENT', 'c', 'stale')).toBe(false);
    expect(await st.putIf('ix/CURRENT', 'c', e1)).toBe(true);
    expect(await st.putIf('ix/CURRENT', 'd', e1)).toBe(false);
    expect(new TextDecoder().decode((await st.getSmall('ix/CURRENT', 10))!.bytes)).toBe('c');
  });

  it('a missing object fails a ranged read at once (404, no retries)', async () => {
    const s = serve();
    const st = httpStore({ url: BASE, retries: 3 });
    await expect(st.read('ix/missing', 0, 10)).rejects.toMatchObject({ code: 'backend_error' });
    expect(s.requests).toHaveLength(1);
  });

  it('getSmall above the limit throws too_large (413, no retries)', async () => {
    const s = serve();
    const st = httpStore({ url: BASE, retries: 3 });
    await st.put('ix/big', bytes(100));
    s.requests.length = 0;
    await expect(st.getSmall('ix/big', 99)).rejects.toMatchObject({ code: 'too_large' });
    expect(s.requests).toHaveLength(1);
    expect((await st.getSmall('ix/big', 100))!.bytes).toHaveLength(100);
  });

  it('retries network errors and 5xx with backoff, then gives up', async () => {
    vi.useFakeTimers();
    const s = serve();
    const st = httpStore({ url: BASE, retries: 2 });
    await st.put('ix/k', bytes(10));
    s.requests.length = 0;
    s.faults.push('network', 503);
    const ok = st.read('ix/k', 0, 4);
    await vi.runAllTimersAsync();
    expect(await ok).toEqual(bytes(10).slice(0, 4));
    expect(s.requests).toHaveLength(3);

    s.requests.length = 0;
    s.faults.push(500, 502, 'network');
    const t0 = Date.now(); // the fake clock: total backoff, not wall time
    const failed = st.read('ix/k', 0, 4);
    failed.catch(() => undefined);
    await vi.runAllTimersAsync();
    await expect(failed).rejects.toThrow(/fetch failed/);
    expect(s.requests).toHaveLength(3); // 1 + retries, no extra request
    expect(Date.now() - t0).toBe(500 + 1000); // no backoff after the last attempt
  });

  it('does not retry client errors', async () => {
    const s = serve();
    const st = httpStore({ url: BASE, retries: 3 });
    s.faults.push(416);
    await expect(st.read('ix/k', 5000, 4)).rejects.toThrow(/416/);
    expect(s.requests).toHaveLength(1);
  });

  it('streams large objects as equal multipart parts; small ones as one put', async () => {
    const s = serve();
    const st = httpStore({ url: BASE, partSize: 1000, retries: 0 });
    const w = await st.writer('ix/seg/1/post');
    const all: number[] = [];
    for (let i = 0; i < 7; i++) {
      const c = bytes(333, i);
      all.push(...c);
      await w.write(c);
    }
    expect(await w.close()).toBe(7 * 333);
    expect(s.objects.get('ix/seg/1/post')!.bytes).toEqual(Uint8Array.from(all));
    const partPuts = s.requests.filter((r) => r.method === 'PUT' && r.url.includes('part='));
    expect(partPuts).toHaveLength(3); // 1000 + 1000 + 331
    expect(s.uploads.size).toBe(0);

    s.requests.length = 0;
    const small = await st.writer('ix/seg/1/dict');
    await small.write(bytes(10));
    expect(await small.close()).toBe(10);
    expect(s.requests.map((r) => r.method)).toEqual(['PUT']);
    expect(s.objects.get('ix/seg/1/dict')!.bytes).toEqual(bytes(10));
  });

  it('abort cancels the multipart upload and writes nothing', async () => {
    const s = serve();
    const st = httpStore({ url: BASE, partSize: 100, retries: 0 });
    const w = await st.writer('ix/seg/2/post');
    await w.write(bytes(250));
    expect(s.uploads.size).toBe(1);
    await w.abort();
    expect(s.uploads.size).toBe(0);
    expect(s.objects.has('ix/seg/2/post')).toBe(false);
    const quiet = await st.writer('ix/seg/3/post'); // nothing uploaded yet: abort sends nothing
    s.requests.length = 0;
    await quiet.abort();
    expect(s.requests).toHaveLength(0);
  });

  /** Writes 250 bytes in 100-byte parts (an upload of 3 parts) and closes; the result settles after all backoffs. */
  const upload = async (st: ReturnType<typeof httpStore>, key: string) => {
    const w = await st.writer(key);
    const run = (async () => {
      await w.write(bytes(250));
      return w.close();
    })();
    run.catch(() => undefined);
    await vi.runAllTimersAsync();
    return { w, run };
  };

  it('a complete whose response was lost succeeds once the object is there', async () => {
    vi.useFakeTimers();
    const s = serve();
    const st = httpStore({ url: BASE, partSize: 100, retries: 3 });
    let lost = false;
    s.faultOn = (m, u) => (kind(m, u) === 'done' && !lost ? ((lost = true), 'lost') : undefined);
    const { run } = await upload(st, 'ix/seg/4/post');
    expect(await run).toBe(250);
    expect(s.objects.get('ix/seg/4/post')!.bytes).toEqual(bytes(250));
    expect(kinds(s).filter((k) => k === 'done')).toHaveLength(1); // HEAD settled it before a second complete
    expect(kinds(s)).toContain('head');
    expect(s.uploads.size).toBe(0);
  });

  it('a retried complete that fails because the first one landed counts as done', async () => {
    vi.useFakeTimers();
    const s = serve();
    const st = httpStore({ url: BASE, partSize: 100, retries: 3 });
    let lost = false;
    // HEAD fails once (the check right after the lost response), so the complete really is sent again.
    let heads = 0;
    s.faultOn = (m, u) => {
      const k = kind(m, u);
      if (k === 'done' && !lost) return ((lost = true), 'lost');
      if (k === 'head' && heads++ === 0) return 'network';
      return undefined;
    };
    const { run } = await upload(st, 'ix/seg/5/post');
    expect(await run).toBe(250);
    expect(kinds(s).filter((k) => k === 'done')).toHaveLength(2); // second one: 502 "no upload"
    expect(s.objects.get('ix/seg/5/post')!.bytes).toEqual(bytes(250));
  });

  it('a complete that keeps failing surfaces the error and aborts the upload', async () => {
    vi.useFakeTimers();
    const s = serve();
    const st = httpStore({ url: BASE, partSize: 100, retries: 2 });
    s.faultOn = (m, u) => (kind(m, u) === 'done' ? 502 : undefined);
    const { w, run } = await upload(st, 'ix/seg/6/post');
    await expect(run).rejects.toThrow(/502/);
    expect(kinds(s).filter((k) => k === 'done')).toHaveLength(3);
    expect(kinds(s)).toContain('abort');
    expect(s.uploads.size).toBe(0); // no orphan multipart upload left in the bucket
    expect(s.objects.has('ix/seg/6/post')).toBe(false);
    await expect(w.close()).rejects.toThrow(/502/); // the writer stays failed
  });

  it('a failed part upload aborts the multipart upload', async () => {
    vi.useFakeTimers();
    const s = serve();
    const st = httpStore({ url: BASE, partSize: 100, retries: 1 });
    s.faultOn = (m, u) => (kind(m, u) === 'part' && u.searchParams.get('part') === '2' ? 503 : undefined);
    const { w, run } = await upload(st, 'ix/seg/7/post');
    await expect(run).rejects.toThrow(/503/);
    expect(s.uploads.size).toBe(0);
    s.faultOn = undefined;
    await expect(w.write(bytes(10))).rejects.toThrow(/503/); // no half-written object from later calls
    await expect(w.close()).rejects.toThrow(/503/);
    expect(s.objects.has('ix/seg/7/post')).toBe(false);
  });

  it('never retries a multipart create (a lost response would orphan an upload)', async () => {
    vi.useFakeTimers();
    const s = serve();
    const st = httpStore({ url: BASE, partSize: 100, retries: 3 });
    s.faultOn = (m, u) => (kind(m, u) === 'create' ? 'lost' : undefined);
    const { run } = await upload(st, 'ix/seg/8/post');
    await expect(run).rejects.toThrow(/fetch failed/);
    expect(kinds(s).filter((k) => k === 'create')).toHaveLength(1);
    expect(s.uploads.size).toBe(1); // the one upload the lost create made (no id to abort) — not one per retry

    s.requests.length = 0;
    s.faultOn = (m, u) => (kind(m, u) === 'create' ? 502 : undefined);
    const again = await upload(st, 'ix/seg/9/post');
    await expect(again.run).rejects.toThrow(/502/);
    expect(kinds(s)).toEqual(['create']);
  });

  it('pages listings through cursors', async () => {
    const s = serve();
    const st = httpStore({ url: BASE, retries: 0 });
    const keys = Array.from({ length: 7 }, (_, i) => `ix/p/${i}`);
    for (const k of keys) await st.put(k, 'v');
    await st.put('ix/q', 'v');
    s.requests.length = 0;
    const listed: string[] = [];
    for await (const o of st.list('ix/p/')) {
      expect(o).toMatchObject({ size: 1, uploaded: expect.any(Number) });
      listed.push(o.key);
    }
    expect(listed).toEqual(keys);
    expect(kinds(s)).toEqual(['list', 'list', 'list', 'list']); // the fake bucket's pages hold 2 keys
    expect(new URL(s.requests[1]!.url).searchParams.get('cursor')).toBe('2');
    const empty: string[] = [];
    for await (const o of st.list('none/')) empty.push(o.key);
    expect(empty).toEqual([]);
  });

  it('lists against an older handler that answers a bare array', async () => {
    const s = serve();
    const st = httpStore({ url: BASE, retries: 0 });
    vi.stubGlobal('fetch', async (input: string) => {
      s.requests.push({ method: 'GET', url: input, auth: null });
      return Response.json([
        { key: 'ix/a', size: 1, uploaded: 5 },
        { key: 'ix/b', size: 2, uploaded: 6 },
      ]);
    });
    const listed = [];
    for await (const o of st.list('ix/')) listed.push(o);
    expect(listed).toEqual([
      { key: 'ix/a', size: 1, uploaded: 5 },
      { key: 'ix/b', size: 2, uploaded: 6 },
    ]);
    expect(s.requests).toHaveLength(1);
  });

  it('a whole index built and queried through the protocol', async () => {
    serve();
    const store = httpStore({ url: BASE, retries: 0 });
    const ix = new SegmentsIndex<Job>({ store, name: 'jobs', schema: jobSchema as never, manifestTtlMs: 0 });
    const docs = [...jobs({ seed: 21, count: 120 })];
    await ix.upsert(docs.slice(0, 60));
    await ix.upsert(docs.slice(60));
    await ix.remove([docs[0]!.id]);
    expect(await ix.count()).toBe(119);
    const r = await ix.search({ q: 'nurse', limit: 3 });
    expect(r.hits.length).toBeGreaterThan(0);
  });
});

describe('handleStoreRequest input checks', () => {
  const call = async (method: string, path: string, body?: BodyInit, allow?: (k: string) => boolean) => {
    const { bucket, objects } = fakeBucket();
    objects.set('ix/a', { bytes: bytes(20), etag: 'e0', uploaded: new Date() });
    const req = new Request(BASE + path, { method, body });
    const r = await handleStoreRequest(req, path.split('?')[0]!, bucket, allow);
    return { r, objects };
  };
  const status = async (method: string, path: string, body?: BodyInit, allow?: (k: string) => boolean) =>
    (await call(method, path, body, allow)).r?.status;

  it('rejects keys outside the allowed prefix, parent segments and bad encodings with 400', async () => {
    const allow = (k: string) => k.startsWith('ix/');
    expect(await status('GET', '/o/other/a?offset=0&length=1', undefined, allow)).toBe(400);
    expect(await status('GET', '/o/ix/../secret?offset=0&length=1', undefined, allow)).toBe(400);
    expect(await status('GET', '/o/ix/%E0%A4%A?offset=0&length=1', undefined, allow)).toBe(400);
    expect(await status('GET', '/list?prefix=other/', undefined, allow)).toBe(400);
    expect(await status('POST', '/delete', JSON.stringify(['ix/a', 'other/b']), allow)).toBe(400);
    expect(await status('GET', '/o/ix/a?offset=0&length=1', undefined, allow)).toBe(200);
  });

  it('rejects malformed numbers instead of ignoring the size limit', async () => {
    expect(await status('GET', '/o/ix/a?small=abc')).toBe(400); // was NaN: no size check at all
    expect(await status('GET', '/o/ix/a?small=-1')).toBe(400);
    expect(await status('GET', '/o/ix/a?small=19')).toBe(413);
    expect(await status('GET', '/o/ix/a?offset=x&length=4')).toBe(400);
    expect(await status('GET', '/o/ix/a?offset=1.5&length=4')).toBe(400);
    expect(await status('GET', '/o/ix/a?offset=0&length=-4')).toBe(400);
    expect(await status('PUT', '/mpu/ix/a?id=u1&part=0', 'x')).toBe(400);
    expect(await status('PUT', '/mpu/ix/a?id=u1&part=nope', 'x')).toBe(400);
  });

  it('rejects malformed delete and complete bodies with 400', async () => {
    expect(await status('POST', '/delete', 'not json')).toBe(400);
    expect(await status('POST', '/delete', JSON.stringify({ keys: ['ix/a'] }))).toBe(400);
    expect(await status('POST', '/delete', JSON.stringify([1, 2]))).toBe(400);
    expect(await status('POST', '/mpu/ix/a?id=u1&done', '{')).toBe(400);
    const { r, objects } = await call('POST', '/delete', JSON.stringify(['ix/a']));
    expect(await r!.json()).toEqual({ deleted: 1 });
    expect(objects.size).toBe(0);
  });

  it('reads: defaults, empty ranges, missing objects', async () => {
    const { r } = await call('GET', '/o/ix/a?offset=5&length=3');
    expect(new Uint8Array(await r!.arrayBuffer())).toEqual(bytes(20).slice(5, 8));
    const empty = (await call('GET', '/o/ix/a'))!.r!;
    expect(empty.status).toBe(200);
    expect((await empty.arrayBuffer()).byteLength).toBe(0);
    expect(await status('GET', '/o/ix/missing?offset=0&length=3')).toBe(404);
    expect(await status('GET', '/o/ix/missing?small=10')).toBe(404);
  });

  it('returns null for unknown routes and methods', async () => {
    expect((await call('GET', '/nope')).r).toBeNull();
    expect((await call('DELETE', '/o/ix/a')).r).toBeNull();
    expect((await call('GET', '/delete')).r).toBeNull();
    expect((await call('PUT', '/mpu/ix/a', 'x')).r).toBeNull(); // part upload without an upload id
  });

  it('answers a listing without limit in full, as a bare array (clients before paging)', async () => {
    const { bucket, objects } = fakeBucket();
    for (let i = 0; i < 5; i++) objects.set(`ix/k${i}`, { bytes: bytes(i), etag: 'e', uploaded: new Date(i) });
    const get = async (q: string) => (await handleStoreRequest(new Request(`${BASE}/list?${q}`), '/list', bucket))!;
    const all = await get('prefix=ix/');
    expect(await all.json()).toEqual(
      Array.from({ length: 5 }, (_, i) => ({ key: `ix/k${i}`, size: i, uploaded: i })), // spans 3 bucket pages
    );
    expect(await (await get('prefix=none/')).json()).toEqual([]);

    const page = await (await get('prefix=ix/&limit=2')).json();
    expect(page).toEqual({ objects: [expect.objectContaining({ key: 'ix/k0' }), expect.anything()], cursor: '2' });
    const last = await (await get('prefix=ix/&limit=2&cursor=4')).json();
    expect(last).toEqual({ objects: [{ key: 'ix/k4', size: 4, uploaded: 4 }] }); // no cursor: the end

    const seen: Array<number | undefined> = [];
    const list = bucket.list.bind(bucket);
    bucket.list = (o) => (seen.push(o?.limit), list(o));
    await get('prefix=ix/&limit=5000');
    expect(seen).toEqual([1000]); // capped
    for (const bad of ['0', '-1', 'x', '1.5']) expect((await get(`prefix=ix/&limit=${bad}`)).status).toBe(400);
  });

  it('a storage error in the middle of a full listing cuts the body', async () => {
    const { bucket, objects } = fakeBucket();
    for (let i = 0; i < 5; i++) objects.set(`ix/k${i}`, { bytes: bytes(1), etag: 'e', uploaded: new Date() });
    const list = bucket.list.bind(bucket);
    bucket.list = async (o) => {
      if (o?.cursor) throw new Error('r2 down');
      return list(o);
    };
    const r = (await handleStoreRequest(new Request(`${BASE}/list?prefix=ix/`), '/list', bucket))!;
    await expect(r.json()).rejects.toThrow();
    const paged = (await handleStoreRequest(new Request(`${BASE}/list?prefix=ix/&limit=2&cursor=2`), '/list', bucket))!;
    expect(paged.status).toBe(502);
  });

  it('HEAD reports an object size, 404 when missing', async () => {
    const { r } = await call('HEAD', '/o/ix/a');
    expect(r!.status).toBe(200);
    expect(r!.headers.get('x-object-size')).toBe('20');
    expect(r!.headers.get('etag')).toBe('e0');
    expect(await status('HEAD', '/o/ix/missing')).toBe(404);
  });

  it('maps storage failures to 502 with the error code', async () => {
    const { bucket } = fakeBucket();
    bucket.get = async () => {
      throw new Error('r2 down');
    };
    const r = (await handleStoreRequest(new Request(`${BASE}/o/ix/a?offset=0&length=1`), '/o/ix/a', bucket))!;
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: { code: 'backend_error', message: 'r2 down' } });
  });
});
