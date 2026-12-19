/**
 * Client of the HTTP store protocol served by `handleStoreRequest` in a Worker: offline builds read and write the
 * index's R2 objects through the Worker binding (multipart for large objects), no S3 credentials needed.
 *
 * @module
 */
import { SearchError } from '@edge-search/core';
import type { SegmentStore, StoredObjectInfo } from '../src/store.js';

export interface HttpStoreOptions {
  /** Base URL of the mounted handler, e.g. `https://search.example.com/v1/store`. */
  url: string;
  /** Sent as `Authorization: Bearer <token>`. */
  token?: string;
  /** Multipart part size (default 32 MiB; Worker request bodies are limited to 100 MB on most plans). */
  partSize?: number;
  /** Retries per request on network errors / 5xx, with exponential backoff from 0.5 s (default 5). */
  retries?: number;
}

function join(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * A {@link SegmentStore} that talks to a Worker mounting `handleStoreRequest`. 4xx responses fail at once (413 as
 * `too_large`, 404 on `getSmall` as null); network errors and 5xx are retried.
 */
export function httpStore(o: HttpStoreOptions): SegmentStore {
  const base = o.url.replace(/\/$/, '');
  const partSize = o.partSize ?? 32 << 20;
  const enc = (k: string) => k.split('/').map(encodeURIComponent).join('/');
  /**
   * One request, retried on network errors and 5xx. `retries: 0` for requests that are not safe to repeat. `landed`
   * is asked before each retry and after the last failure whether an earlier attempt took effect although its
   * response was lost; when it says yes, the call succeeds with an empty 200.
   */
  const call = async (
    path: string,
    init: RequestInit = {},
    okStatus: number[] = [],
    opts: { retries?: number; landed?: () => Promise<boolean> } = {},
  ): Promise<Response> => {
    let last: unknown;
    const retries = opts.retries ?? o.retries ?? 5;
    const landed = async () => (opts.landed ? opts.landed().catch(() => false) : false);
    for (let a = 0; a <= retries; a++) {
      if (a > 0) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** (a - 1)));
        if (await landed()) return new Response(null);
      }
      try {
        const r = await fetch(base + path, {
          ...init,
          headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(init.headers ?? {}) },
        });
        if (r.ok || okStatus.includes(r.status)) return r;
        if (r.status < 500)
          throw new SearchError(
            r.status === 413 ? 'too_large' : 'backend_error',
            `${init.method ?? 'GET'} ${path}: ${r.status} ${await r.text()}`,
          );
        last = new Error(`${r.status} ${await r.text()}`);
      } catch (e) {
        if (e instanceof SearchError) {
          if (a > 0 && (await landed())) return new Response(null); // e.g. a retried complete of a finished upload
          throw e;
        }
        last = e;
      }
    }
    if (await landed()) return new Response(null);
    throw new SearchError('backend_error', `${path}: ${String(last)}`);
  };
  const body = (d: Uint8Array | string) => (typeof d === 'string' ? d : (d as BodyInit));
  return {
    async read(key, offset, length) {
      const r = await call(`/o/${enc(key)}?offset=${offset}&length=${length}`);
      return new Uint8Array(await r.arrayBuffer());
    },
    async getSmall(key, max) {
      const r = await call(`/o/${enc(key)}?small=${max}`, {}, [404]);
      if (r.status === 404) return null;
      return { bytes: new Uint8Array(await r.arrayBuffer()), etag: r.headers.get('etag') ?? '' };
    },
    async put(key, data) {
      await call(`/o/${enc(key)}`, { method: 'PUT', body: body(data) });
    },
    async putIf(key, data, etag) {
      const r = await call(
        `/o/${enc(key)}?if=${etag === null ? 'none' : encodeURIComponent(etag)}`,
        { method: 'PUT', body: body(data) },
        [412],
      );
      return r.status !== 412;
    },
    async *list(prefix) {
      // Pages of up to 1000; an older handler ignores `limit` and answers the whole listing as a bare array.
      let cursor: string | undefined;
      do {
        const q = `/list?prefix=${encodeURIComponent(prefix)}&limit=1000`;
        const r = await call(cursor === undefined ? q : `${q}&cursor=${encodeURIComponent(cursor)}`);
        const page = (await r.json()) as StoredObjectInfo[] | { objects: StoredObjectInfo[]; cursor?: string };
        if (Array.isArray(page)) {
          yield* page;
          return;
        }
        yield* page.objects;
        cursor = page.cursor || undefined;
      } while (cursor !== undefined);
    },
    async delete(keys) {
      for (let i = 0; i < keys.length; i += 1000)
        await call('/delete', { method: 'POST', body: JSON.stringify(keys.slice(i, i + 1000)) });
    },
    async writer(key) {
      let buf: Uint8Array[] = [];
      let buffered = 0;
      let size = 0;
      let id: string | null = null;
      const parts: Array<{ partNumber: number; etag: string }> = [];
      /** Removes the first `n` buffered bytes (all when n is undefined). */
      const take = (n?: number): Uint8Array => {
        const all = join(buf);
        const cut = n === undefined ? all.length : Math.min(n, all.length);
        const rest = all.subarray(cut);
        buf = rest.length ? [rest.slice()] : [];
        buffered = rest.length;
        return all.subarray(0, cut);
      };
      let failed: unknown = null;
      const mpuPath = () => `/mpu/${enc(key)}?id=${encodeURIComponent(id!)}`;
      const abortUpload = async () => {
        if (id) await call(mpuPath(), { method: 'DELETE' }).catch(() => undefined);
        id = null;
      };
      /** Runs one writer step; on failure aborts the multipart upload (callers may not) and fails later calls. */
      const step = async <T>(f: () => Promise<T>): Promise<T> => {
        if (failed) throw failed;
        try {
          return await f();
        } catch (e) {
          failed = e;
          buf = [];
          await abortUpload();
          throw e;
        }
      };
      /** Whether the object now holds `size` bytes (a `done` whose response was lost). */
      const landed = async () => {
        const r = await fetch(base + `/o/${enc(key)}`, {
          method: 'HEAD',
          headers: o.token ? { authorization: `Bearer ${o.token}` } : {},
        });
        return r.ok && r.headers.get('x-object-size') === String(size);
      };
      // R2 needs every part but the last to have the same size: parts are cut at exactly partSize.
      const flush = async (n?: number) => {
        const data = take(n);
        // Retried like any request: a create whose response was lost leaves an upload we have no id for, but R2
        // aborts incomplete multipart uploads by itself (after 7 days by default), which beats failing the build.
        id ??= (
          (await (await call(`/mpu/${enc(key)}`, { method: 'POST' })).json()) as {
            uploadId: string;
          }
        ).uploadId;
        const part = parts.length + 1;
        const r = await call(`${mpuPath()}&part=${part}`, {
          method: 'PUT',
          body: data as BodyInit,
        });
        parts.push((await r.json()) as { partNumber: number; etag: string });
      };
      return {
        write: (c) =>
          step(async () => {
            buf.push(c.slice());
            buffered += c.length;
            size += c.length;
            while (buffered >= partSize) await flush(partSize);
          }),
        close: () =>
          step(async () => {
            if (!id) {
              await call(`/o/${enc(key)}`, { method: 'PUT', body: take() as BodyInit });
              return size;
            }
            if (buffered) await flush();
            // Retried, and a retry that fails because the first attempt already completed counts as done.
            await call(`${mpuPath()}&done`, { method: 'POST', body: JSON.stringify(parts) }, [], { landed });
            id = null;
            return size;
          }),
        async abort() {
          buf = [];
          await abortUpload();
        },
      };
    },
  };
}
