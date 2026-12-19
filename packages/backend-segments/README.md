# @edge-search/segments

Immutable, content-addressed search segments on Cloudflare R2 and HTTP/CDN origins — scaling from tens of thousands to
100M+ documents with sub-millisecond warm queries, exact facets and sorts, strictly bounded memory under Cloudflare
Workers' 128 MB isolate cap, zero always-on search servers, and an optional **Zero-Worker browser/edge CDN client**.

> **Battle-tested in production**: `edge-search` powers **[VisaJobs.io](https://visajobs.io)** (**1.1M+ live H-1B
> jobs**, whose real production corpus and query workload drove Format v2 and our open, oracle-verified benchmark suite)
> and **[Vidsue](https://vidsue.com)'s clip search** (BM25 + Porter stemming + typo-tolerant transcript/clip search).
> [Watch the 40s 1080p60 launch film on Vidsue](https://vidsue.com/gallery/edge-search) (generated with Vidsue, zero AI
> hero shots).

Ships **Format v2** (recommended) alongside **Format v1** (fully preserved for backward compatibility), plus single-pass
columnar analytics rollups (`computeRollups`) and content-addressed compressed blob packs (`BlobPackWriter` /
`BlobPackReader`).

## Why Format v2?

- **Performance & exactness**: **`0.21–0.47 ms`** warm RAM queries and **`2.36 ms` p50 / `7.15 ms` p95** across a
  2,000-query Zipf(0.9) stream on 198,646 real job postings — **`9.5×–20×` faster** than Format v1 and **`100×–388×`
  faster** on warm queries vs live Cloudflare D1, with **`0.993` NDCG@10** (`0.996` unseen), **`0.0%` total & facet
  MAPE**, and **`100%` exact multi-key sorts**.
- **Dramatic cost savings**:
  - _Workers Paid ($5/mo) allowances_: Zero-Worker CDN (`openCdnSearchIndex`) serves **10M–100M queries/month with $0
    overage**; Worker-embedded Format v2 serves 540k–5M queries/month at **$0 incremental**.
  - _Zero-free-tier list prices (1.14M-doc scale)_: **`$0.0066–$0.010 / 1M` at 10M q/mo (`1,149×–1,740×` cheaper than
    D1)** and **`$0.0007–$0.0010 / 1M` at 100M q/mo (`>10,000×` cheaper than D1)** in Zero-Worker CDN mode; **`$0.397 /
1M`** embedded in an existing Worker (`29×–56×` cheaper than D1). _(Standalone Workers pay Cloudflare's irreducible
    **$0.30 / 1M** request fee — `$0.697 / 1M` at 10M/mo.)_
  - _Write & auxiliary DB savings_: **`~2,300×` fewer write ops** on churn (`3` R2 Class A ops vs `~7,000+` D1 rows
    written), **`512×` fewer R2 Class A PUTs** (`7.28×` compression) via `BlobPackWriter`, and **0 D1 ops** via
    `computeRollups` (`33.6 ms` over 198.6k docs).
- **Flexible & portable**: implements the standard `@edge-search/core` `SearchIndex` contract across **Cloudflare
  Workers**, **Node.js**, and **Browsers** with zero required runtime dependencies and hard-bounded memory (**`86.8 MB`
  peak** under `node --max-old-space-size=96`; `6.13 MB` in browsers at `95.16%` CDN PoP hit rate).

## Format v2 vs Format v1

| Capability                            | Format v1 (`SegmentsIndex`)        | **Format v2 (`SegmentsV2Index`)**                                                |
| ------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------- |
| Files per segment                     | ~12 objects + pointer + manifest   | **1–2 objects** (`.eseg` + `.docs`, or 1 inline `.eseg` for small deltas)        |
| Incremental churn (1.5k up / 500 del) | 32 R2 Class A ops                  | **3 R2 Class A ops** (inline delta + atomic manifest swap)                       |
| Postings & filters                    | Varint + bitmaps + trie ranges     | **BP128** + L0/L1 block-max skips + **Roaring bitmaps** + zone-skipped cols      |
| Facet storage                         | 1 column file per facet            | **Interleaved auto-packed lanes** (e.g. 6 facets in ~3 B/doc) + wide cols        |
| Sorting                               | Window-truncated (`sortScanLimit`) | **100% exact** (primary O(K) walk + `ord.<key>` permutation + primitive heap)    |
| Typo tolerance                        | Per-term dictionary lookups        | **Hot-Header SymSpell CSR + char-mask** (~0.2 ms warm, 0 extra R2 RTTs)          |
| `.docs` decompression                 | Web `DecompressionStream`          | **Pure-JS sync RFC 1951 `inflateRawSync`** + lazy per-doc decode (32-doc blocks) |
| CDN / Zero-Worker browser             | Worker-only                        | **`openCdnSearchIndex`** over canonical page-aligned 64/256 KiB chunks           |
| Storage (198.6k real jobs)            | 47.2 MB (238 B/doc)                | **40.9 MB (206 B/doc)** (4.3× smaller than D1)                                   |
| Zipf(0.9) warm wall / CPU p50         | 21.7 ms / 26.7 ms                  | **2.36 ms / 2.80 ms** (9.5×–20× faster)                                          |
| Oracle NDCG@10 (198.6k real)          | 0.278 (boost sign bug)             | **0.9933** (`0.9959` unseen adversarial, 0 filter violations, 0.0% facet MAPE)   |

## Quick start: Cloudflare Worker + R2 (Format v2)

```ts
import { r2StoreV2, SegmentsV2Index, SharedPageCacheV2 } from '@edge-search/segments';
import type { SearchSchema } from '@edge-search/core';

const schema: SearchSchema = {
  id: 'id',
  fields: { title: { weight: 6 }, company: { weight: 4 }, description: { weight: 1 } },
  filterable: ['state', 'remote'],
  facets: ['state', 'remote'],
  sortable: ['posted', 'salary'],
};

// One unified 32 MiB isolate-wide LRU for raw pages + decoded columns/bitmaps/doc blocks.
const shared = new SharedPageCacheV2(32 << 20);

export default {
  async fetch(req: Request, env: { INDEX: R2Bucket }, ctx: ExecutionContext) {
    const jobs = new SegmentsV2Index({
      store: r2StoreV2(env.INDEX),
      name: 'jobs',
      schema,
      primarySort: [{ field: 'posted', dir: 'desc' }],
      secondaryOrders: [[{ field: 'salary', dir: 'desc' }]],
      pages: { shared, cache: caches.default, waitUntil: (p) => ctx.waitUntil(p) },
    });
    const q = new URL(req.url).searchParams.get('q') ?? '';
    return Response.json(await jobs.search({ q, facets: ['state', 'remote'], limit: 25 }));
  },
};
```

You can also import Format v2 directly from the `@edge-search/segments/v2` subpath.

## Quick start: Zero-Worker Browser / Edge CDN Client

Host your immutable `<prefix>/seg/*` objects behind an R2 Custom Domain (with `Cache-Control: public, max-age=31536000, immutable`, set automatically by `r2StoreV2` / `SegmentBuilderV2`) and query directly from the browser or an edge runtime with **zero Worker invocations per interactive search**:

```ts
import { openCdnSearchIndex } from '@edge-search/segments';

const jobs = openCdnSearchIndex('https://cdn.example.com/search', schema, {
  name: 'jobs',
  chunkSize: 64 << 10, // canonical 64 KiB (or 256 KiB) CDN-aligned Range chunks
  sharedCacheBytes: 16 << 20,
});

const res = await jobs.search({
  q: 'software engineer',
  filters: { state: 'CA' },
  facets: ['state', 'remote'],
  sort: [{ field: 'posted', dir: 'desc' }],
});
```

Measured across 50 cold browser sessions on 198,646 real job postings, canonical aligned chunks achieve **95.16% CDN PoP hit rate** with **6.13 MB** browser memory.

### Security & Data Exposure (Zero-Worker CDN vs. Worker-Embedded)

> **Zero-Worker CDN (`openCdnSearchIndex` / `httpChunkStore`) exposes the entire public index to clients**: every
> indexed token, dictionary term, filter/facet/sort/geo column (`.eseg`), and every stored document field (`.docs`) is
> publicly downloadable over HTTP Range requests.
>
> - **Never index private, multi-tenant, PII, or internal fields** in a public CDN segment.
> - **Bulk scrapers can fetch the entire public catalog directly** without passing through Worker rate limits or
>   API-key gates.
> - **No R2 credentials, Worker secrets, or unindexed objects** in separate private buckets are exposed.
>
> **When data is private, authenticated, or scrape-sensitive**: run **`SegmentsV2Index` Worker-Embedded** over a
> **private R2 binding** (`r2StoreV2(env.INDEX)` with no public custom domain), keeping all index bytes strictly
> server-side behind your Worker's auth, WAF, and bot policy.

## Offline builds & CLI (`es-segments`)

Build, inspect, compact, and garbage-collect segments from Node (local directory or Worker HTTP store):

```sh
# Format v2 offline build + maintenance
es-segments build   --format v2 --schema schema.json --name jobs --input jobs.ndjson.gz --target ./index \
  --primary-sort posted:desc --secondary-order salary:desc
es-segments info    --format v2 --schema schema.json --name jobs --target ./index
es-segments compact --format v2 --schema schema.json --name jobs --target ./index --all
es-segments gc      --format v2 --schema schema.json --name jobs --target ./index --grace-ms 3600000

# Format v1 (default for backward compatibility)
es-segments build --schema schema.json --name jobs --input jobs.ndjson.gz --target ./index
es-segments build --schema schema.json --name jobs --input jobs.ndjson.gz \
  --target https://search.example.com/v1/indexes/jobs/store
es-segments compact | merge --all | gc | info …
```

## Memory budgeting (`SharedPageCacheV2`)

`SharedPageCacheV2(maxBytes)` enforces a single unified byte cap across both raw `ArrayBuffer` pages and decoded in-memory views (`col_facets`, `col_sort.*`, `col_geo`, `ord.*`, `RoaringBitmap` filter masks, contiguous hot postings, and lazy `LazyDocBlock`s):

- `bytes = retainedBytes + decodedBytes <= maxBytes` is strictly enforced by an O(1) doubly-linked LRU.
- Pinned Hot Headers are protected from eviction by oversized unpinned entries.
- A query's synchronous kernel phase reads only resident pages. Ranges it finds missing (evicted under a small per-query `pages.budget`, or blocks of very large postings that were not prefetched) are fetched and the phase is re-run, up to 2 times; a query that still misses fails with `SearchError('too_large')` instead of returning results with missing postings, columns or tombstones. Raise `pages.budget` if that happens.
- Verified on 198,646 real job postings under `node --max-old-space-size=96`: **26.3 MB V8 heap + 60.4 MB ArrayBuffers = 86.8 MB peak** (well under Workers' 128 MB isolate limit).

## Columnar rollups (`computeRollups`)

Compute exact 1D/ND group-by counts, distinct cardinalities, and rolling time-window histograms (`1d`, `7d`, `30d`) in one linear pass over Format v2 packed facet and sortable columns — zero database queries or write triggers:

```ts
import { computeRollups, rollupViewFromEseg } from '@edge-search/segments';

const view = rollupViewFromEseg(esegBytes);
const rollups = computeRollups(view, {
  groups: [
    { name: 'by_state', fields: ['state'] },
    { name: 'by_state_cat', fields: ['state', 'category'], distinct: 'company', topK: 500 },
  ],
  timeBuckets: [{ name: 'recent_posts', field: 'posted', now: Date.now() / 86_400_000, windows: [1, 7, 30] }],
});
```

Measured over 198,646 real job postings: **33.6 ms** for 1D + 2D (`1,167` groups) + rolling time windows with 0 D1 ops.

## Compressed Blob Packs (`BlobPackWriter` / `BlobPackReader`)

Pack batches of variable-size auxiliary payloads (HTML descriptions, full JSON records, attachments) into 32–128-item `deflate-raw` blocks inside one immutable content-addressed `EBPK1` object — cutting R2 Class A write ops by 50×–500× while serving single-blob reads in 1 aligned Range GET:

```ts
import { BlobPackReader, BlobPackWriter, PageReaderV2, r2StoreV2 } from '@edge-search/segments';

const store = r2StoreV2(env.INDEX);
const writer = new BlobPackWriter({ store, prefix: 'jobs/blobs', blockSize: 64 });
writer.add('job-1', htmlDescription);
const { pointers } = await writer.commit(); // 1 R2 Class A PUT per pack!

const reader = new BlobPackReader({ pages: new PageReaderV2(store, { shared }) });
const html = await reader.getTextByPointer(pointers.get('job-1')!); // 1 Range GET, 0 directory RTTs
```

Measured on 512 real job HTML descriptions: **7.28× compression**, **512× fewer R2 Class A PUTs (1 PUT)**, 1 Range GET of 2.8 KB, 100% byte-exact.

## Incremental writes, compaction & GC

- `await index.upsert(docs)` / `await index.upsertChanged(docs)` / `await index.remove(ids)` append a compact inline delta segment (2 R2 PUTs for small deltas; 3 Class A ops total including tombstone/manifest swap).
- `await index.compact()` merges segments according to the tiered compaction policy (`{ forceAll: true }` compacts to 1 clean base segment).
- `await index.gc()` removes unreferenced segment objects after the safety grace window.

## Worker integration & Format v1

The search Worker (`@edge-search/worker`) serves Format v2 via `backend: 'segments-v2'` (or `backend: 'segments'` with `segments: { version: 2 }`) and keeps Format v1 (`backend: 'segments'`, `SegmentsIndex`, `r2Store`, `SharedPageCache`) 100% intact.

Docs: [design](../../DESIGN.md) · [Format v1 design](../../docs/segments-design.md) · [benchmarks](../../docs/benchmarks.md#segments-v2-vs-d1-and-segments-v1-198646-real-job-postings) · [cost guide](../../docs/costs.md#segments-format-v2-r2--cdn) · [scaling guide](../../docs/scaling.md) · [limitations](../../docs/limitations.md#segments).
