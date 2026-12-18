/**
 * Page-aligned ranged reads with bounded memory.
 *
 * Every read of segment data goes through a {@link PageReader}: byte ranges are mapped to fixed-size pages (64 KiB by
 * default), missing pages are fetched with ranged GETs (adjacent missing pages coalesced into one GET of at most
 * `maxGet` bytes), and the pages a query holds are capped by `budget` (least recently used pages are dropped first).
 * Segment objects are immutable, so pages can also be served from an isolate-wide LRU ({@link SharedPageCache}) and
 * from the Workers Cache API without ever going stale.
 *
 * @module
 */
import { SearchError } from '@edge-search/core';
import type { SegmentStore } from './store.js';

/** The Workers Cache API surface used (`caches.default`). */
export interface CacheLike {
  match(request: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | undefined>;
  put(request: string, response: Response): Promise<void>;
}

/** An isolate-wide LRU of immutable pages, shared by queries (bounded by `maxBytes`). */
export class SharedPageCache {
  private readonly map = new Map<string, Uint8Array>();
  bytes = 0;
  constructor(readonly maxBytes = 16 << 20) {}

  get(k: string): Uint8Array | undefined {
    const v = this.map.get(k);
    if (v) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }

  set(k: string, v: Uint8Array): void {
    if (v.length > this.maxBytes / 4) return;
    const old = this.map.get(k);
    if (old) {
      this.bytes -= old.length;
      this.map.delete(k);
    }
    this.map.set(k, v);
    this.bytes += v.length;
    for (const [key, val] of this.map) {
      if (this.bytes <= this.maxBytes) break;
      this.map.delete(key);
      this.bytes -= val.length;
    }
  }

  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }
}

export interface PageReaderOptions {
  /** Page size in bytes (default 64 KiB). Changing it changes the Cache API keys. */
  pageSize?: number;
  /** Bytes of pages one query may hold at once (default 16 MiB). */
  budget?: number;
  /** Largest single ranged GET when coalescing adjacent pages (default 1 MiB). */
  maxGet?: number;
  /** Isolate-wide page LRU. */
  shared?: SharedPageCache;
  /** Workers Cache API (`caches.default`): pages survive isolate restarts within a colo. */
  cache?: CacheLike;
  /** Distinguishes indexes / buckets in cache keys (default ''). */
  namespace?: string;
  /** Lets Cache API writes finish after the response (`ctx.waitUntil`). */
  waitUntil?: (p: Promise<unknown>) => void;
}

export interface PageStats {
  /** Ranged GETs sent to the store (R2 Class B operations). */
  gets: number;
  /** Bytes fetched from the store. */
  bytes: number;
  /** Pages found in this query's own pages. */
  hits: number;
  /** Pages found in the isolate-wide LRU. */
  sharedHits: number;
  /** Pages found in the Cache API. */
  cacheHits: number;
  /** Bytes of pages held right now / at most. */
  held: number;
  peakHeld: number;
  /** Bytes of decoded structures registered with {@link PageReader.track} right now / at most. */
  decoded: number;
  peakDecoded: number;
}

/** Bounded, page-cached ranged reader for one query or one write operation. */
export class PageReader {
  readonly pageSize: number;
  readonly budget: number;
  /** Bytes a sequential posting walk reads ahead (set per query from the number of open term cursors). */
  readahead: number;
  private readonly maxGet: number;
  private readonly pages = new Map<string, Uint8Array>();
  private readonly loading = new Map<string, Promise<Uint8Array>>();
  readonly stats: PageStats = {
    gets: 0,
    bytes: 0,
    hits: 0,
    sharedHits: 0,
    cacheHits: 0,
    held: 0,
    peakHeld: 0,
    decoded: 0,
    peakDecoded: 0,
  };

  constructor(
    private readonly store: SegmentStore,
    private readonly sizeOf: (key: string) => number,
    private readonly o: PageReaderOptions = {},
  ) {
    this.pageSize = o.pageSize ?? 64 << 10;
    this.budget = Math.max(this.pageSize * 4, o.budget ?? 16 << 20);
    this.maxGet = Math.max(this.pageSize, o.maxGet ?? 1 << 20);
    this.readahead = this.pageSize;
  }

  /** Records `delta` bytes of decoded data held (negative to release), for the memory bound. */
  track(delta: number): void {
    this.stats.decoded += delta;
    if (this.stats.decoded > this.stats.peakDecoded) this.stats.peakDecoded = this.stats.decoded;
  }

