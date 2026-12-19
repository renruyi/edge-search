/**
 * Worker side of the HTTP store protocol: lets an offline builder (`es-segments … --target https://…`) read and write
 * segment objects through a Worker's R2 binding, without R2 S3 credentials. Mount it behind your own auth.
 *
 * ```
 * GET  {base}/o/<key>?offset=&length=   ranged read            GET {base}/o/<key>?small=<max>   whole small object
 * PUT  {base}/o/<key>[?if=<etag>|none]  put (412 on conflict)  HEAD {base}/o/<key>              size in x-object-size
 * GET  {base}/list?prefix=[&limit=&cursor=]  listing           POST {base}/delete  ["key", …]
 * POST {base}/mpu/<key>  → {uploadId}  PUT {base}/mpu/<key>?id=&part=n → {partNumber, etag}
 * POST {base}/mpu/<key>?id=&done  body: parts JSON             DELETE {base}/mpu/<key>?id=      abort
 * ```
 *
 * Listing: with `limit` (1…1000) the answer is one page, `{objects: [{key, size, uploaded}, …], cursor?}`; pass
 * `cursor` back for the next page, no `cursor` means the end. Without `limit` (clients before paging) the answer is
 * the whole listing as a bare JSON array, streamed page by page from R2 — never collected in memory; a storage error
 * mid-stream cuts the body, so the client sees malformed JSON rather than a 502. A client that gets a bare array back
 * to a `limit` request is talking to an older handler and takes it as the complete listing.
 *
 * `HEAD /o/<key>` (404 when missing) lets a client check that a multipart upload landed when the response to its
 * `done` request was lost; older handlers answer 404 to it.
 *
 * Errors: 400 malformed request or key not allowed, 404 missing object, 412 conditional put lost, 413 object larger
 * than `small`, 502 storage failure (the only status the client retries besides network errors; it never retries
 * `POST /mpu/<key>`, since a lost response would leave an upload it cannot abort).
 *
 * @module
 */
import { SearchError } from '@edge-search/core';
import { r2Store, type R2Like } from './store.js';

/** Largest page `GET /list?limit=` answers (R2's own list limit). */
export const LIST_PAGE_MAX = 1000;

/** The whole listing as a JSON array, encoded as R2 pages arrive (the pre-paging response shape). */
function streamListing(items: AsyncIterable<unknown>): Response {
  const it = items[Symbol.asyncIterator]();
  const te = new TextEncoder();
  let first = true;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      const n = await it.next();
      if (n.done) {
        c.enqueue(te.encode(first ? '[]' : ']'));
        c.close();
        return;
      }
      c.enqueue(te.encode((first ? '[' : ',') + JSON.stringify(n.value)));
      first = false;
    },
    async cancel() {
      await it.return?.();
    },
  });
  return new Response(body, { headers: { 'content-type': 'application/json' } });
}

/** The multipart surface the handler needs beyond {@link R2Like}. */
export interface R2Multipart extends R2Like {
  resumeMultipartUpload(
    key: string,
    uploadId: string,
  ): {
    uploadPart(
      n: number,
      value: ArrayBuffer | ArrayBufferView | ReadableStream,
    ): Promise<{ partNumber: number; etag: string }>;
    complete(parts: Array<{ partNumber: number; etag: string }>): Promise<unknown>;
    abort(): Promise<void>;
  };
}

/**
 * Handles one store request. `path` is the part of the URL after the mount point (`/o/<key>`, `/list`, …); `allow`
 * restricts keys (e.g. to an index prefix). Returns null for unknown routes.
 */
