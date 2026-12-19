/**
 * Object storage behind a segments index: ranged reads, small whole-object reads (pointers, manifests), conditional
 * writes for the manifest pointer, and streaming writers for large segment objects.
 *
 * {@link r2Store} adapts an R2 bucket binding; {@link memoryStore} is an in-memory store for tests and small builds;
 * `@edge-search/segments/node` adds a directory store and an HTTP upload store for offline builds.
 *
 * @module
 */
import { SearchError } from '@edge-search/core';
import { concatBytes, utf8 } from './bytes.js';

export interface StoredObjectInfo {
  key: string;
  size: number;
  /** Upload time, ms since epoch. */
  uploaded: number;
}

/** Streams one object; `close()` returns its size in bytes. */
export interface ObjectWriter {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<number>;
  abort(): Promise<void>;
}

export interface SegmentStore {
  /** Bytes `[offset, offset + length)` of an object (a ranged GET). Throws when the object is missing. */
  read(key: string, offset: number, length: number): Promise<Uint8Array>;
  /**
   * A whole small object (manifest pointer, manifest) with its etag, or null when missing. Throws `too_large` when the
   * object is bigger than `maxBytes` — large objects are only ever read in ranges.
   */
  getSmall(key: string, maxBytes: number): Promise<{ bytes: Uint8Array; etag: string } | null>;
  put(key: string, data: Uint8Array | string): Promise<void>;
  /** Writes only if the object's current etag is `etag` (null: only if it does not exist). False on a conflict. */
  putIf(key: string, data: Uint8Array | string, etag: string | null): Promise<boolean>;
  list(prefix: string): AsyncIterable<StoredObjectInfo>;
  delete(keys: readonly string[]): Promise<void>;
  /** A streaming writer for a large object (multipart upload where the store needs it). */
  writer(key: string): Promise<ObjectWriter>;
}

/** Operation counters (R2 bills Class A for writes / lists, Class B for reads). */
export interface StoreStats {
  /** Ranged + whole-object reads (Class B). */
  reads: number;
  bytesRead: number;
  /** Puts, list calls, multipart parts (Class A). */
  writes: number;
  bytesWritten: number;
  /** Largest single read in bytes. */
  maxRead: number;
}

export const newStats = (): StoreStats => ({ reads: 0, bytesRead: 0, writes: 0, bytesWritten: 0, maxRead: 0 });

/** Wraps a store and counts its operations (bench / tests). */
export function countingStore(
  inner: SegmentStore,
  stats: StoreStats = newStats(),
): SegmentStore & { stats: StoreStats } {
  const r = (n: number) => {
    stats.reads++;
    stats.bytesRead += n;
    if (n > stats.maxRead) stats.maxRead = n;
  };
  return {
    stats,
    async read(key, offset, length) {
      const b = await inner.read(key, offset, length);
      r(b.length);
      return b;
    },
    async getSmall(key, max) {
      const o = await inner.getSmall(key, max);
      r(o?.bytes.length ?? 0);
      return o;
    },
    async put(key, data) {
      stats.writes++;
      stats.bytesWritten += typeof data === 'string' ? utf8(data).length : data.length;
      return inner.put(key, data);
    },
    async putIf(key, data, etag) {
      stats.writes++;
      return inner.putIf(key, data, etag);
    },
    list(prefix) {
      stats.writes++;
      return inner.list(prefix);
    },
    delete: (keys) => inner.delete(keys),
    async writer(key) {
      const w = await inner.writer(key);
      stats.writes++;
      return {
        write: (c) => {
          stats.bytesWritten += c.length;
          return w.write(c);
        },
        close: () => w.close(),
        abort: () => w.abort(),
      };
    },
  };
}

// ---- in-memory store ------------------------------------------------------------------------------------------

export interface MemoryStoreOptions {
  /** Throw when a single read asks for more than this many bytes (tests prove reads stay ranged). */
  maxRead?: number;
}