  /** Bytes `[start, end)` of an object. The result is a copy when it spans pages, else a view of one page. */
  async read(key: string, start: number, end: number): Promise<Uint8Array> {
    const size = this.sizeOf(key);
    if (start < 0 || end > size || start > end)
      throw new SearchError('backend_error', `read [${start}, ${end}) outside ${key} (${size} bytes)`);
    if (end - start > this.budget / 2)
      throw new SearchError('too_large', `read of ${end - start} bytes exceeds half the page budget`);
    if (start === end) return new Uint8Array(0);
    const P = this.pageSize;
    const first = Math.floor(start / P);
    const last = Math.floor((end - 1) / P);
    const nums: number[] = [];
    for (let p = first; p <= last; p++) nums.push(p);
    const got = await this.ensure(key, nums);
    if (first === last) return got.get(first)!.subarray(start - first * P, end - first * P);
    const out = new Uint8Array(end - start);
    for (let p = first; p <= last; p++) {
      const page = got.get(p)!;
      const from = Math.max(start, p * P);
      const to = Math.min(end, (p + 1) * P);
      out.set(page.subarray(from - p * P, to - p * P), from - start);
    }
    return out;
  }

  /**
   * Bytes `[start, end)` with one exact ranged GET (no page alignment) — for scattered small reads such as stored
   * blocks, where a whole page would mostly be wasted. Cached under the exact range.
   */
  async readExact(key: string, start: number, end: number): Promise<Uint8Array> {
    if (end - start > this.budget / 2)
      throw new SearchError('too_large', `read of ${end - start} bytes exceeds the budget`);
    const k = `${key}@${start}-${end}`;
    const mine = this.pages.get(k);
    if (mine) {
      this.stats.hits++;
      return mine;
    }
    const shared = this.o.shared?.get(this.sharedKey(k));
    if (shared) {
      this.stats.sharedHits++;
      this.hold(k, shared);
      return shared;
    }
    const url = `${this.cacheUrl(key, 0)}&r=${start}-${end}`;
    if (this.o.cache) {
      try {
        const r = await this.o.cache.match(url);
        if (r) {
          const b = new Uint8Array(await r.arrayBuffer());
          this.stats.cacheHits++;
          this.hold(k, b);
          this.o.shared?.set(this.sharedKey(k), b);
          return b;
        }
      } catch {
        // cache miss
      }
    }
    const b = await this.store.read(key, start, end - start);
    // Like page reads: never cache (or decode) a truncated range as if it were the real bytes.
    if (b.length !== end - start)
      throw new SearchError('backend_error', `short read of ${key}: ${b.length} of ${end - start} bytes`);
    this.stats.gets++;
    this.stats.bytes += b.length;
    this.hold(k, b);
    this.evict(new Set([k]));
    this.o.shared?.set(this.sharedKey(k), b);
    if (this.o.cache) {
      const put = this.o.cache
        .put(url, new Response(b as BodyInit, { headers: { 'cache-control': 'public, max-age=31536000, immutable' } }))
        .catch(() => undefined);
      if (this.o.waitUntil) this.o.waitUntil(put);
    }
    return b;
  }

  /** Fetches pages ahead of use (no-op for pages already held). */
  async prefetch(key: string, start: number, end: number): Promise<void> {
    const size = this.sizeOf(key);
    end = Math.min(end, size, start + Math.floor(this.budget / 4));
    if (end <= start) return;
    const nums: number[] = [];
    for (let p = Math.floor(start / this.pageSize); p <= Math.floor((end - 1) / this.pageSize); p++) nums.push(p);
    await this.ensure(key, nums);
  }

  private hold(k: string, v: Uint8Array): void {
    if (this.pages.has(k)) return;
    this.pages.set(k, v);
    this.stats.held += v.length;
    if (this.stats.held > this.stats.peakHeld) this.stats.peakHeld = this.stats.held;
  }

  /** Drops least recently used pages beyond the budget, keeping `keep`. */
  private evict(keep: ReadonlySet<string>): void {
    if (this.stats.held <= this.budget) return;
    for (const [k, v] of this.pages) {
      if (this.stats.held <= this.budget) break;
      if (keep.has(k)) continue;
      this.pages.delete(k);
      this.stats.held -= v.length;
    }
  }

  private cacheUrl(key: string, p: number): string {
    return `https://edge-search.segments/${encodeURIComponent(this.o.namespace ?? '')}/${key
      .split('/')
      .map(encodeURIComponent)
      .join('/')}?p=${p}&s=${this.pageSize}`;
  }