export async function handleStoreRequest(
  req: Request,
  path: string,
  bucket: R2Multipart,
  allow: (key: string) => boolean = () => true,
): Promise<Response | null> {
  const url = new URL(req.url);
  const store = r2Store(bucket);
  const keyOf = (p: string) => {
    let k: string;
    try {
      k = decodeURIComponent(p);
    } catch {
      throw new SearchError('invalid_request', 'malformed key encoding');
    }
    if (!allow(k) || k.includes('..')) throw new SearchError('invalid_request', `key ${k} not allowed`);
    return k;
  };
  /** A non-negative integer query parameter (`dflt` when absent). */
  const intParam = (name: string, dflt?: number): number => {
    const raw = url.searchParams.get(name);
    const v = raw === null || raw === '' ? dflt : Number(raw);
    if (v === undefined || !Number.isSafeInteger(v) || v < 0)
      throw new SearchError('invalid_request', `${name} must be a non-negative integer`);
    return v;
  };
  /** A JSON request body; malformed JSON is the client's error. */
  const jsonBody = async <T>(): Promise<T> => {
    try {
      return (await req.json()) as T;
    } catch {
      throw new SearchError('invalid_request', 'malformed JSON body');
    }
  };
  try {
    if (path.startsWith('/o/')) {
      const key = keyOf(path.slice(3));
      if (req.method === 'GET') {
        const small = url.searchParams.get('small');
        if (small !== null) {
          const o = await store.getSmall(key, intParam('small'));
          if (!o) return new Response('not found', { status: 404 });
          return new Response(o.bytes as BodyInit, { headers: { etag: o.etag } });
        }
        const offset = intParam('offset', 0);
        const length = intParam('length', 0);
        if (length === 0) return new Response(new Uint8Array(0) as BodyInit);
        // A missing object is a 404 (not retried by the client), not a store failure.
        const obj = await bucket.get(key, { range: { offset, length } });
        if (!obj) return new Response('not found', { status: 404 });
        return new Response(new Uint8Array(await obj.arrayBuffer()) as BodyInit);
      }
      if (req.method === 'HEAD') {
        const h = await bucket.head(key);
        if (!h) return new Response(null, { status: 404 });
        return new Response(null, { headers: { etag: h.etag, 'x-object-size': String(h.size) } });
      }
      if (req.method === 'PUT') {
        const body = new Uint8Array(await req.arrayBuffer());
        const cond = url.searchParams.get('if');
        if (cond !== null) {
          const ok = await store.putIf(key, body, cond === 'none' ? null : cond);
          return new Response(ok ? 'ok' : 'conflict', { status: ok ? 200 : 412 });
        }
        await store.put(key, body);
        return new Response('ok');
      }
    }
    if (path === '/list' && req.method === 'GET') {
      const prefix = url.searchParams.get('prefix') ?? '';
      if (!allow(prefix)) throw new SearchError('invalid_request', 'prefix not allowed');
      if (url.searchParams.has('limit')) {
        const limit = Math.min(intParam('limit'), LIST_PAGE_MAX);
        if (limit < 1) throw new SearchError('invalid_request', 'limit must be at least 1');
        const page = await bucket.list({ prefix, cursor: url.searchParams.get('cursor') || undefined, limit });
        return Response.json({
          objects: page.objects.map((x) => ({ key: x.key, size: x.size, uploaded: x.uploaded.getTime() })),
          ...(page.truncated && page.cursor ? { cursor: page.cursor } : {}),
        });
      }
      return streamListing(store.list(prefix));
    }
    if (path === '/delete' && req.method === 'POST') {
      const list = await jsonBody<unknown>();
      if (!Array.isArray(list) || !list.every((k) => typeof k === 'string'))
        throw new SearchError('invalid_request', 'body must be a JSON array of keys');
      const keys = list.map((k) => keyOf(encodeURIComponent(k)));
      await store.delete(keys);
      return Response.json({ deleted: keys.length });
    }
    if (path.startsWith('/mpu/')) {
      const key = keyOf(path.slice(5));
      const id = url.searchParams.get('id');
      if (req.method === 'POST' && !id) {
        const m = (await bucket.createMultipartUpload(key)) as unknown as { uploadId: string };
        return Response.json({ uploadId: m.uploadId });
      }
      if (!id) return null;
      const mpu = bucket.resumeMultipartUpload(key, id);
      if (req.method === 'PUT') {
        const n = intParam('part');
        if (n < 1 || n > 10_000) throw new SearchError('invalid_request', 'part must be 1…10000');
        return Response.json(await mpu.uploadPart(n, new Uint8Array(await req.arrayBuffer())));
      }
      if (req.method === 'POST' && url.searchParams.has('done')) {
        const parts = await jsonBody<unknown>();
        if (!Array.isArray(parts)) throw new SearchError('invalid_request', 'body must be a JSON array of parts');
        await mpu.complete(parts as Array<{ partNumber: number; etag: string }>);
        return Response.json({ ok: true });
      }
      if (req.method === 'DELETE') {
        await mpu.abort();
        return Response.json({ ok: true });
      }
    }
    return null;
  } catch (e) {
    const code = e instanceof SearchError ? e.code : 'backend_error';
    return Response.json(
      { error: { code, message: String((e as Error).message) } },
      {
        status: code === 'invalid_request' ? 400 : code === 'too_large' ? 413 : 502,
      },
    );
  }
}
