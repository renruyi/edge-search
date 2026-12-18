/**
 * Client of the HTTP store protocol served by `handleStoreRequest` in a Worker: offline builds read and write the
 * index's R2 objects through the Worker binding (multipart for large objects), no S3 credentials needed.
 *
 * @module
 */
import { SearchError } from '@edge-search/core';
import type { SegmentStore } from '../src/store.js';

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
  const call = async (path: string, init: RequestInit = {}, okStatus: number[] = []): Promise<Response> => {
    let last: unknown;
    const retries = o.retries ?? 5;
    for (let a = 0; a <= retries; a++) {
      if (a > 0) await new Promise((r) => setTimeout(r, 500 * 2 ** (a - 1)));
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
        if (e instanceof SearchError) throw e;
        last = e;
      }
    }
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
      const r = await call(`/list?prefix=${encodeURIComponent(prefix)}`);
      yield* (await r.json()) as Array<{ key: string; size: number; uploaded: number }>;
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
      // R2 needs every part but the last to have the same size: parts are cut at exactly partSize.
      const flush = async (n?: number) => {
        const data = take(n);
        id ??= ((await (await call(`/mpu/${enc(key)}`, { method: 'POST' })).json()) as { uploadId: string }).uploadId;
        const part = parts.length + 1;
        const r = await call(`/mpu/${enc(key)}?id=${encodeURIComponent(id)}&part=${part}`, {
          method: 'PUT',
          body: data as BodyInit,
        });
        parts.push((await r.json()) as { partNumber: number; etag: string });
      };
      return {
        async write(c) {
          buf.push(c.slice());
          buffered += c.length;
          size += c.length;
          while (buffered >= partSize) await flush(partSize);
        },
        async close() {
          if (!id) {
            await call(`/o/${enc(key)}`, { method: 'PUT', body: take() as BodyInit });
            return size;
          }
          if (buffered) await flush();
          await call(`/mpu/${enc(key)}?id=${encodeURIComponent(id)}&done`, {
            method: 'POST',
            body: JSON.stringify(parts),
          });
          return size;
        },
        async abort() {
          buf = [];
          if (id)
            await call(`/mpu/${enc(key)}?id=${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
        },
      };
    },
  };
}
