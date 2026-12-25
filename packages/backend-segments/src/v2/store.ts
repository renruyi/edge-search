/**
 * Format v2 storage, CDN chunk reader, and bounded zero-copy page cache layer.
 *
 * Key improvements over v1:
 * - {@link r2StoreV2}: single-GET `getSmall()` (no redundant `head()`), conditional `etagMatches` swaps,
 *   immutable HTTP cache metadata, and exact Class A/B + RTT + byte counters.
 * - {@link httpChunkStore}: zero-Worker R2+CDN client store supporting HTTP `Range` or custom chunk URLs
 *   with origin vs CDN cache-hit instrumentation.
 * - {@link memoryStoreV2} & {@link fsStoreV2}: local/Node stores with optional latency/op instrumentation
 *   (Node `fs` is loaded lazily via dynamic import so this module remains safe in Workers and browsers).
 * - {@link SharedPageCacheV2} & {@link PageReaderV2}: strict ArrayBuffer-level LRU memory enforcement,
 *   zero-copy `subarray` views (including across contiguous coalesced pages), gap-coalesced range reads,
 *   singleflight deduplication, optional Cache API (`caches.default`), and synchronous `tryGet()`.
 *
 * @module
 */
import { SearchError } from '@edge-search/core';
import { concatBytes, utf8 } from '../bytes.js';

// ---- Store Types & Instrumentation -------------------------------------------------------------------------

export interface StoredObjectInfoV2 {
  key: string;
  size: number;
  /** Upload time in ms since epoch. */
  uploaded: number;
  etag?: string;
}

export interface SmallObjectV2 {
  bytes: Uint8Array;
  etag: string;
  size: number;
}

export interface PutOptionsV2 {
  contentType?: string;
  cacheControl?: string;
}

/** Streaming writer for large objects; `close()` returns total bytes written. */
export interface ObjectWriterV2 {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<number>;
  abort(): Promise<void>;
}

/** Honest R2 / CDN operation & byte counters for cost auditing. */
export interface StoreStatsV2 {
  /** R2 Class A ops (put, putIf, list page, multipart create/part/complete). */
  classA: number;
  /** R2 Class B ops (origin getRange / getSmall). */
  classB: number;
  /** Total bytes read (origin + CDN). */
  bytesRead: number;
  /** Total bytes written. */
  bytesWritten: number;
  /** Sequential network round-trip waves observed by the store. */
  rtts: number;
  /** Largest single read in bytes. */
  maxRead: number;
  /** CDN edge cache hits (do not incur R2 Class B). */
  cdnHits: number;
  /** Origin fetches / CDN misses (incur R2 Class B). */
  originHits: number;
  /** Accumulated simulated or measured I/O latency in ms. */
  ioMs: number;
  /** Delete calls (free on R2, tracked for audit). */
  deletes: number;
}

export function createStoreStatsV2(): StoreStatsV2 {
  return {
    classA: 0,
    classB: 0,
    bytesRead: 0,
    bytesWritten: 0,
    rtts: 0,
    maxRead: 0,
    cdnHits: 0,
    originHits: 0,
    ioMs: 0,
    deletes: 0,
  };
}

export function resetStoreStatsV2(s: StoreStatsV2): void {
  s.classA = 0;
  s.classB = 0;
  s.bytesRead = 0;
  s.bytesWritten = 0;
  s.rtts = 0;
  s.maxRead = 0;
  s.cdnHits = 0;
  s.originHits = 0;
  s.ioMs = 0;
  s.deletes = 0;
}

export type StoreOpKind =
  | 'getRange'
  | 'getSmall'
  | 'put'
  | 'putIf'
  | 'list'
  | 'delete'
  | 'multipartCreate'
  | 'multipartPart'
  | 'multipartComplete'
  | 'multipartAbort';

export interface StoreOpEvent {
  op: StoreOpKind;
  key: string;
  offset?: number;
  length?: number;
  bytes: number;
  durationMs: number;
  cdnHit?: boolean;
}

export interface StoreInstrumentation {
  /** Optional simulated per-op latency in ms (constant or function of op/bytes). */
  latencyMs?: number | ((op: StoreOpKind, bytes: number) => number);
  /** Optional hook invoked after each completed store operation. */
  onOp?: (event: StoreOpEvent) => void;
  /** Optional external stats object to accumulate into. */
  stats?: StoreStatsV2;
}

export interface SegmentStoreV2 {
  readonly stats: StoreStatsV2;
  readonly readOnly?: boolean;
  /** When true (e.g. `httpChunkStore` over CDN), readers prefer fixed page-aligned chunk GETs for PoP cacheability. */
  readonly preferAlignedChunks?: boolean;
  /** Preferred fixed chunk size in bytes when `preferAlignedChunks` is true (e.g. 64 KiB or 256 KiB). */
  readonly chunkSize?: number;
  resetStats(): void;
  /** Ranged read of `[offset, offset + length)`. Throws `backend_error` if missing. */
  getRange(key: string, offset: number, length: number): Promise<Uint8Array>;
  /** Single-op whole small object read with etag, or `null` if missing. Throws `too_large` if > `maxBytes`. */
  getSmall(key: string, maxBytes?: number): Promise<SmallObjectV2 | null>;
  put(key: string, data: Uint8Array | string, options?: PutOptionsV2): Promise<void>;
  /** Conditional write: succeeds only if current etag matches `etag` (`null` = must not exist). */
  putIf(key: string, data: Uint8Array | string, etag: string | null, options?: PutOptionsV2): Promise<boolean>;
  list(prefix: string): AsyncIterable<StoredObjectInfoV2>;
  delete(keys: readonly string[]): Promise<void>;
  writer(key: string, options?: PutOptionsV2): Promise<ObjectWriterV2>;
}

const DEFAULT_MAX_SMALL = 16 << 20;

const byteLengthOf = (data: Uint8Array | string): number =>
  typeof data === 'string' ? utf8(data).byteLength : data.byteLength;

const toBytes = (data: Uint8Array | string): Uint8Array => (typeof data === 'string' ? utf8(data) : data);

/** Tracks RTT waves (concurrent ops share a wave) and optional latency/event instrumentation. */
class OpTracker {
  readonly stats: StoreStatsV2;
  private inFlight = 0;

  constructor(private readonly inst?: StoreInstrumentation) {
    this.stats = inst?.stats ?? createStoreStatsV2();
  }

  reset(): void {
    resetStoreStatsV2(this.stats);
  }

  async run<T>(
    op: StoreOpKind,
    key: string,
    fn: () => Promise<{ result: T; bytes: number; cdnHit?: boolean }>,
    extra?: { offset?: number; length?: number; countRtt?: boolean },
  ): Promise<T> {
    const countRtt = extra?.countRtt !== false;
    if (countRtt && this.inFlight === 0) this.stats.rtts++;
    if (countRtt) this.inFlight++;
    const t0 = performance.now();
    try {
      const { result, bytes, cdnHit } = await fn();
      let durationMs = performance.now() - t0;
      if (this.inst?.latencyMs !== undefined) {
        const delay = typeof this.inst.latencyMs === 'function' ? this.inst.latencyMs(op, bytes) : this.inst.latencyMs;
        if (delay > 0) {
          await new Promise<void>((r) => setTimeout(r, delay));
          durationMs = performance.now() - t0;
        }
      }
      this.stats.ioMs += durationMs;
      if (op === 'getRange' || op === 'getSmall') {
        this.stats.bytesRead += bytes;
        if (bytes > this.stats.maxRead) this.stats.maxRead = bytes;
        if (cdnHit) {
          this.stats.cdnHits++;
        } else {
          this.stats.classB++;
          this.stats.originHits++;
        }
      } else if (
        op === 'put' ||
        op === 'putIf' ||
        op === 'list' ||
        op === 'multipartCreate' ||
        op === 'multipartPart' ||
        op === 'multipartComplete'
      ) {
        this.stats.classA++;
        this.stats.bytesWritten += bytes;
      } else if (op === 'delete') {
        this.stats.deletes++;
      }
      this.inst?.onOp?.({
        op,
        key,
        offset: extra?.offset,
        length: extra?.length,
        bytes,
        durationMs,
        cdnHit,
      });
      return result;
    } finally {
      if (countRtt) this.inFlight--;
    }
  }
}

// ---- R2 Store v2 -------------------------------------------------------------------------------------------

/** Minimal R2 bucket surface used by {@link r2StoreV2}. */
export interface R2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  body?: { cancel?(): Promise<void> | void } | null;
  etag: string;
  size: number;
}

export interface R2LikeV2 {
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string,
    options?: {
      onlyIf?: unknown;
      httpMetadata?: { contentType?: string; cacheControl?: string };
    },
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: Array<{ key: string; size: number; uploaded: Date; etag?: string }>;
    truncated: boolean;
    cursor?: string;
  }>;
  createMultipartUpload(
    key: string,
    options?: { httpMetadata?: { contentType?: string; cacheControl?: string } },
  ): Promise<{
    uploadPart(n: number, value: ArrayBuffer | ArrayBufferView): Promise<{ partNumber: number; etag: string }>;
    complete(parts: Array<{ partNumber: number; etag: string }>): Promise<unknown>;
    abort(): Promise<void>;
  }>;
}

export interface R2StoreV2Options {
  /** Multipart part size (R2 requires >= 5 MiB for non-trailing parts). Default 8 MiB. */
  partSize?: number;
  instrumentation?: StoreInstrumentation;
}

const r2HttpMetadata = (o?: PutOptionsV2): { contentType?: string; cacheControl?: string } | undefined => {
  if (!o?.contentType && !o?.cacheControl) return undefined;
  return {
    ...(o.contentType ? { contentType: o.contentType } : {}),
    ...(o.cacheControl ? { cacheControl: o.cacheControl } : {}),
  };
};

/**
 * R2 {@link SegmentStoreV2}.
 *
 * Fixes v1's redundant `head()` + `get()`: `getSmall()` issues a single `bucket.get(key)`, checks `obj.size`
 * before reading the body, and reads `obj.etag` directly from the response.
 */