  /** Makes pages held and returns them (callers use the returned pages: a concurrent read may evict them). */
  private async ensure(key: string, nums: number[]): Promise<Map<number, Uint8Array>> {
    const keep = new Set(nums.map((p) => `${key}#${p}`));
    const got = new Map<number, Uint8Array>();
    const pending = new Map<number, Promise<Uint8Array>>();
    let missing: number[] = [];
    for (const p of nums) {
      const k = `${key}#${p}`;
      const mine = this.pages.get(k);
      if (mine) {
        // refresh the LRU position
        this.pages.delete(k);
        this.pages.set(k, mine);
        this.stats.hits++;
        got.set(p, mine);
        continue;
      }
      const shared = this.o.shared?.get(this.sharedKey(k));
      if (shared) {
        this.stats.sharedHits++;
        this.hold(k, shared);
        got.set(p, shared);
        continue;
      }
      const inflight = this.loading.get(k);
      if (inflight) pending.set(p, inflight);
      else missing.push(p);
    }
    // Register every missing page as in flight before any await, so concurrent readers share one fetch.
    const settle = new Map<number, { resolve: (b: Uint8Array) => void; reject: (e: unknown) => void }>();
    for (const p of missing) {
      const k = `${key}#${p}`;
      const pr = new Promise<Uint8Array>((resolve, reject) => settle.set(p, { resolve, reject }));
      pr.catch(() => undefined);
      this.loading.set(k, pr);
      pending.set(p, pr);
    }
    try {
      if (missing.length && this.o.cache) {
        const found = await Promise.all(
          missing.map(async (p) => {
            try {
              const r = await this.o.cache!.match(this.cacheUrl(key, p));
              return r ? new Uint8Array(await r.arrayBuffer()) : null;
            } catch {
              return null;
            }
          }),
        );
        const still: number[] = [];
        missing.forEach((p, i) => {
          const b = found[i];
          if (b) {
            this.stats.cacheHits++;
            this.o.shared?.set(this.sharedKey(`${key}#${p}`), b);
            this.loading.delete(`${key}#${p}`);
            settle.get(p)!.resolve(b);
          } else still.push(p);
        });
        missing = still;
      }
      // Coalesce runs of adjacent missing pages into GETs of at most maxGet bytes.
      const perGet = Math.max(1, Math.floor(this.maxGet / this.pageSize));
      const size = this.sizeOf(key);
      const runs: Promise<void>[] = [];
      let i = 0;
      while (i < missing.length) {
        let j = i;
        while (j + 1 < missing.length && missing[j + 1] === missing[j]! + 1 && j + 1 - i < perGet) j++;
        const from = missing[i]!;
        const to = missing[j]!;
        runs.push(
          this.fetchRun(key, from, to, size).then(
            (pages) => pages.forEach((b, x) => settle.get(from + x)!.resolve(b)),
            (e: unknown) => {
              for (let p = from; p <= to; p++) settle.get(p)!.reject(e);
            },
          ),
        );
        i = j + 1;
      }
      await Promise.all(runs);
    } catch (e) {
      for (const s2 of settle.values()) s2.reject(e);
    }
    if (pending.size) {
      const ps = [...pending];
      const pagesGot = await Promise.all(ps.map(([, pr]) => pr));
      ps.forEach(([p], n) => {
        this.hold(`${key}#${p}`, pagesGot[n]!);
        got.set(p, pagesGot[n]!);
      });
    }
    this.evict(keep);
    return got;
  }

  private sharedKey(k: string): string {
    return `${this.o.namespace ?? ''}|${k}|${this.pageSize}`;
  }

  private async fetchRun(key: string, from: number, to: number, size: number): Promise<Uint8Array[]> {
    const P = this.pageSize;
    const start = from * P;
    const end = Math.min(size, (to + 1) * P);
    try {
      const bytes = await this.store.read(key, start, end - start);
      if (bytes.length !== end - start)
        throw new SearchError('backend_error', `short read of ${key}: ${bytes.length} of ${end - start} bytes`);
      this.stats.gets++;
      this.stats.bytes += bytes.length;
      const pages: Uint8Array[] = [];
      for (let p = from; p <= to; p++) {
        const page = bytes.slice((p - from) * P, Math.min(bytes.length, (p - from + 1) * P));
        pages.push(page);
        this.o.shared?.set(this.sharedKey(`${key}#${p}`), page);
        if (this.o.cache) {
          const put = this.o.cache
            .put(
              this.cacheUrl(key, p),
              new Response(page, { headers: { 'cache-control': 'public, max-age=31536000, immutable' } }),
            )
            .catch(() => undefined);
          if (this.o.waitUntil) this.o.waitUntil(put);
        }
      }
      return pages;
    } finally {
      for (let p = from; p <= to; p++) this.loading.delete(`${key}#${p}`);
    }
  }
}
