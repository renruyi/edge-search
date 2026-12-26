/**
 * Zero-Worker Browser / Edge CDN Search Client (`openCdnSearchIndex`).
 *
 * Connects directly to content-addressed immutable Format v2 segments hosted on an R2 Custom Domain (or any
 * static HTTP/CDN origin supporting `Range` or aligned chunk GETs with `Cache-Control: immutable`).
 *
 * Interactive browser queries incur **ZERO Cloudflare Worker invocations** and **ZERO R2 egress fees** —
 * only rare Cloudflare CDN PoP cache-fill Class B reads on cold chunks!
 *
 * @module
 */
import type { Doc, SearchSchema } from '@edge-search/core';
import { EngineCacheV2 } from './engine.js';
import { SegmentsV2Index, type SegmentsV2IndexOptions } from './index.js';
import { httpChunkStore, SharedPageCacheV2, type HttpChunkStoreOptions, type PageReaderV2Options } from './store.js';

export interface CdnClientOptions<D extends Doc = Doc>
  extends
    HttpChunkStoreOptions,
    Pick<
      SegmentsV2IndexOptions<D>,
      | 'documents'
      | 'manifestTtlMs'
      | 'countLimit'
      | 'facetWindow'
      | 'maxPrefixExpansions'
      | 'minPrefixLength'
      | 'kernel'
      | 'sharedCacheBytes'
      | 'engineCache'
    > {
  /** Logical index name (default `'index'`). */
  name?: string;
  /** Path prefix under `baseUrl` where `<prefix>/CURRENT` and `<prefix>/seg/...` live (default `name`). */
  prefix?: string;
  /** Page reader options (defaults tuned for browser/CDN: 64 KiB pages, 64 KiB coalesce gap, 32 MiB LRU). */
  pages?: PageReaderV2Options;
}

/**
 * Opens a read-only Zero-Worker `SegmentsV2Index` backed by an R2 Custom Domain / HTTP CDN origin.
 *
 * Example:
 * ```ts
 * const jobs = openCdnSearchIndex('https://cdn.example.com/search', JOBS_SCHEMA, { name: 'jobs' });
 * const res = await jobs.search({ q: 'software engineer', filters: { state: 'CA' }, facets: ['state', 'remote'] });
 * ```
 */
export function openCdnSearchIndex<D extends Doc = Doc>(
  baseUrl: string,
  schema: SearchSchema<D>,
  options: CdnClientOptions<D> = {},
): SegmentsV2Index<D> {
  const name = options.name ?? 'index';
  const prefix = options.prefix ?? name;
  const store = httpChunkStore(baseUrl, {
    fetch: options.fetch,
    headers: options.headers,
    smallHeaders: options.smallHeaders,
    mode: options.mode,
    urlBuilder: options.urlBuilder,
    isCdnHit: options.isCdnHit,
    instrumentation: options.instrumentation,
  });

  const shared =
    options.pages?.shared ??
    (options.sharedCacheBytes === 0 ? undefined : new SharedPageCacheV2(options.sharedCacheBytes ?? 32 << 20));
  const engineCache = options.engineCache ?? new EngineCacheV2();

  return new SegmentsV2Index<D>({
    store,
    name,
    schema,
    documents: options.documents,
    prefix,
    pages: {
      pageSize: 64 << 10,
      coalesceGap: 64 << 10,
      maxGet: 1 << 20,
      ...options.pages,
      shared,
      namespace: options.pages?.namespace ?? `${baseUrl}/${prefix}`,
    },
    engineCache,
    manifestTtlMs: options.manifestTtlMs ?? 60_000,
    countLimit: options.countLimit,
    facetWindow: options.facetWindow,
    maxPrefixExpansions: options.maxPrefixExpansions,
    minPrefixLength: options.minPrefixLength,
    kernel: options.kernel,
  });
}