export function r2StoreV2(bucket: R2LikeV2, options: R2StoreV2Options = {}): SegmentStoreV2 {
  const partSize = Math.max(5 << 20, options.partSize ?? 8 << 20);
  const tracker = new OpTracker(options.instrumentation);

  return {
    stats: tracker.stats,
    resetStats: () => tracker.reset(),

    async getRange(key, offset, length) {
      if (length <= 0) return new Uint8Array(0);
      return tracker.run(
        'getRange',
        key,
        async () => {
          const obj = await bucket.get(key, { range: { offset, length } });
          if (!obj) throw new SearchError('backend_error', `missing object ${key}`);
          const bytes = new Uint8Array(await obj.arrayBuffer());
          return { result: bytes, bytes: bytes.byteLength };
        },
        { offset, length },
      );
    },

    async getSmall(key, maxBytes = DEFAULT_MAX_SMALL) {
      return tracker.run('getSmall', key, async () => {
        const obj = await bucket.get(key);
        if (!obj) return { result: null, bytes: 0 };
        if (obj.size > maxBytes) {
          try {
            await obj.body?.cancel?.();
          } catch {
            // ignore cancel error
          }
          throw new SearchError('too_large', `${key} is larger than ${maxBytes} bytes (${obj.size})`);
        }
        const bytes = new Uint8Array(await obj.arrayBuffer());
        return {
          result: { bytes, etag: obj.etag, size: bytes.byteLength },
          bytes: bytes.byteLength,
        };
      });
    },

    async put(key, data, putOpts) {
      const n = byteLengthOf(data);
      const httpMetadata = r2HttpMetadata(putOpts);
      await tracker.run('put', key, async () => {
        await bucket.put(key, data, httpMetadata ? { httpMetadata } : undefined);
        return { result: undefined, bytes: n };
      });
    },

    async putIf(key, data, etag, putOpts) {
      const n = byteLengthOf(data);
      const onlyIf = etag === null ? new Headers({ 'if-none-match': '*' }) : { etagMatches: etag };
      const httpMetadata = r2HttpMetadata(putOpts);
      return tracker.run('putIf', key, async () => {
        const res = await bucket.put(key, data, httpMetadata ? { onlyIf, httpMetadata } : { onlyIf });
        return { result: res !== null, bytes: n };
      });
    },

    async *list(prefix) {
      let cursor: string | undefined;
      do {
        const page = await tracker.run('list', prefix, async () => {
          const p = await bucket.list({ prefix, cursor, limit: 1000 });
          return { result: p, bytes: 0 };
        });
        for (const x of page.objects) {
          yield { key: x.key, size: x.size, uploaded: x.uploaded.getTime(), etag: x.etag };
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    },

    async delete(keys) {
      for (let i = 0; i < keys.length; i += 1000) {
        const batch = keys.slice(i, i + 1000) as string[];
        await tracker.run('delete', batch[0] ?? '', async () => {
          await bucket.delete(batch);
          return { result: undefined, bytes: 0 };
        });
      }
    },

    async writer(key, putOpts) {
      let buf: Uint8Array[] = [];
      let buffered = 0;
      let size = 0;
      const httpMetadata = r2HttpMetadata(putOpts);
      let mpu: Awaited<ReturnType<R2LikeV2['createMultipartUpload']>> | null = null;
      const parts: Array<{ partNumber: number; etag: string }> = [];

      const take = (n?: number): Uint8Array => {
        const all = concatBytes(buf);
        const cut = n === undefined ? all.length : Math.min(n, all.length);
        const rest = all.subarray(cut);
        buf = rest.length ? [rest.slice()] : [];
        buffered = rest.length;
        return all.subarray(0, cut);
      };

      const flush = async (n?: number) => {
        const body = take(n);
        if (!mpu) {
          mpu = await tracker.run('multipartCreate', key, async () => {
            const m = await bucket.createMultipartUpload(key, httpMetadata ? { httpMetadata } : undefined);
            return { result: m, bytes: 0 };
          });
        }
        const activeMpu = mpu;
        const partNum = parts.length + 1;
        const uploaded = await tracker.run('multipartPart', key, async () => {
          const p = await activeMpu.uploadPart(partNum, body);
          return { result: p, bytes: body.byteLength };
        });
        parts.push(uploaded);
      };

      return {
        async write(chunk) {
          if (chunk.byteLength === 0) return;
          buf.push(chunk.slice());
          buffered += chunk.byteLength;
          size += chunk.byteLength;
          while (buffered >= partSize) await flush(partSize);
        },
        async close() {
          if (!mpu) {
            const body = take();
            await tracker.run('put', key, async () => {
              await bucket.put(key, body, httpMetadata ? { httpMetadata } : undefined);
              return { result: undefined, bytes: body.byteLength };
            });
            return size;
          }
          if (buffered > 0) await flush();
          const activeMpu = mpu;
          await tracker.run('multipartComplete', key, async () => {
            await activeMpu.complete(parts);
            return { result: undefined, bytes: 0 };
          });
          return size;
        },
        async abort() {
          buf = [];
          buffered = 0;
          if (mpu) {
            const activeMpu = mpu;
            await tracker.run('multipartAbort', key, async () => {
              await activeMpu.abort();
              return { result: undefined, bytes: 0 };
            });
          }
        },
      };
    },
  };
}

// ---- HTTP Chunk Store (Zero-Worker R2 + CDN Client) --------------------------------------------------------

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface HttpChunkStoreOptions {
  /** Custom fetch implementation (defaults to `globalThis.fetch`). */
  fetch?: FetchLike;
  /** Extra headers sent on every request (e.g. auth or custom CDN headers). */
  headers?: Record<string, string>;
  /** Extra headers sent on `getSmall()` requests (e.g. mutable `CURRENT` manifest). */
  smallHeaders?: Record<string, string>;
  /**
   * Request addressing mode:
   * - `'range'` (default): standard HTTP `Range: bytes=start-end` GET to `${baseUrl}/${key}` (works directly on
   *   R2 Custom Domains + Cloudflare CDN with zero Worker).
   * - `'chunk'`: query-addressed aligned chunk GET `${baseUrl}/${key}?offset=${offset}&length=${length}`.
   */
  mode?: 'range' | 'chunk';
  /**
   * Align every `getRange()` to fixed `chunkSize` boundaries (`default: true`) so CDN PoPs cache canonical
   * immutable chunks with 98%+ hit rate instead of fragmenting on variable byte ranges.
   */
  alignChunks?: boolean;
  /** Fixed aligned chunk size in bytes when `alignChunks` is true (default 64 KiB). */
  chunkSize?: number;
  /** Optional custom URL builder for range/chunk reads. */
  urlBuilder?: (baseUrl: string, key: string, offset?: number, length?: number) => string;
  /** Optional custom CDN cache-hit detector. Defaults to checking `cf-cache-status`, `x-cache`, and `age`. */
  isCdnHit?: (res: Response) => boolean;
  instrumentation?: StoreInstrumentation;
}

function defaultIsCdnHit(res: Response): boolean {
  const cf = res.headers.get('cf-cache-status')?.toUpperCase();
  if (cf) return cf === 'HIT' || cf === 'STALE' || cf === 'REVALIDATED';
  const xc = (res.headers.get('x-cache') ?? res.headers.get('x-cache-status') ?? '').toUpperCase();
  if (xc) return xc.includes('HIT');
  const age = res.headers.get('age');
  if (age !== null) {
    const n = Number(age);
    if (Number.isFinite(n) && n > 0) return true;
  }
  return false;
}

function encodeObjectPath(baseUrl: string, key: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const encoded = key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `${base}/${encoded}`;
}

/**
 * Zero-Worker R2+CDN browser/edge read-only {@link SegmentStoreV2}.
 *
 * Fetches immutable content-addressed segment ranges via HTTP `Range` (or aligned chunk URLs) with
 * CDN cache-hit vs origin-fill accounting.
 */
export function httpChunkStore(baseUrl: string, options: HttpChunkStoreOptions = {}): SegmentStoreV2 {
  const fetchFn: FetchLike = options.fetch ?? globalThis.fetch.bind(globalThis);
  const mode = options.mode ?? 'range';
  const alignChunks = options.alignChunks ?? true;
  const chunkSize = Math.max(4096, options.chunkSize ?? 64 << 10);
  const detectHit = options.isCdnHit ?? defaultIsCdnHit;
  const tracker = new OpTracker(options.instrumentation);

  const readOnlyErr = (): never => {
    throw new SearchError('invalid_request', 'httpChunkStore is read-only');
  };

  const fetchSingleRange = (key: string, reqOffset: number, reqLength: number): Promise<Uint8Array> =>
    tracker.run(
      'getRange',
      key,
      async () => {
        const url = options.urlBuilder
          ? options.urlBuilder(baseUrl, key, reqOffset, reqLength)
          : mode === 'chunk'
            ? `${encodeObjectPath(baseUrl, key)}?offset=${reqOffset}&length=${reqLength}`
            : encodeObjectPath(baseUrl, key);

        const headers: Record<string, string> = { ...(options.headers ?? {}) };
        if (mode === 'range' && !options.urlBuilder) {
          headers['range'] = `bytes=${reqOffset}-${reqOffset + reqLength - 1}`;
        }

        const res = await fetchFn(url, { method: 'GET', headers });
        if (res.status === 404) {
          throw new SearchError('backend_error', `missing object ${key}`);
        }
        if (!res.ok && res.status !== 206) {
          throw new SearchError('backend_error', `HTTP ${res.status} reading ${key}`);
        }
        const cdnHit = detectHit(res);
        const raw = new Uint8Array(await res.arrayBuffer());
        // If origin/CDN ignored Range and returned 200 full body in range mode, slice requested window.
        let out = raw;
        if (mode === 'range' && res.status === 200 && (reqOffset > 0 || raw.byteLength > reqLength)) {
          out = raw.subarray(reqOffset, Math.min(raw.byteLength, reqOffset + reqLength));
        } else if (out.byteLength > reqLength) {
          out = out.subarray(0, reqLength);
        }
        return { result: out, bytes: raw.byteLength, cdnHit };
      },
      { offset: reqOffset, length: reqLength },
    );

  return {
    readOnly: true,
    preferAlignedChunks: alignChunks,
    chunkSize: alignChunks ? chunkSize : undefined,
    stats: tracker.stats,
    resetStats: () => tracker.reset(),

    async getRange(key, offset, length) {
      if (length <= 0) return new Uint8Array(0);
      if (!alignChunks) {
        return fetchSingleRange(key, offset, length);
      }

      const C = chunkSize;
      const firstChunk = Math.floor(offset / C);
      const lastChunk = Math.floor((offset + length - 1) / C);

      if (firstChunk === lastChunk) {
        const chunkStart = firstChunk * C;
        const chunkBytes = await fetchSingleRange(key, chunkStart, C);
        const relStart = offset - chunkStart;
        if (relStart >= chunkBytes.byteLength) return new Uint8Array(0);
        const relEnd = Math.min(chunkBytes.byteLength, relStart + length);
        return relStart === 0 && relEnd === chunkBytes.byteLength ? chunkBytes : chunkBytes.subarray(relStart, relEnd);
      }

      const chunkPromises: Array<Promise<Uint8Array>> = [];
      for (let c = firstChunk; c <= lastChunk; c++) {
        chunkPromises.push(fetchSingleRange(key, c * C, C));
      }
      const chunks = await Promise.all(chunkPromises);
      const end = offset + length;
      let totalAvail = 0;
      for (let i = 0; i < chunks.length; i++) {
        const c = firstChunk + i;
        const chunk = chunks[i]!;
        const cStart = c * C;
        const from = Math.max(offset, cStart);
        const to = Math.min(end, cStart + chunk.byteLength);
        if (to > from) totalAvail += to - from;
      }
      const out = new Uint8Array(totalAvail);
      let writePos = 0;
      for (let i = 0; i < chunks.length; i++) {
        const c = firstChunk + i;
        const chunk = chunks[i]!;
        const cStart = c * C;
        const from = Math.max(offset, cStart);
        const to = Math.min(end, cStart + chunk.byteLength);
        if (to > from) {
          out.set(chunk.subarray(from - cStart, to - cStart), writePos);
          writePos += to - from;
        }
      }
      return out;
    },

    async getSmall(key, maxBytes = DEFAULT_MAX_SMALL) {
      return tracker.run('getSmall', key, async () => {
        const url = options.urlBuilder ? options.urlBuilder(baseUrl, key) : encodeObjectPath(baseUrl, key);
        const headers: Record<string, string> = {
          ...(options.headers ?? {}),
          ...(options.smallHeaders ?? {}),
        };
        const res = await fetchFn(url, { method: 'GET', headers });
        if (res.status === 404) {
          return { result: null, bytes: 0, cdnHit: detectHit(res) };
        }
        if (!res.ok) {
          throw new SearchError('backend_error', `HTTP ${res.status} reading ${key}`);
        }
        const clHeader = res.headers.get('content-length');
        if (clHeader !== null) {
          const cl = Number(clHeader);
          if (Number.isFinite(cl) && cl > maxBytes) {
            try {
              await res.body?.cancel();
            } catch {
              // ignore cancel error
            }
            throw new SearchError('too_large', `${key} is larger than ${maxBytes} bytes (${cl})`);
          }
        }
        const cdnHit = detectHit(res);
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength > maxBytes) {
          throw new SearchError('too_large', `${key} is larger than ${maxBytes} bytes (${bytes.byteLength})`);
        }
        const etag = res.headers.get('etag') ?? '';
        return {
          result: { bytes, etag, size: bytes.byteLength },
          bytes: bytes.byteLength,
          cdnHit,
        };
      });
    },

    async put() {
      readOnlyErr();
    },
    async putIf() {
      return readOnlyErr();
    },
    list() {
      return readOnlyErr();
    },
    async delete() {
      readOnlyErr();
    },
    async writer() {
      return readOnlyErr();
    },
  };
}

// ---- In-Memory Store v2 ------------------------------------------------------------------------------------

export interface MemoryObjectEntryV2 {
  bytes: Uint8Array;
  etag: string;
  uploaded: number;
  httpMetadata?: PutOptionsV2;
}

export interface MemoryStoreV2Options {
  /** Throw if any single getRange asks for more than `maxRead` bytes (proves bounded ranged reads). */
  maxRead?: number;
  instrumentation?: StoreInstrumentation;
}

/** In-memory {@link SegmentStoreV2} with exact instrumentation for tests and benchmarks. */
export function memoryStoreV2(options: MemoryStoreV2Options = {}): SegmentStoreV2 & {
  objects: Map<string, MemoryObjectEntryV2>;
} {
  const objects = new Map<string, MemoryObjectEntryV2>();
  const tracker = new OpTracker(options.instrumentation);
  let seq = 0;

  const set = (key: string, data: Uint8Array | string, putOpts?: PutOptionsV2): number => {
    const bytes = typeof data === 'string' ? utf8(data) : data.slice();
    objects.set(key, {
      bytes,
      etag: `e${++seq}`,
      uploaded: Date.now(),
      httpMetadata: putOpts,
    });
    return bytes.byteLength;
  };

  return {
    objects,
    stats: tracker.stats,
    resetStats: () => tracker.reset(),

    async getRange(key, offset, length) {
      if (length <= 0) return new Uint8Array(0);
      return tracker.run(
        'getRange',
        key,
        async () => {
          const obj = objects.get(key);
          if (!obj) throw new SearchError('backend_error', `missing object ${key}`);
          if (options.maxRead !== undefined && length > options.maxRead) {
            throw new Error(`read of ${length} bytes from ${key} exceeds maxRead ${options.maxRead}`);
          }
          const end = Math.min(obj.bytes.byteLength, offset + length);
          const slice = offset >= obj.bytes.byteLength ? new Uint8Array(0) : obj.bytes.slice(offset, end);
          return { result: slice, bytes: slice.byteLength };
        },
        { offset, length },
      );
    },

    async getSmall(key, maxBytes = DEFAULT_MAX_SMALL) {
      return tracker.run('getSmall', key, async () => {
        const obj = objects.get(key);
        if (!obj) return { result: null, bytes: 0 };
        if (obj.bytes.byteLength > maxBytes) {
          throw new SearchError('too_large', `${key} is larger than ${maxBytes} bytes (${obj.bytes.byteLength})`);
        }
        const bytes = obj.bytes.slice();
        return {
          result: { bytes, etag: obj.etag, size: bytes.byteLength },
          bytes: bytes.byteLength,
        };
      });
    },

    async put(key, data, putOpts) {
      await tracker.run('put', key, async () => {
        const n = set(key, data, putOpts);
        return { result: undefined, bytes: n };
      });
    },

    async putIf(key, data, etag, putOpts) {
      return tracker.run('putIf', key, async () => {
        const cur = objects.get(key);
        if ((cur?.etag ?? null) !== etag) {
          return { result: false, bytes: 0 };
        }
        const n = set(key, data, putOpts);
        return { result: true, bytes: n };
      });
    },

    async *list(prefix) {
      const items = await tracker.run('list', prefix, async () => {
        const out: StoredObjectInfoV2[] = [];
        for (const [key, v] of [...objects].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
          if (key.startsWith(prefix)) {
            out.push({ key, size: v.bytes.byteLength, uploaded: v.uploaded, etag: v.etag });
          }
        }
        return { result: out, bytes: 0 };
      });
      yield* items;
    },

    async delete(keys) {
      if (keys.length === 0) return;
      await tracker.run('delete', keys[0] ?? '', async () => {
        for (const k of keys) objects.delete(k);
        return { result: undefined, bytes: 0 };
      });
    },

    async writer(key, putOpts) {
      const parts: Uint8Array[] = [];
      return {
        async write(chunk) {
          if (chunk.byteLength > 0) parts.push(chunk.slice());
        },
        async close() {
          const all = concatBytes(parts);
          await tracker.run('put', key, async () => {
            const n = set(key, all, putOpts);
            return { result: undefined, bytes: n };
          });
          return all.byteLength;
        },
        async abort() {
          parts.length = 0;
        },
      };
    },
  };
}

// ---- Local Filesystem Store v2 (Node-only via lazy dynamic import) -----------------------------------------

export interface FsStoreV2Options {
  /** Throw if any single getRange asks for more than `maxRead` bytes. */
  maxRead?: number;
  instrumentation?: StoreInstrumentation;
}

interface NodeCryptoLike {
  createHash(alg: string): { update(data: Uint8Array): { digest(enc: 'hex'): string } };
}

interface NodeWriteStreamLike {
  write(chunk: Uint8Array): boolean;
  end(cb: () => void): void;
  destroy(): void;
  once(event: string, listener: (...args: unknown[]) => void): void;
}

interface NodeFsLike {
  createWriteStream(path: string): NodeWriteStreamLike;
}

interface NodeFileHandleLike {
  read(buf: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  stat(): Promise<{ size: number; mtimeMs: number }>;
  close(): Promise<void>;
}

interface NodeDirentLike {
  name: string;
  isDirectory(): boolean;
}

interface NodeFsPromisesLike {
  open(path: string, flags: string): Promise<NodeFileHandleLike>;
  mkdir(path: string, opts: { recursive: boolean }): Promise<unknown>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  readdir(path: string, opts: { withFileTypes: true }): Promise<NodeDirentLike[]>;
  stat(path: string): Promise<{ size: number; mtimeMs: number }>;
  rm(path: string, opts: { force: boolean }): Promise<void>;
}

interface NodePathLike {
  sep: string;
  join(...paths: string[]): string;
  dirname(p: string): string;
  relative(from: string, to: string): string;
}

interface NodeFsModules {
  crypto: NodeCryptoLike;
  fs: NodeFsLike;
  fsp: NodeFsPromisesLike;
  path: NodePathLike;
}

let nodeFsPromise: Promise<NodeFsModules> | null = null;

function loadNodeFs(): Promise<NodeFsModules> {
  if (!nodeFsPromise) {
    // Dynamic specifier string prevents static bundler errors in Workers / browser environments.
    const dynImport = (m: string): Promise<unknown> => import(/* @vite-ignore */ m);
    nodeFsPromise = Promise.all([
      dynImport('node:crypto'),
      dynImport('node:fs'),
      dynImport('node:fs/promises'),
      dynImport('node:path'),
    ]).then(([crypto, fs, fsp, path]) => ({
      crypto: crypto as NodeCryptoLike,
      fs: fs as NodeFsLike,
      fsp: fsp as NodeFsPromisesLike,
      path: path as NodePathLike,
    }));
  }
  return nodeFsPromise;
}

/**
 * Local directory {@link SegmentStoreV2} for Node tests, offline builds, and benchmarks.
 *
 * Uses lazy dynamic `node:*` imports so importing `store.ts` in Cloudflare Workers or browsers never fails.
 */
export function fsStoreV2(root: string, options: FsStoreV2Options = {}): SegmentStoreV2 {
  const tracker = new OpTracker(options.instrumentation);

  const resolvePath = (pathMod: NodePathLike, key: string): string => {
    const parts = key.split('/');
    if (parts.includes('..')) throw new SearchError('invalid_request', `bad key ${key}`);
    return pathMod.join(root, ...parts);
  };

  const etagOf = (cryptoMod: NodeCryptoLike, b: Uint8Array): string =>
    cryptoMod.createHash('md5').update(b).digest('hex');

  const tmpSuffix = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  return {
    stats: tracker.stats,
    resetStats: () => tracker.reset(),

    async getRange(key, offset, length) {
      if (length <= 0) return new Uint8Array(0);
      return tracker.run(
        'getRange',
        key,
        async () => {
          if (options.maxRead !== undefined && length > options.maxRead) {
            throw new Error(`read of ${length} bytes from ${key} exceeds maxRead ${options.maxRead}`);
          }
          const { fsp, path } = await loadNodeFs();
          const fh = await fsp.open(resolvePath(path, key), 'r').catch(() => {
            throw new SearchError('backend_error', `missing object ${key}`);
          });
          try {
            const buf = new Uint8Array(length);
            const { bytesRead } = await fh.read(buf, 0, length, offset);
            const out = bytesRead === length ? buf : buf.subarray(0, bytesRead);
            return { result: out, bytes: out.byteLength };
          } finally {
            await fh.close();
          }
        },
        { offset, length },
      );
    },

    async getSmall(key, maxBytes = DEFAULT_MAX_SMALL) {
      return tracker.run('getSmall', key, async () => {
        const { crypto, fsp, path } = await loadNodeFs();
        const filePath = resolvePath(path, key);
        let fh: NodeFileHandleLike;
        try {
          fh = await fsp.open(filePath, 'r');
        } catch {
          return { result: null, bytes: 0 };
        }
        try {
          const st = await fh.stat();
          if (st.size > maxBytes) {
            throw new SearchError('too_large', `${key} is larger than ${maxBytes} bytes (${st.size})`);
          }
          const bytes = new Uint8Array(st.size);
          let pos = 0;
          while (pos < st.size) {
            const { bytesRead } = await fh.read(bytes, pos, st.size - pos, pos);
            if (bytesRead === 0) break;
            pos += bytesRead;
          }
          const out = pos === st.size ? bytes : bytes.subarray(0, pos);
          return {
            result: { bytes: out, etag: etagOf(crypto, out), size: out.byteLength },
            bytes: out.byteLength,
          };
        } finally {
          await fh.close();
        }
      });
    },

    async put(key, data) {
      const raw = toBytes(data);
      await tracker.run('put', key, async () => {
        const { fsp, path } = await loadNodeFs();
        const filePath = resolvePath(path, key);
        await fsp.mkdir(path.dirname(filePath), { recursive: true });
        const tmpPath = `${filePath}.tmp-${tmpSuffix()}`;
        await fsp.writeFile(tmpPath, raw);
        await fsp.rename(tmpPath, filePath);
        return { result: undefined, bytes: raw.byteLength };
      });
    },

    async putIf(key, data, etag) {
      const raw = toBytes(data);
      return tracker.run('putIf', key, async () => {
        const { crypto, fsp, path } = await loadNodeFs();
        const filePath = resolvePath(path, key);
        let cur: string | null;
        try {
          cur = etagOf(crypto, new Uint8Array(await fsp.readFile(filePath)));
        } catch {
          cur = null;
        }
        if (cur !== etag) return { result: false, bytes: 0 };
        await fsp.mkdir(path.dirname(filePath), { recursive: true });
        const tmpPath = `${filePath}.tmp-${tmpSuffix()}`;
        await fsp.writeFile(tmpPath, raw);
        await fsp.rename(tmpPath, filePath);
        return { result: true, bytes: raw.byteLength };
      });
    },

    async *list(prefix) {
      const items = await tracker.run('list', prefix, async () => {
        const { fsp, path } = await loadNodeFs();
        const out: StoredObjectInfoV2[] = [];
        const walk = async (dir: string) => {
          let entries: NodeDirentLike[];
          try {
            entries = await fsp.readdir(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) {
              await walk(p);
            } else {
              const key = path.relative(root, p).split(path.sep).join('/');
              if (key.startsWith(prefix)) {
                const st = await fsp.stat(p);
                out.push({ key, size: st.size, uploaded: st.mtimeMs });
              }
            }
          }
        };
        await walk(root);
        out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        return { result: out, bytes: 0 };
      });
      yield* items;
    },

    async delete(keys) {
      if (keys.length === 0) return;
      await tracker.run('delete', keys[0] ?? '', async () => {
        const { fsp, path } = await loadNodeFs();
        for (const k of keys) {
          await fsp.rm(resolvePath(path, k), { force: true });
        }
        return { result: undefined, bytes: 0 };
      });
    },

    async writer(key) {
      const { fs, fsp, path } = await loadNodeFs();
      const filePath = resolvePath(path, key);
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      const ws = fs.createWriteStream(filePath);
      let size = 0;
      const waitEnd = (): Promise<void> =>
        new Promise((resolve, reject) => {
          ws.once('error', reject);
          ws.end(() => resolve());
        });
      return {
        async write(chunk) {
          if (chunk.byteLength === 0) return;
          size += chunk.byteLength;
          if (!ws.write(chunk)) {
            await new Promise<void>((resolve, reject) => {
              ws.once('drain', () => resolve());
              ws.once('error', reject);
            });
          }
        },
        async close() {
          await tracker.run('put', key, async () => {
            await waitEnd();
            return { result: undefined, bytes: size };
          });
          return size;
        },
        async abort() {
          ws.destroy();
          await fsp.rm(filePath, { force: true });
        },
      };
    },
  };
}

// ---- Bounded ArrayBuffer-Aware LRU Cache -------------------------------------------------------------------

interface BufferTrack {
  byteLength: number;
  viewBytes: number;
  keys: Set<string>;
}

interface BytesCacheNode {
  kind: 'bytes';
  key: string;
  view: Uint8Array;
  pinned: boolean;
  prev: CacheNode | null;
  next: CacheNode | null;
}

interface DecodedCacheNode {
  kind: 'decoded';
  key: string;
  value: unknown;
  byteSize: number;
  pinned: boolean;
  prev: CacheNode | null;
  next: CacheNode | null;
}

type CacheNode = BytesCacheNode | DecodedCacheNode;

/**
 * Bounded-memory O(1) LRU cache with strict `ArrayBuffer` + decoded-object memory accounting and zero-copy
 * `subarray` storage.
 *
 * Uses an intrusive doubly-linked list + separate raw/decoded maps so hot `get()` / `getDecoded()` hits do
 * ZERO string concatenations and ZERO `Map` delete/re-insert mutations. Multiple page views sharing a single
 * coalesced `ArrayBuffer` are counted ONCE for their backing buffer size (`retainedBytes`). Decoded objects
 * (`setDecoded`, e.g. parsed columns, Roaring bitmaps, `TypoVocabV2`, inflated `.docs` blocks) share the EXACT
 * same `maxBytes` budget and unified LRU (`bytes = retainedBytes + decodedBytes <= maxBytes`), without allowing
 * oversized unpinned objects to evict pinned Hot Headers.
 */
function isCloudflareWorkersRuntime(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof (navigator as { userAgent?: unknown }).userAgent === 'string' &&
    (navigator as { userAgent: string }).userAgent === 'Cloudflare-Workers'
  );
}

export interface SharedPageCacheV2Options {
  /**
   * Share in-flight fetch promises across readers sharing this cache. Defaults to `false` on Cloudflare Workers
   * (where `handle_cross_request_promise_resolution` rejects promises shared across HTTP requests once the creator
   * request ends) and `true` elsewhere (Node, Fly, containers). Resolved page bytes are always shared.
   */
  shareInflight?: boolean;
}

export class SharedPageCacheV2 {
  private readonly bytesMap = new Map<string, BytesCacheNode>();
  private readonly decodedMap = new Map<string, DecodedCacheNode>();
  private readonly buffers = new Map<ArrayBufferLike, BufferTrack>();
  /** Cross-reader singleflight table keyed by cache key (used only when `shareInflight` is true). */
  readonly inflight = new Map<string, Promise<Uint8Array>>();
  readonly shareInflight: boolean;
  /** Oldest (LRU) node at `head`, newest (MRU) node at `tail`. */
  private head: CacheNode | null = null;
  private tail: CacheNode | null = null;
  private _retainedBytes = 0;
  private _logicalBytes = 0;
  private _decodedBytes = 0;
  private _pinnedBytes = 0;

  constructor(
    readonly maxBytes = 32 << 20,
    opts?: SharedPageCacheV2Options,
  ) {
    if (maxBytes <= 0) throw new RangeError('SharedPageCacheV2 maxBytes must be > 0');
    this.shareInflight = opts?.shareInflight ?? !isCloudflareWorkersRuntime();
  }

  /** Exact sum of distinct `ArrayBuffer.byteLength` currently retained for raw pages. */
  get retainedBytes(): number {
    return this._retainedBytes;
  }

  /** Exact sum of accounted `byteSize` across cached decoded objects (e.g. columns, bitmaps, `.docs` blocks). */
  get decodedBytes(): number {
    return this._decodedBytes;
  }

  /** Total accounted memory (`retainedBytes + decodedBytes`), strictly `<= maxBytes`. */
  get bytes(): number {
    return this._retainedBytes + this._decodedBytes;
  }

  /** Sum of `view.byteLength` across all cached raw page entries. */
  get logicalBytes(): number {
    return this._logicalBytes;
  }

  get size(): number {
    return this.bytesMap.size + this.decodedMap.size;
  }

  get bufferCount(): number {
    return this.buffers.size;
  }

  /** Returns zero-copy view and refreshes O(1) LRU recency (zero Map churn). */
  get(key: string): Uint8Array | undefined {
    const node = this.bytesMap.get(key);
    if (!node) return undefined;
    if (node !== this.tail) this.moveToTail(node);
    return node.view;
  }

  /** Checks cache without mutating LRU order. */
  peek(key: string): Uint8Array | undefined {
    return this.bytesMap.get(key)?.view;
  }

  has(key: string): boolean {
    return this.bytesMap.has(key);
  }

  /**
   * Stores a page view (zero-copy whenever its backing ArrayBuffer fits in `maxBytes`).
   * Enforces `retainedBytes + decodedBytes <= maxBytes` without thrashing pinned Hot Headers.
   */
  set(key: string, value: Uint8Array, pinned = false): void {
    if (value.byteLength > this.maxBytes) return;

    let view = value;
    if (view.buffer.byteLength > this.maxBytes) {
      view = view.slice();
    }
    if (view.buffer.byteLength > this.maxBytes) return;

    const existing = this.bytesMap.get(key);
    const existingPinned = existing?.pinned ? existing.view.byteLength : 0;
    // Cap pinned entries at 50% of budget so unpinned working sets always have room.
    const effectivePin = pinned && this._pinnedBytes - existingPinned + view.byteLength <= this.maxBytes / 2;

    // Never let a single huge unpinned entry evict pinned Hot Headers.
    if (!effectivePin && !this.buffers.has(view.buffer)) {
      const availableForUnpinned = this.maxBytes - (this._pinnedBytes - existingPinned);
      if (view.buffer.byteLength > availableForUnpinned) {
        if (view.byteLength <= availableForUnpinned) {
          view = view.slice();
        } else {
          return;
        }
      }
    }

    if (existing) {
      this.removeNode(existing);
    }

    const node = this.addBytesEntry(key, view, effectivePin);
    this.evictToBudget(node);
  }

  /**
   * Returns a cached decoded object (e.g. parsed column, RoaringBitmap, `TypoVocabV2`, inflated `.docs` block)
   * and refreshes O(1) LRU recency with zero string allocations and zero Map churn.
   */
  getDecoded<T = unknown>(key: string): T | undefined {
    const node = this.decodedMap.get(key);
    if (!node) return undefined;
    if (node !== this.tail) this.moveToTail(node);
    return node.value as T;
  }

  /** Checks decoded cache without mutating LRU order. */
  peekDecoded<T = unknown>(key: string): T | undefined {
    return this.decodedMap.get(key)?.value as T | undefined;
  }

  /**
   * Stores a decoded object under the exact same unified LRU and `maxBytes` budget as raw pages.
   * Rejects single unpinned objects that would force evicting pinned Hot Headers.
   * Enforces `retainedBytes + decodedBytes <= maxBytes`.
   */
  setDecoded<T = unknown>(key: string, value: T, byteSize: number, pinned = false): void {
    const cost = Math.max(64, Math.ceil(byteSize));
    if (cost > this.maxBytes) return;

    const existing = this.decodedMap.get(key);
    const existingPinned = existing?.pinned ? existing.byteSize : 0;
    const effectivePin = pinned && this._pinnedBytes - existingPinned + cost <= this.maxBytes / 2;

    // Protect pinned Hot Headers from being evicted by a single huge unpinned decoded object.
    if (!effectivePin && cost > this.maxBytes - (this._pinnedBytes - existingPinned)) {
      return;
    }

    if (existing) {
      this.removeNode(existing);
    }

    const node: DecodedCacheNode = {
      kind: 'decoded',
      key,
      value,
      byteSize: cost,
      pinned: effectivePin,
      prev: null,
      next: null,
    };
    this.decodedMap.set(key, node);
    this.linkTail(node);
    this._decodedBytes += cost;
    if (effectivePin) this._pinnedBytes += cost;
    this.evictToBudget(node);
  }

  deleteDecoded(key: string): boolean {
    const node = this.decodedMap.get(key);
    if (!node) return false;
    this.removeNode(node);
    return true;
  }

  delete(key: string): boolean {
    const node = this.bytesMap.get(key);
    if (!node) return false;
    this.removeNode(node);
    return true;
  }

  clear(): void {
    this.bytesMap.clear();
    this.decodedMap.clear();
    this.buffers.clear();
    this.head = null;
    this.tail = null;
    this._retainedBytes = 0;
    this._logicalBytes = 0;
    this._decodedBytes = 0;
    this._pinnedBytes = 0;
  }

  private linkTail(node: CacheNode): void {
    node.prev = this.tail;
    node.next = null;
    if (this.tail) this.tail.next = node;
    else this.head = node;
    this.tail = node;
  }

  private unlink(node: CacheNode): void {
    const p = node.prev;
    const n = node.next;
    if (p) p.next = n;
    else this.head = n;
    if (n) n.prev = p;
    else this.tail = p;
    node.prev = null;
    node.next = null;
  }

  private moveToTail(node: CacheNode): void {
    this.unlink(node);
    this.linkTail(node);
  }

  private addBytesEntry(key: string, view: Uint8Array, pinned: boolean): BytesCacheNode {
    const node: BytesCacheNode = {
      kind: 'bytes',
      key,
      view,
      pinned,
      prev: null,
      next: null,
    };
    this.bytesMap.set(key, node);
    this.linkTail(node);
    this._logicalBytes += view.byteLength;
    if (pinned) this._pinnedBytes += view.byteLength;

    const buf = view.buffer;
    let track = this.buffers.get(buf);
    if (!track) {
      track = { byteLength: buf.byteLength, viewBytes: 0, keys: new Set() };
      this.buffers.set(buf, track);
      this._retainedBytes += buf.byteLength;
    }
    track.keys.add(key);
    track.viewBytes += view.byteLength;
    return node;
  }

  private removeNode(node: CacheNode): void {
    this.unlink(node);
    if (node.kind === 'decoded') {
      this.decodedMap.delete(node.key);
      this._decodedBytes -= node.byteSize;
      if (node.pinned) this._pinnedBytes -= node.byteSize;
      return;
    }

    this.bytesMap.delete(node.key);
    this._logicalBytes -= node.view.byteLength;
    if (node.pinned) this._pinnedBytes -= node.view.byteLength;

    const buf = node.view.buffer;
    const track = this.buffers.get(buf);
    if (!track) return;
    track.keys.delete(node.key);
    track.viewBytes -= node.view.byteLength;
    if (track.keys.size === 0) {
      this.buffers.delete(buf);
      this._retainedBytes -= track.byteLength;
    } else if (track.viewBytes * 2 < track.byteLength) {
      // >50% of backing ArrayBuffer is now dead: compact surviving views so dead bytes are freed immediately.
      this.compactBuffer(buf, track);
    }
  }

  private compactBuffer(oldBuf: ArrayBufferLike, track: BufferTrack): void {
    const survivingKeys = [...track.keys];
    // Pack surviving views contiguously into one tight ArrayBuffer (preserves zero-copy adjacency if contiguous).
    const compact = new Uint8Array(track.viewBytes);
    let offset = 0;

    this.buffers.delete(oldBuf);
    this._retainedBytes -= track.byteLength;

    const newTrack: BufferTrack = {
      byteLength: compact.buffer.byteLength,
      viewBytes: 0,
      keys: new Set(),
    };
    this.buffers.set(compact.buffer, newTrack);
    this._retainedBytes += compact.buffer.byteLength;

    for (const k of survivingKeys) {
      const e = this.bytesMap.get(k);
      if (!e) continue;
      compact.set(e.view, offset);
      const nextView = compact.subarray(offset, offset + e.view.byteLength);
      offset += e.view.byteLength;
      e.view = nextView;
      newTrack.keys.add(k);
      newTrack.viewBytes += nextView.byteLength;
    }
  }

  private evictToBudget(protectNode?: CacheNode): void {
    if (this._retainedBytes + this._decodedBytes <= this.maxBytes) return;
    // Pass 0: compact any fragmented backing ArrayBuffers (>50% dead bytes) before evicting live entries.
    for (const [buf, track] of [...this.buffers.entries()]) {
      if (this._retainedBytes + this._decodedBytes <= this.maxBytes) return;
      if (track.viewBytes * 2 < track.byteLength) {
        this.compactBuffer(buf, track);
      }
    }
    // Pass 1: evict unpinned LRU entries from head -> tail.
    let cur = this.head;
    while (cur && this._retainedBytes + this._decodedBytes > this.maxBytes) {
      const next = cur.next;
      if (cur !== protectNode && !cur.pinned) {
        this.removeNode(cur);
      }
      cur = next;
    }
    // Pass 2: if still over budget, evict oldest pinned entries too (never exceed maxBytes).
    cur = this.head;
    while (cur && this._retainedBytes + this._decodedBytes > this.maxBytes) {
      const next = cur.next;
      if (cur !== protectNode) {
        this.removeNode(cur);
      }
      cur = next;
    }
  }
}

// ---- PageReaderV2 ------------------------------------------------------------------------------------------

/** Cloudflare Cache API (`caches.default`) or browser Cache surface. */
export interface CacheLikeV2 {
  match(request: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | undefined>;
  put(request: string, response: Response): Promise<void>;
}

export interface ByteRange {
  key: string;
  offset: number;
  length: number;
}

export interface PageReaderV2Options {
  /** Aligned page size in bytes (default 64 KiB). */
  pageSize?: number;
  /** Max ArrayBuffer bytes held by this reader's local working set (default 32 MiB). */
  budget?: number;
  /** Max single coalesced `getRange` size in bytes (default 1 MiB). */
  maxGet?: number;
  /** Max gap between missing pages to coalesce into one `getRange` call (default 64 KiB). */
  coalesceGap?: number;
  /** Isolate-wide bounded LRU page cache shared across queries. */
  shared?: SharedPageCacheV2;
  /** Optional Workers Cache API (`caches.default`) for cross-isolate colo caching. */
  cache?: CacheLikeV2;
  /** Namespace prefix for cache keys (distinguishes buckets/indexes). */
  namespace?: string;
  /** Lets Cache API writes complete asynchronously (`ctx.waitUntil`). */
  waitUntil?: (p: Promise<unknown>) => void;
  /** Optional known object size resolver. */
  sizeOf?: (key: string) => number | undefined;
  /**
   * Route `readExact` / `readExactMany` through fixed `pageSize`-aligned chunks so Cache API and CDN PoPs cache
   * stable chunk keys. Defaults to `true` whenever `cache` is provided or `store.preferAlignedChunks` is true.
   */
  alignExactReads?: boolean;
  /** Override `shared.shareInflight` for this reader. */
  shareInflight?: boolean;
}

export interface PageStatsV2 {
  /** Ranged GETs sent to the backing store. */
  gets: number;
  /** Sequential fetch waves (parallel coalesced batches count as 1 wave). */
  waves: number;
  /** Bytes fetched from the backing store. */
  bytes: number;
  /** Pages served from this reader's local LRU. */
  hits: number;
  /** Pages served from `SharedPageCacheV2`. */
  sharedHits: number;
  /** Pages served from Cache API (`caches.default`). */
  cacheHits: number;
  /** Pages deduplicated via singleflight while another read was in flight. */
  singleflightHits: number;
  /** Gap/extra pages merged into coalesced range reads. */
  coalescedPages: number;
  /** Current exact ArrayBuffer bytes retained by this reader. */
  held: number;
  /** Peak exact ArrayBuffer bytes retained by this reader. */
  peakHeld: number;
  /** Current decoded bytes registered via `track()`. */
  decoded: number;
  /** Peak decoded bytes registered via `track()`. */
  peakDecoded: number;
}

const EMPTY_BYTES = new Uint8Array(0);

/**
 * Bounded-memory, zero-copy, coalescing page reader for Format v2.
 *
 * Typical search flow:
 * 1. `await reader.prefetchMany(ranges)` — merges nearby pages (within `coalesceGap`) into minimal
 *    `store.getRange()` calls in 1 parallel wave.
 * 2. Hot search engine calls `reader.tryGet(key, offset, len)` **synchronously** with zero copies!
 */
export class PageReaderV2 {
  readonly pageSize: number;
  readonly budget: number;
  readonly maxGet: number;
  readonly coalesceGap: number;
  readonly hasExternalCache: boolean;

  private readonly local: SharedPageCacheV2;
  private readonly loading: Map<string, Promise<Uint8Array>>;
  private readonly sizes = new Map<string, number>();
  private readonly decodedPrefix: string;

  readonly stats: PageStatsV2 = {
    gets: 0,
    waves: 0,
    bytes: 0,
    hits: 0,
    sharedHits: 0,
    cacheHits: 0,
    singleflightHits: 0,
    coalescedPages: 0,
    held: 0,
    peakHeld: 0,
    decoded: 0,
    peakDecoded: 0,
  };

  constructor(
    private readonly store: SegmentStoreV2,
    private readonly o: PageReaderV2Options = {},
  ) {
    this.pageSize = o.pageSize ?? store.chunkSize ?? 64 << 10;
    this.budget = Math.max(this.pageSize * 4, o.budget ?? 32 << 20);
    this.maxGet = Math.max(this.pageSize, Math.min(this.budget, o.maxGet ?? 1 << 20));
    this.coalesceGap = Math.max(0, o.coalesceGap ?? 64 << 10);
    this.hasExternalCache = Boolean(o.cache);
    this.decodedPrefix = o.namespace ? `${o.namespace}|` : '';
    this.local = new SharedPageCacheV2(this.budget);
    // Share singleflight table across readers only when allowed (off by default on Cloudflare Workers because
    // sharing I/O promises across HTTP requests fails under `handle_cross_request_promise_resolution`).
    const shareInflight = o.shareInflight ?? o.shared?.shareInflight ?? false;
    this.loading = o.shared && shareInflight ? o.shared.inflight : new Map();
  }

  /** Registers an object's known byte length (used to clamp tail page reads and validate bounds). */
  setSize(key: string, size: number): void {
    this.sizes.set(key, size);
  }

  /** Records decoded data held by the query (negative to release), for memory-bound verification. */
  track(delta: number): void {
    this.stats.decoded += delta;
    if (this.stats.decoded > this.stats.peakDecoded) this.stats.peakDecoded = this.stats.decoded;
  }

  /** Releases all locally held pages (does not clear the shared isolate cache). */
  clearLocal(): void {
    this.local.clear();
    this.stats.held = 0;
  }

  /**
   * Looks up a cached decoded object (e.g. parsed column, RoaringBitmap, `TypoVocabV2`, inflated `.docs` block)
   * from the bounded cache with near-zero overhead. Shares the exact same `maxBytes` cap as raw pages.
   */
  getDecoded<T = unknown>(key: string): T | undefined {
    if (this.o.shared) {
      const dk = this.decodedPrefix ? this.decodedPrefix + key : key;
      const sharedHit = this.o.shared.getDecoded<T>(dk);
      if (sharedHit !== undefined) {
        this.stats.sharedHits++;
        return sharedHit;
      }
    }
    const localHit = this.local.getDecoded<T>(key);
    if (localHit !== undefined) {
      this.stats.hits++;
      return localHit;
    }
    return undefined;
  }

  /** Stores a decoded object into the bounded cache (shared isolate LRU if configured, else local LRU). */
  setDecoded<T = unknown>(key: string, value: T, byteSize: number, pinned = false): void {
    if (this.o.shared) {
      const dk = this.decodedPrefix ? this.decodedPrefix + key : key;
      this.o.shared.setDecoded(dk, value, byteSize, pinned);
    } else {
      this.local.setDecoded(key, value, byteSize, pinned);
      this.stats.held = this.local.bytes;
      if (this.stats.held > this.stats.peakHeld) this.stats.peakHeld = this.stats.held;
    }
  }

  /**
   * Synchronous zero-copy read of `[offset, offset + length)` if all covering pages are resident in local
   * or shared cache; returns `null` if any page is missing.
   *
   * Zero-copy when the range lies inside a single page OR across adjacent pages from the same coalesced
   * `ArrayBuffer`.
   */
  tryGet(key: string, offset: number, length: number): Uint8Array | null {
    if (length === 0) return EMPTY_BYTES;
    const size = this.resolveSize(key);
    if (offset < 0 || length < 0 || (size !== undefined && offset + length > size)) {
      throw new SearchError(
        'backend_error',
        `read [${offset}, ${offset + length}) outside ${key} (${size ?? '?'} bytes)`,
      );
    }

    const P = this.pageSize;
    const first = Math.floor(offset / P);
    const last = Math.floor((offset + length - 1) / P);

    if (first === last) {
      const page = this.lookupResidentPage(key, first);
      if (!page) return null;
      const localStart = offset - first * P;
      if (localStart + length > page.byteLength) return null;
      return page.subarray(localStart, localStart + length);
    }

    const pages: Uint8Array[] = [];
    for (let p = first; p <= last; p++) {
      const page = this.lookupResidentPage(key, p);
      if (!page) return null;
      pages.push(page);
    }

    return this.assembleRange(pages, first, offset, length);
  }

  /** Synchronous lookup for a previously fetched exact range (`readExact` / `readExactMany`). */
  tryGetExact(key: string, offset: number, length: number): Uint8Array | null {
    if (length === 0) return EMPTY_BYTES;
    const exactKey = this.exactKey(key, offset, length);
    const localHit = this.local.get(exactKey);
    if (localHit) {
      this.stats.hits++;
      return localHit;
    }
    const sharedHit = this.o.shared?.get(this.sharedKey(exactKey));
    if (sharedHit) {
      this.stats.sharedHits++;
      this.holdLocal(exactKey, sharedHit);
      return sharedHit;
    }
    // Also check if already covered by aligned pages!
    return this.tryGet(key, offset, length);
  }

  /** Reads `[offset, offset + length)` using aligned pages, zero-copy when contiguous. */
  async read(key: string, offset: number, length: number): Promise<Uint8Array> {
    if (length === 0) return EMPTY_BYTES;
    const size = this.resolveSize(key);
    if (offset < 0 || length < 0 || (size !== undefined && offset + length > size)) {
      throw new SearchError(
        'backend_error',
        `read [${offset}, ${offset + length}) outside ${key} (${size ?? '?'} bytes)`,
      );
    }
    if (length > this.budget) {
      throw new SearchError('too_large', `read of ${length} bytes exceeds page budget (${this.budget})`);
    }

    const hit = this.tryGet(key, offset, length);
    if (hit) return hit;

    const P = this.pageSize;
    const first = Math.floor(offset / P);
    const last = Math.floor((offset + length - 1) / P);
    const nums: number[] = [];
    for (let p = first; p <= last; p++) nums.push(p);

    const got = await this.ensurePages(key, nums, false);
    const pages: Uint8Array[] = [];
    for (let p = first; p <= last; p++) {
      const page = got.get(p);
      if (!page) throw new SearchError('backend_error', `missing page ${p} of ${key}`);
      pages.push(page);
    }
    return this.assembleRange(pages, first, offset, length);
  }

  /** Prefetches `[offset, offset + length)` into cache (coalesced). */
  async prefetch(key: string, offset: number, length: number, pinned = false): Promise<void> {
    if (length <= 0) return;
    const size = this.resolveSize(key);
    const end = size !== undefined ? Math.min(offset + length, size) : offset + length;
    if (end <= offset) return;
    const clampedEnd = Math.min(end, offset + this.budget);
    const P = this.pageSize;
    const first = Math.floor(offset / P);
    const last = Math.floor((clampedEnd - 1) / P);
    const nums: number[] = [];
    for (let p = first; p <= last; p++) nums.push(p);
    await this.ensurePages(key, nums, pinned);
  }

  /** Prefetches `[offset, offset + length)`, pins pages in shared LRU, and returns the zero-copy view. */
  async prefetchPinned(key: string, offset: number, length: number): Promise<Uint8Array> {
    if (length === 0) return EMPTY_BYTES;
    await this.prefetch(key, offset, length, true);
    const view = this.tryGet(key, offset, length);
    if (view) return view;
    return this.read(key, offset, length);
  }

  /**
   * Batch-prefetches many ranges across one or more keys in a SINGLE parallel wave,
   * coalescing adjacent/nearby missing pages (within `coalesceGap`) per key.
   */
  async prefetchMany(ranges: readonly ByteRange[], pinned = false): Promise<void> {
    if (ranges.length === 0) return;
    const byKey = new Map<string, Set<number>>();
    const P = this.pageSize;

    for (const r of ranges) {
      if (r.length <= 0) continue;
      const size = this.resolveSize(r.key);
      const end = size !== undefined ? Math.min(r.offset + r.length, size) : r.offset + r.length;
      if (end <= r.offset) continue;
      const first = Math.floor(r.offset / P);
      const last = Math.floor((end - 1) / P);
      let set = byKey.get(r.key);
      if (!set) {
        set = new Set();
        byKey.set(r.key, set);
      }
      for (let p = first; p <= last; p++) set.add(p);
    }

    if (byKey.size === 0) return;
    const tasks: Promise<Map<number, Uint8Array>>[] = [];
    let countedWave = false;
    for (const [key, set] of byKey) {
      const nums = [...set].sort((a, b) => a - b);
      tasks.push(
        this.ensurePages(key, nums, pinned, () => {
          if (!countedWave) {
            countedWave = true;
            this.stats.waves++;
          }
        }),
      );
    }
    await Promise.all(tasks);
  }

  /** Batch-reads many ranges in 1 coalesced parallel wave and returns their views in order. */
  async readMany(ranges: readonly ByteRange[]): Promise<Uint8Array[]> {
    if (ranges.length === 0) return [];
    await this.prefetchMany(ranges);
    const out: Uint8Array[] = new Array(ranges.length);
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i]!;
      out[i] = this.tryGet(r.key, r.offset, r.length) ?? (await this.read(r.key, r.offset, r.length));
    }
    return out;
  }

  /**
   * Reads large contiguous metadata ranges (e.g. segment Hot Headers `[0, hotHeaderLen)`) using ONE single
   * Cache API (`caches.default`) entry per range instead of slicing each range into N separate page-sized IPC calls.
   * On Cache API miss, falls back cleanly to aligned `prefetchMany` so backing store/CDN chunk alignment is preserved.
   */
  async readHotRanges(ranges: readonly ByteRange[], pinned = true): Promise<Uint8Array[]> {
    if (ranges.length === 0) return [];
    const out: Array<Uint8Array | null> = new Array(ranges.length).fill(null);
    const needCacheCheck: number[] = [];

    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i]!;
      if (r.length === 0) {
        out[i] = EMPTY_BYTES;
        continue;
      }
      const resident = this.tryGet(r.key, r.offset, r.length);
      if (resident) {
        out[i] = resident;
      } else {
        needCacheCheck.push(i);
      }
    }

    if (needCacheCheck.length === 0) return out as Uint8Array[];

    const needStore: number[] = [];
    if (this.o.cache) {
      const hits = await Promise.all(
        needCacheCheck.map(async (idx) => {
          const r = ranges[idx]!;
          try {
            const resp = await this.o.cache!.match(this.exactCacheUrl(r.key, r.offset, r.length));
            return resp ? new Uint8Array(await resp.arrayBuffer()) : null;
          } catch {
            return null;
          }
        }),
      );
      for (let k = 0; k < needCacheCheck.length; k++) {
        const idx = needCacheCheck[k]!;
        const buf = hits[k];
        const r = ranges[idx]!;
        if (buf && buf.byteLength >= r.length) {
          this.stats.cacheHits++;
          out[idx] = buf.byteLength === r.length ? buf : buf.subarray(0, r.length);
        } else {
          needStore.push(idx);
        }
      }
    } else {
      needStore.push(...needCacheCheck);
    }

    if (needStore.length > 0) {
      const missRanges = needStore.map((idx) => ranges[idx]!);
      await this.prefetchMany(missRanges, pinned);
      for (const idx of needStore) {
        const r = ranges[idx]!;
        const buf = this.tryGet(r.key, r.offset, r.length) ?? (await this.read(r.key, r.offset, r.length));
        out[idx] = buf;
        if (this.o.cache && buf.byteLength === r.length) {
          this.putCacheApi(this.exactCacheUrl(r.key, r.offset, r.length), buf);
        }
      }
    }

    return out as Uint8Array[];
  }

  /** Fixed `pageSize`-aligned read (always uses stable, Cache API & CDN PoP cacheable chunk keys). */
  async readAligned(key: string, offset: number, length: number): Promise<Uint8Array> {
    return this.read(key, offset, length);
  }

  /** Batch fixed `pageSize`-aligned read in 1 parallel wave (ideal for `.docs` blocks over Cache API / CDN). */
  async readAlignedMany(ranges: readonly ByteRange[]): Promise<Uint8Array[]> {
    return this.readMany(ranges);
  }

  private shouldAlignExact(): boolean {
    if (this.o.alignExactReads !== undefined) return this.o.alignExactReads;
    return this.o.cache !== undefined || Boolean(this.store.preferAlignedChunks);
  }

  /**
   * Ranged read for scattered small blocks (e.g. `.docs`).
   * Automatically routes through fixed `pageSize`-aligned chunks whenever Cache API (`caches.default`) or a
   * CDN chunk store (`preferAlignedChunks`) is active so every block maps to stable PoP-cacheable chunk keys.
   */
  async readExact(key: string, offset: number, length: number): Promise<Uint8Array> {
    if (length === 0) return EMPTY_BYTES;
    if (this.shouldAlignExact()) {
      return this.read(key, offset, length);
    }
    if (length > this.budget) {
      throw new SearchError('too_large', `readExact of ${length} bytes exceeds budget (${this.budget})`);
    }
    const existing = this.tryGetExact(key, offset, length);
    if (existing) return existing;

    const k = this.exactKey(key, offset, length);
    const sk = this.sharedKey(k);
    const inflight = this.loading.get(sk);
    if (inflight) {
      this.stats.singleflightHits++;
      const bytes = await inflight;
      this.holdLocal(k, bytes);
      return bytes;
    }

    const promise = (async (): Promise<Uint8Array> => {
      const url = this.exactCacheUrl(key, offset, length);
      if (this.o.cache) {
        try {
          const cached = await this.o.cache.match(url);
          if (cached) {
            const bytes = new Uint8Array(await cached.arrayBuffer());
            this.stats.cacheHits++;
            this.o.shared?.set(sk, bytes);
            return bytes;
          }
        } catch {
          // cache miss
        }
      }
      this.stats.waves++;
      const bytes = await this.store.getRange(key, offset, length);
      if (bytes.byteLength < length) {
        throw new SearchError('backend_error', `short read of ${key}: ${bytes.byteLength} of ${length} bytes`);
      }
      this.stats.gets++;
      this.stats.bytes += bytes.byteLength;
      this.o.shared?.set(sk, bytes);
      this.putCacheApi(url, bytes);
      return bytes;
    })();

    promise.catch(() => undefined);
    this.loading.set(sk, promise);
    try {
      const bytes = await promise;
      this.holdLocal(k, bytes);
      return bytes;
    } finally {
      this.loading.delete(sk);
    }
  }

  /**
   * Fetches many scattered ranges (e.g. `.docs` blocks) in 1 parallel wave.
   * Automatically uses fixed `pageSize`-aligned chunks when Cache API or a CDN chunk store is active; otherwise
   * coalesces nearby ranges within `coalesceGap` (up to `maxGet`) into single `getRange()` calls.
   */
  async readExactMany(ranges: readonly ByteRange[]): Promise<Uint8Array[]> {
    if (ranges.length === 0) return [];
    if (this.shouldAlignExact()) {
      return this.readMany(ranges);
    }
    const results: Array<Uint8Array | null> = new Array(ranges.length).fill(null);
    const missingByKey = new Map<string, Array<{ idx: number; offset: number; length: number }>>();

    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i]!;
      if (r.length === 0) {
        results[i] = EMPTY_BYTES;
        continue;
      }
      const hit = this.tryGetExact(r.key, r.offset, r.length);
      if (hit) {
        results[i] = hit;
        continue;
      }
      let list = missingByKey.get(r.key);
      if (!list) {
        list = [];
        missingByKey.set(r.key, list);
      }
      list.push({ idx: i, offset: r.offset, length: r.length });
    }

    if (missingByKey.size === 0) return results as Uint8Array[];

    let countedWave = false;
    const tasks: Promise<void>[] = [];

    for (const [key, items] of missingByKey) {
      // Check Cache API first if configured.
      let remaining = items;
      if (this.o.cache) {
        const found = await Promise.all(
          items.map(async (it) => {
            try {
              const r = await this.o.cache!.match(this.exactCacheUrl(key, it.offset, it.length));
              return r ? new Uint8Array(await r.arrayBuffer()) : null;
            } catch {
              return null;
            }
          }),
        );
        const still: typeof items = [];
        for (let i = 0; i < items.length; i++) {
          const it = items[i]!;
          const b = found[i];
          if (b) {
            this.stats.cacheHits++;
            const k = this.exactKey(key, it.offset, it.length);
            this.o.shared?.set(this.sharedKey(k), b);
            this.holdLocal(k, b);
            results[it.idx] = b;
          } else {
            still.push(it);
          }
        }
        remaining = still;
      }

      if (remaining.length === 0) continue;
      remaining.sort((a, b) => a.offset - b.offset);

      // Coalesce nearby exact ranges within coalesceGap up to maxGet.
      let i = 0;
      while (i < remaining.length) {
        let j = i;
        const groupStart = remaining[i]!.offset;
        let groupEnd = groupStart + remaining[i]!.length;
        while (j + 1 < remaining.length) {
          const next = remaining[j + 1]!;
          const nextEnd = Math.max(groupEnd, next.offset + next.length);
          const gap = next.offset - groupEnd;
          if (gap <= this.coalesceGap && nextEnd - groupStart <= this.maxGet) {
            groupEnd = nextEnd;
            j++;
          } else {
            break;
          }
        }
        const batch = remaining.slice(i, j + 1);
        const fetchStart = groupStart;
        const fetchLen = groupEnd - groupStart;

        if (!countedWave) {
          countedWave = true;
          this.stats.waves++;
        }

        tasks.push(
          this.store.getRange(key, fetchStart, fetchLen).then((buf) => {
            if (buf.byteLength < fetchLen) {
              throw new SearchError('backend_error', `short read of ${key}: ${buf.byteLength} of ${fetchLen} bytes`);
            }
            this.stats.gets++;
            this.stats.bytes += buf.byteLength;
            for (const it of batch) {
              const rel = it.offset - fetchStart;
              const view = buf.subarray(rel, rel + it.length);
              const k = this.exactKey(key, it.offset, it.length);
              this.o.shared?.set(this.sharedKey(k), view);
              this.holdLocal(k, view);
              this.putCacheApi(this.exactCacheUrl(key, it.offset, it.length), view);
              results[it.idx] = view;
            }
          }),
        );
        i = j + 1;
      }
    }

    await Promise.all(tasks);
    return results as Uint8Array[];
  }

  // ---- internals -------------------------------------------------------------------------------------------

  private resolveSize(key: string): number | undefined {
    const known = this.sizes.get(key);
    if (known !== undefined) return known;
    return this.o.sizeOf?.(key);
  }

  private pageKey(key: string, pageNum: number): string {
    return `${key}#${pageNum}`;
  }

  private exactKey(key: string, offset: number, length: number): string {
    return `${key}@${offset}-${offset + length}`;
  }

  private sharedKey(k: string): string {
    return `${this.o.namespace ?? ''}|${k}|${this.pageSize}`;
  }

  private pageCacheUrl(key: string, pageNum: number): string {
    const encoded = key.split('/').map(encodeURIComponent).join('/');
    return `https://edge-search.segments.v2/${encodeURIComponent(this.o.namespace ?? '')}/${encoded}?p=${pageNum}&s=${this.pageSize}`;
  }

  private exactCacheUrl(key: string, offset: number, length: number): string {
    const encoded = key.split('/').map(encodeURIComponent).join('/');
    return `https://edge-search.segments.v2/${encodeURIComponent(this.o.namespace ?? '')}/${encoded}?r=${offset}-${offset + length}`;
  }

  private lookupResidentPage(key: string, pageNum: number): Uint8Array | undefined {
    const k = this.pageKey(key, pageNum);
    const localHit = this.local.get(k);
    if (localHit) {
      this.stats.hits++;
      return localHit;
    }
    const sharedHit = this.o.shared?.get(this.sharedKey(k));
    if (sharedHit) {
      this.stats.sharedHits++;
      this.holdLocal(k, sharedHit);
      return sharedHit;
    }
    return undefined;
  }

  private holdLocal(k: string, view: Uint8Array, pinned = false): void {
    this.local.set(k, view, pinned);
    this.stats.held = this.local.bytes;
    if (this.stats.held > this.stats.peakHeld) this.stats.peakHeld = this.stats.held;
  }

  private assembleRange(pages: readonly Uint8Array[], firstPage: number, offset: number, length: number): Uint8Array {
    const P = this.pageSize;
    const localStart = offset - firstPage * P;
    if (pages.length === 1) {
      return pages[0]!.subarray(localStart, localStart + length);
    }

    // Fast zero-copy path: check if all pages are contiguous views into the exact same ArrayBuffer.
    const base = pages[0]!;
    let contiguous = true;
    for (let i = 1; i < pages.length; i++) {
      const prev = pages[i - 1]!;
      const cur = pages[i]!;
      if (cur.buffer !== base.buffer || prev.byteOffset + prev.byteLength !== cur.byteOffset) {
        contiguous = false;
        break;
      }
    }
    if (contiguous) {
      return new Uint8Array(base.buffer, base.byteOffset + localStart, length);
    }

    // Fallback when pages were loaded in separate fetches: copy into a single contiguous buffer.
    const out = new Uint8Array(length);
    const end = offset + length;
    for (let i = 0; i < pages.length; i++) {
      const p = firstPage + i;
      const page = pages[i]!;
      const from = Math.max(offset, p * P);
      const to = Math.min(end, (p + 1) * P);
      out.set(page.subarray(from - p * P, to - p * P), from - offset);
    }
    return out;
  }

  private putCacheApi(url: string, bytes: Uint8Array): void {
    if (!this.o.cache) return;
    // Copy slice if bytes is a view into a larger buffer so Response only serializes the page.
    const body = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
    const put = this.o.cache
      .put(
        url,
        new Response(body as BodyInit, {
          headers: { 'cache-control': 'public, max-age=31536000, immutable' },
        }),
      )
      .catch(() => undefined);
    if (this.o.waitUntil) this.o.waitUntil(put);
  }

  private async ensurePages(
    key: string,
    nums: readonly number[],
    pinned: boolean,
    onNetworkFetch?: () => void,
  ): Promise<Map<number, Uint8Array>> {
    const got = new Map<number, Uint8Array>();
    const pending = new Map<number, Promise<Uint8Array>>();
    let missing: number[] = [];

    for (const p of nums) {
      const resident = this.lookupResidentPage(key, p);
      if (resident) {
        if (pinned) {
          this.o.shared?.set(this.sharedKey(this.pageKey(key, p)), resident, true);
        }
        got.set(p, resident);
        continue;
      }
      const sk = this.sharedKey(this.pageKey(key, p));
      const inflight = this.loading.get(sk);
      if (inflight) {
        this.stats.singleflightHits++;
        pending.set(p, inflight);
      } else {
        missing.push(p);
      }
    }

    if (missing.length === 0 && pending.size === 0) return got;

    // Register singleflight promises synchronously before any await.
    const settle = new Map<number, { resolve: (b: Uint8Array) => void; reject: (e: unknown) => void }>();
    for (const p of missing) {
      const sk = this.sharedKey(this.pageKey(key, p));
      const pr = new Promise<Uint8Array>((resolve, reject) => {
        settle.set(p, { resolve, reject });
      });
      pr.catch(() => undefined);
      this.loading.set(sk, pr);
      pending.set(p, pr);
    }

    try {
      // Layer 1: Cloudflare Cache API (`caches.default`), if configured.
      if (missing.length > 0 && this.o.cache) {
        const found = await Promise.all(
          missing.map(async (p) => {
            try {
              const r = await this.o.cache!.match(this.pageCacheUrl(key, p));
              return r ? new Uint8Array(await r.arrayBuffer()) : null;
            } catch {
              return null;
            }
          }),
        );
        const still: number[] = [];
        for (let i = 0; i < missing.length; i++) {
          const p = missing[i]!;
          const b = found[i];
          if (b) {
            const sk = this.sharedKey(this.pageKey(key, p));
            this.stats.cacheHits++;
            this.o.shared?.set(sk, b, pinned);
            this.loading.delete(sk);
            settle.get(p)!.resolve(b);
            settle.delete(p);
          } else {
            still.push(p);
          }
        }
        missing = still;
      }

      // Layer 2: Coalesced ranged reads from store, merging gaps <= coalesceGap up to maxGet.
      // When the store prefers canonical fixed-size chunks (e.g. httpChunkStore over CDN), fetch 1 aligned page per
      // parallel request so every HTTP request maps to a canonical immutable PoP cache key with zero wasted gap bytes.
      if (missing.length > 0) {
        missing.sort((a, b) => a - b);
        const P = this.pageSize;
        const alignedPerPage = Boolean(this.store.preferAlignedChunks);
        const maxPagesPerGet = alignedPerPage ? 1 : Math.max(1, Math.floor(this.maxGet / P));
        const maxGapPages = alignedPerPage ? 0 : Math.floor(this.coalesceGap / P);
        const size = this.resolveSize(key);
        const runs: Promise<void>[] = [];

        if (onNetworkFetch) {
          onNetworkFetch();
        } else {
          this.stats.waves++;
        }

        let i = 0;
        while (i < missing.length) {
          let j = i;
          const from = missing[i]!;
          while (j + 1 < missing.length) {
            const nextP = missing[j + 1]!;
            const prevP = missing[j]!;
            const gapPages = nextP - prevP - 1;
            const spanPages = nextP - from + 1;
            if (gapPages <= maxGapPages && spanPages <= maxPagesPerGet) {
              j++;
            } else {
              break;
            }
          }
          const to = missing[j]!;
          const requestedInRun = new Set<number>();
          for (let x = i; x <= j; x++) requestedInRun.add(missing[x]!);
          const extraPages = to - from + 1 - requestedInRun.size;
          if (extraPages > 0) this.stats.coalescedPages += extraPages;

          runs.push(
            this.fetchPageRun(key, from, to, size, pinned, requestedInRun).then(
              (pageMap) => {
                for (const p of requestedInRun) {
                  const b = pageMap.get(p);
                  const s = settle.get(p);
                  if (s) {
                    settle.delete(p);
                    if (b) s.resolve(b);
                    else s.reject(new SearchError('backend_error', `short read missing page ${p} of ${key}`));
                  }
                }
              },
              (err: unknown) => {
                for (const p of requestedInRun) {
                  const s = settle.get(p);
                  if (s) {
                    settle.delete(p);
                    s.reject(err);
                  }
                }
              },
            ),
          );
          i = j + 1;
        }
        await Promise.all(runs);
      }
    } catch (err) {
      for (const [p, s] of settle) {
        this.loading.delete(this.sharedKey(this.pageKey(key, p)));
        s.reject(err);
      }
      settle.clear();
    }

    if (pending.size > 0) {
      const entries = [...pending.entries()];
      const resolved = await Promise.all(entries.map(([, pr]) => pr));
      for (let i = 0; i < entries.length; i++) {
        const p = entries[i]![0];
        const b = resolved[i]!;
        this.holdLocal(this.pageKey(key, p), b, pinned);
        got.set(p, b);
      }
    }

    return got;
  }

  private async fetchPageRun(
    key: string,
    from: number,
    to: number,
    size: number | undefined,
    pinned: boolean,
    requestedInRun: ReadonlySet<number>,
  ): Promise<Map<number, Uint8Array>> {
    const P = this.pageSize;
    const start = from * P;
    const rawEnd = (to + 1) * P;
    const end = size !== undefined ? Math.min(size, rawEnd) : rawEnd;
    const reqLen = end - start;

    try {
      const bytes = await this.store.getRange(key, start, reqLen);
      if (size !== undefined && bytes.byteLength !== reqLen) {
        throw new SearchError('backend_error', `short read of ${key}: ${bytes.byteLength} of ${reqLen} bytes`);
      }
      this.stats.gets++;
      this.stats.bytes += bytes.byteLength;

      const out = new Map<number, Uint8Array>();
      for (let p = from; p <= to; p++) {
        const relStart = (p - from) * P;
        if (relStart >= bytes.byteLength) break;
        const relEnd = Math.min(bytes.byteLength, relStart + P);
        // Zero-copy subarray view directly into the fetched coalesced ArrayBuffer!
        const page = bytes.subarray(relStart, relEnd);
        out.set(p, page);
        const k = this.pageKey(key, p);
        const sk = this.sharedKey(k);
        this.o.shared?.set(sk, page, pinned);
        // Also populate local cache for gap pages so subsequent reads hit immediately.
        if (!requestedInRun.has(p)) {
          this.holdLocal(k, page, pinned);
        }
        this.putCacheApi(this.pageCacheUrl(key, p), page);
      }
      return out;
    } finally {
      for (const p of requestedInRun) {
        this.loading.delete(this.sharedKey(this.pageKey(key, p)));
      }
    }
  }
}