/** An in-memory {@link SegmentStore} (tests, small in-process indexes). */
export function memoryStore(o: MemoryStoreOptions = {}): SegmentStore & {
  objects: Map<string, { bytes: Uint8Array; etag: string; uploaded: number }>;
} {
  const objects = new Map<string, { bytes: Uint8Array; etag: string; uploaded: number }>();
  let seq = 0;
  const set = (key: string, data: Uint8Array | string) =>
    objects.set(key, {
      bytes: typeof data === 'string' ? utf8(data) : data.slice(),
      etag: `e${++seq}`,
      uploaded: Date.now(),
    });
  return {
    objects,
    async read(key, offset, length) {
      const obj = objects.get(key);
      if (!obj) throw new SearchError('backend_error', `missing object ${key}`);
      if (o.maxRead !== undefined && length > o.maxRead)
        throw new Error(`read of ${length} bytes from ${key} exceeds maxRead ${o.maxRead}`);
      return obj.bytes.slice(offset, offset + length);
    },
    async getSmall(key, max) {
      const obj = objects.get(key);
      if (!obj) return null;
      if (obj.bytes.length > max) throw new SearchError('too_large', `${key} is larger than ${max} bytes`);
      return { bytes: obj.bytes.slice(), etag: obj.etag };
    },
    async put(key, data) {
      set(key, data);
    },
    async putIf(key, data, etag) {
      const cur = objects.get(key);
      if ((cur?.etag ?? null) !== etag) return false;
      set(key, data);
      return true;
    },
    async *list(prefix) {
      for (const [key, v] of [...objects].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
        if (key.startsWith(prefix)) yield { key, size: v.bytes.length, uploaded: v.uploaded };
    },
    async delete(keys) {
      for (const k of keys) objects.delete(k);
    },
    async writer(key) {
      const parts: Uint8Array[] = [];
      return {
        async write(c) {
          parts.push(c.slice());
        },
        async close() {
          const b = concatBytes(parts);
          set(key, b);
          return b.length;
        },
        async abort() {
          parts.length = 0;
        },
      };
    },
  };
}

// ---- R2 ------------------------------------------------------------------------------------------------------

/** The slice of the R2 bucket binding this package uses. */
export interface R2Like {
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; etag: string; size: number } | null>;
  head(key: string): Promise<{ etag: string; size: number } | null>;
  put(key: string, value: ArrayBuffer | ArrayBufferView | string, options?: { onlyIf?: unknown }): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: Array<{ key: string; size: number; uploaded: Date }>;
    truncated: boolean;
    cursor?: string;
  }>;
  createMultipartUpload(key: string): Promise<{
    uploadPart(n: number, value: ArrayBuffer | ArrayBufferView): Promise<{ partNumber: number; etag: string }>;
    complete(parts: Array<{ partNumber: number; etag: string }>): Promise<unknown>;
    abort(): Promise<void>;
  }>;
}

export interface R2StoreOptions {
  /** Multipart part size for streaming writers (R2 needs ≥ 5 MiB parts except the last). Default 8 MiB. */
  partSize?: number;
}

/** A {@link SegmentStore} over an R2 bucket binding. */
export function r2Store(bucket: R2Like, o: R2StoreOptions = {}): SegmentStore {
  const partSize = Math.max(5 << 20, o.partSize ?? 8 << 20);
  return {
    async read(key, offset, length) {
      if (length <= 0) return new Uint8Array(0);
      const obj = await bucket.get(key, { range: { offset, length } });
      if (!obj) throw new SearchError('backend_error', `missing object ${key}`);
      return new Uint8Array(await obj.arrayBuffer());
    },
    async getSmall(key, max) {
      const head = await bucket.head(key);
      if (!head) return null;
      if (head.size > max) throw new SearchError('too_large', `${key} is larger than ${max} bytes`);
      const obj = await bucket.get(key);
      if (!obj) return null;
      return { bytes: new Uint8Array(await obj.arrayBuffer()), etag: obj.etag };
    },
    async put(key, data) {
      await bucket.put(key, data);
    },
    async putIf(key, data, etag) {
      const onlyIf = etag === null ? new Headers({ 'if-none-match': '*' }) : { etagMatches: etag };
      const r = await bucket.put(key, data, { onlyIf });
      return r !== null;
    },
    async *list(prefix) {
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix, cursor, limit: 1000 });
        for (const x of page.objects) yield { key: x.key, size: x.size, uploaded: x.uploaded.getTime() };
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    },
    async delete(keys) {
      for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000) as string[]);
    },
    async writer(key) {
      let buf: Uint8Array[] = [];
      let buffered = 0;
      let size = 0;
      let mpu: Awaited<ReturnType<R2Like['createMultipartUpload']>> | null = null;
      const parts: Array<{ partNumber: number; etag: string }> = [];
      /** Removes the first `n` buffered bytes (all when n is undefined). */
      const take = (n?: number): Uint8Array => {
        const all = concatBytes(buf);
        const cut = n === undefined ? all.length : Math.min(n, all.length);
        const rest = all.subarray(cut);
        buf = rest.length ? [rest.slice()] : [];
        buffered = rest.length;
        return all.subarray(0, cut);
      };
      // R2 needs every part but the last to have the same size: parts are cut at exactly partSize.
      const flush = async (n?: number) => {
        const body = take(n);
        mpu ??= await bucket.createMultipartUpload(key);
        parts.push(await mpu.uploadPart(parts.length + 1, body));
      };
      return {
        async write(c) {
          buf.push(c.slice());
          buffered += c.length;
          size += c.length;
          while (buffered >= partSize) await flush(partSize);
        },
        async close() {
          if (!mpu) {
            await bucket.put(key, take());
            return size;
          }
          if (buffered) await flush();
          await mpu.complete(parts);
          return size;
        },
        async abort() {
          buf = [];
          if (mpu) await mpu.abort();
        },
      };
    },
  };
}
