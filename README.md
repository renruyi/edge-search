# edge-search

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6.svg)](packages/core)
[![Zero Required Deps](https://img.shields.io/badge/deps-0%20required-10b981.svg)](packages/core/package.json)

**[Live 1.17M Demo](https://edgesearch.dev)** · **[1.28M Browser Demo](https://tmdb-php.survos.com/browser?q=matrix)** · **[Quick Start](#quick-start)** · **[Benchmarks](#benchmarks-198646-real-visajobs-docs)** · **[Docs](docs/api.md)** · **[EdgeSearch Cloud](https://edgesearch.dev/pricing)**

A serverless full-text search engine in TypeScript (MIT) for **Cloudflare Workers**, **Node.js**, and **Browsers** that scales from 1,000 to 100M+ documents without 24/7 RAM search servers.

Instead of pinning an entire index in memory, `@edge-search/segments` (**Format v2 `.eseg`**) writes compact immutable binary segments (`206 B/doc`) to **Cloudflare R2**, **private S3-compatible buckets** (AWS S3, Hetzner, Ceph, MinIO), or any **HTTP-Range CDN**, and executes queries via exact **HTTP byte-range reads** inside stateless 128 MiB V8 isolates, Node.js, or browsers (`86.8 MiB` peak memory on 198,646 real job postings).

```text
Legacy RAM Search:   24/7 32–160 GB RAM Nodes + JVM GC + Egress      → ~$890–$1,410/mo

edge-search (v2):    Query → Stateless 128 MiB V8 Isolate / Node / Browser
                               ├─ Warm (in-isolate LRU / Cache API)  → 2.36–5.49 ms p50
                               └─ Cold (HTTP Byte-Range GET, few KB) → Immutable .eseg on R2 / S3 / CDN
                                                                       [Header | TypoVocabV2 | ids_filter Bloom | Postings | Columnar Facets/Sort/Geo]
```

## Built with edge-search

- **[Survos TMDB Browser Search](https://tmdb-php.survos.com/browser?q=matrix)** (by [@tacman](https://github.com/tacman)) — searches **1.28M TMDB movies directly in the browser** with no search server, reading a single 0.45 GB `.eseg` segment from public R2 via HTTP byte-range requests (~0.4s per query).
- **[VisaJobs.io](https://visajobs.io)** — 1.1M+ live H-1B visa-sponsored US jobs; its real corpus and query stream drove Format v2 `.eseg` and the open [benchmark suite](bench/visajobs/README.md).
- **[EdgeSearch Cloud](https://edgesearch.dev)** — managed serverless Elasticsearch 8.15 + Algolia v1 REST + AI vector search.
- **[Vidsue](https://vidsue.com)** — BM25 + Porter stemming + typo-tolerant video transcript and clip search.

Built something with `edge-search`? [Open an issue](https://github.com/renruyi/edge-search/issues/new) (or PR) and we'll add it here.

## Why edge-search?

- **Exact, fast reads without 24/7 RAM servers:** `2.36 ms` local p50 (`5.49 ms` CF-calibrated p50) across a 2,000-query Zipf(0.9) stream on 198,646 real job postings, verified against a brute-force reference (`0.993` NDCG@10, `0.0%` exact total & facet error, `100%` exact multi-key sorts, `0` filter violations).
- **Pre-built typo search (`TypoVocabV2`):** Typo tolerance (including cross-first-letter) + "did you mean" without scanning large in-memory FSTs or hitting JVM GC pauses.
- **Strictly bounded memory & zero required deps:** Pure TypeScript, zero required runtime dependencies (opt-in 2 KB `stemmer` for Porter stemming), `86.8 MiB` peak isolate memory under `--max-old-space-size=96` (`6.13 MiB` in browser CDN mode).
- **One `SearchIndex` API from 1k to 100M+ docs:** Start in-memory, run transactional SQLite/D1/DO FTS5, or scale to immutable R2 Format v2 `.eseg` segments — including BM25 field weights, filters, exact facets, multi-key sorts, geo radius + `_distance`, synonyms, prefix typeahead, highlights, CJK/Thai segmentation, cursors, columnar rollups, and hybrid vector RRF.

## Quick start

### 1. Format v2 `.eseg` on Private Cloudflare R2 (Recommended for 50k–100M+ docs)

```sh
npm install @edge-search/segments @edge-search/core
```

```ts
import type { SearchSchema } from '@edge-search/core';
import { r2StoreV2, SegmentsV2Index, SharedPageCacheV2 } from '@edge-search/segments';

type Job = { id: string; title: string; company: string; description: string; state: string; salary_max: number };

const schema: SearchSchema<Job> = {
  id: 'id',
  fields: { title: { weight: 6 }, company: { weight: 4 }, description: { weight: 1 } },
  filterable: ['state', 'company'],
  facets: ['state'],
  sortable: ['salary_max'],
};

const shared = new SharedPageCacheV2(32 << 20); // unified 32 MiB LRU (pages + decoded columns/blocks)

export default {
  async fetch(req: Request, env: { INDEX: R2Bucket }, ctx: ExecutionContext) {
    const jobs = new SegmentsV2Index<Job>({
      store: r2StoreV2(env.INDEX),
      name: 'jobs',
      schema,
      pages: { shared, cache: caches.default, waitUntil: (p) => ctx.waitUntil(p) },
    });
    const q = new URL(req.url).searchParams.get('q') ?? '';
    return Response.json(
      await jobs.search({
        q,
        filters: { state: 'CA', salary_max: { gte: 120000 } },
        facets: ['state'],
        highlight: true,
      }),
    );
  },
};
```

```jsonc
// SearchResult response
{
  "hits": [
    {
      "id": "j-41",
      "score": 7.21,
      "doc": { "title": "Senior Data Engineer" },
      "highlights": { "title": "Senior <mark>Data</mark> Engineer" },
    },
  ],
  "facets": { "state": { "CA": 412, "NY": 301 } },
  "total": 1874,
  "totalExact": true,
  "facetsExact": true,
  "page": 1,
  "pages": 94,
  "limit": 20,
  "cursor": "c1.eyJr…",
  "took": 3.4,
  "version": "1750",
  "suggestion": "registered nurse",
}
```

### 2. Zero-Worker Browser CDN or Private S3-Compatible Buckets

```ts
import { openCdnSearchIndex, s3FetchV2 } from '@edge-search/segments';

// Public catalog directly from Browser / CDN (0 Worker invocations):
const jobs = openCdnSearchIndex('https://cdn.example.com/search', schema, { name: 'jobs' });
const res = await jobs.search({ q: 'software engineer', filters: { state: 'CA' }, facets: ['state'] });

// Private AWS S3 / Hetzner / Ceph / MinIO / R2 S3 API from a server (zero deps, Web Crypto SigV4):
const privateArchive = openCdnSearchIndex('https://my-bucket.fsn1.your-objectstorage.com', schema, {
  name: 'jobs',
  fetch: s3FetchV2({
    region: 'fsn1',
    accessKeyId: process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
  }),
});
```

> **Security & Data Exposure (Public CDN vs. Private R2 / S3):** `openCdnSearchIndex` without authentication fetches `.eseg` and `.docs` chunks from a public CDN — meaning **the entire published index is publicly readable** and bulk scraping bypasses Worker rate limits. Never index private, multi-tenant, or PII fields into a public CDN segment. For private, authenticated, or scrape-sensitive data, run **`SegmentsV2Index` Worker-Embedded** against a private R2 binding (`r2StoreV2(env.INDEX)`), or sign server-side reads with `s3FetchV2` against a private S3-compatible bucket (keep credentials server-side).

### 3. DuckDB / External Store Full-Text Sidecar (Zero Duplicate Text Storage)

Already keeping long document text in **DuckDB**, **Parquet**, **Postgres**, or **S3**? Store only `'id'` in `schema.stored` so `.eseg` stays a tiny inverted/facet/sort sidecar (no duplicate gigabytes of text), and supply full text on demand via `documents` (supported on both `SegmentsV2Index` and `openCdnSearchIndex`):

```ts
import { SegmentsV2Index } from '@edge-search/segments';

const archive = new SegmentsV2Index({
  store, // R2, S3, local fsStoreV2, or HTTP CDN
  name: 'newspapers',
  schema: { ...schema, stored: ['id'] },
  documents: {
    // Batched once per query with distinct hit/candidate IDs (DuckDB, SQLite, Postgres, S3, etc.)
    get: async (ids) => new Map((await fetchArticlesFromDuckDB(ids)).map((row) => [String(row.id), row])),
  },
});

// Phrase matching, highlights, and hit.doc hydrate seamlessly from DuckDB
const res = await archive.search({ q: '"railroad strike"', facets: ['year'], highlight: true });
```

### 4. Secondary Backends (Small Catalogs or Immediate SQLite Writes)

- **In-memory + R2 snapshot (`≤ ~50k docs`):** `npm install @edge-search/memory @edge-search/core` → `openMemoryIndex({ version, store: env.BUCKET, load: loadAllDocs, waitUntil: (p) => ctx.waitUntil(p) }, 'catalog', schema)`.
- **Transactional SQLite / Cloudflare D1 / Durable Objects (`immediate writes, ≤ 1–3M/shard`):** `npm install @edge-search/sqlite @edge-search/core` → `new SqliteIndex({ driver: d1Driver(env.DB), name: 'jobs', schema })`.
- **Full search Worker service:** Deploy [`@edge-search/worker`](docs/worker.md) (supporting `segments-v2`, `memory`, `d1`, and `durable-object`) and call it over a service binding. More examples in [examples/](examples).

## MIT Open Source vs. EdgeSearch Cloud

| Layer                                                    | What's Included                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@edge-search/*` (MIT — this repo)**                   | Core search engine (`SearchIndex` contract), immutable **Format v2 `.eseg`** engine & offline CLI, `TypoVocabV2` fuzzy search, `ids_filter` Bloom filters, private R2 Worker backend, Zero-Worker Browser CDN client, zero-dep Web Crypto SigV4 (`s3FetchV2`), external `documents` hydration (DuckDB/SQL/S3), SQLite/D1/DO FTS5, in-memory snapshots, hybrid keyword+vector RRF, columnar rollups, `BlobPack`, deployable `@edge-search/worker`, and the [VisaJobs benchmark harness](bench/visajobs/README.md).                                                                                                |
| **[EdgeSearch Cloud](https://edgesearch.dev) (Managed)** | Commercial service built on `@edge-search/*` adding drop-in **Elasticsearch 8.15.0** (75/75 live differential tests) & **Algolia v1 REST** (InstantSearch UI) protocol layers, per-account **AES-256-GCM** encryption, Elasticsearch RBAC (DLS/FLS), parallel Rust `/_bulk` ingestion, hosted Remote MCP (`https://edgesearch.dev/mcp`), and a built-in **50-Query Cutover Proof Card** for Elastic/OpenSearch/Algolia migrations. Flat `$0` Free (no card) · `$29/mo` Starter (10M queries, 25 GiB) · `$99/mo` Growth (40M queries, 150 GiB) → **[Try free with GitHub login](https://edgesearch.dev/signup)**. |

Connect AI coding agents (Claude Code, Cursor, Codex, Windsurf) via EdgeSearch Cloud's hosted Streamable HTTP MCP server (`claude mcp add --transport http edgesearch https://edgesearch.dev/mcp` — see [edgesearch.dev/mcp-server](https://edgesearch.dev/mcp-server)).

## Packages & Which Backend?

| Package                                              | Backend / Role                                     | Sweet Spot                                  | Typical Latency                                         |
| ---------------------------------------------------- | -------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------- |
| [`@edge-search/segments`](packages/backend-segments) | **Format v2 `.eseg`** (Private R2 Worker)          | 50k–100M+ docs, lowest TCO, private data    | `2.4–5.5 ms` warm / `~230 ms` strict empty-isolate cold |
| [`@edge-search/segments`](packages/backend-segments) | **Format v2 `.eseg`** (Zero-Worker CDN)            | 50k–100M+ docs, public catalogs in browser  | CDN PoP RTT (`95.16%` PoP hit rate)                     |
| [`@edge-search/memory`](packages/backend-memory)     | In-memory + versioned gzip snapshot in R2          | `≤ ~50k` docs (`≤ ~5 MB` gzipped)           | `1–10 ms` after isolate load                            |
| [`@edge-search/sqlite`](packages/backend-sqlite)     | FTS5 on D1 / Durable Object SQLite / `node:sqlite` | `≤ 1–3M`/shard needing immediate writes     | tens of ms (scales with rows read)                      |
| [`@edge-search/sharded`](packages/backend-sharded)   | Scatter-gather over N SQLite shards                | 3M–100M docs on SQLite                      | slowest shard                                           |
| [`@edge-search/hybrid`](packages/hybrid)             | Hybrid BM25 + vector search (RRF)                  | Vectorize, Workers AI, or custom embeddings | keyword + vector merge                                  |
| [`@edge-search/worker`](packages/worker)             | Deployable search Worker + Queues ingest + cron    | Turnkey Worker microservice                 | same as chosen backend                                  |
| [`@edge-search/core`](packages/core)                 | Types, analyzer, parser, filters, cursors, tests   | Shared contract across all backends         | —                                                       |

`@edge-search/segments` also includes `computeRollups` / `computeMultiSegmentRollups` (columnar 1D/ND group-by & rolling time-window analytics with 0 DB ops) and `BlobPackWriter` / `BlobPackReader` (compressed content-addressed blob packs). See [docs/scaling.md](docs/scaling.md) and [docs/costs.md](docs/costs.md).

## Benchmarks (198,646 Real VisaJobs Docs)

All measurements use the frozen SHA256-verified [VisaJobs.io](https://visajobs.io) corpus (**198,646 real US job postings**, 25-field schema, 1,220 unique queries across 10+ query classes, 2,000-query Zipf α=0.9 stream, and 100 freshly seeded unseen queries). Full methodology & raw harness: [bench/visajobs/README.md](bench/visajobs/README.md) · [docs/benchmarks.md](docs/benchmarks.md).

### Head-to-Head vs. Elasticsearch 8.15.0 (Official `@elastic/elasticsearch` v8 Client)

Measured on the same 198,646-doc VisaJobs corpus with EdgeSearch Cloud's Elasticsearch 8.15.0 layer built on Format v2 `.eseg` (full per-account AES-256-GCM encryption enabled; full methodology & where Elasticsearch wins at [edgesearch.dev/open-source/benchmarks](https://edgesearch.dev/open-source/benchmarks)):

| Workload (198,646 real docs)             | EdgeSearch (P50 Warm, AES-256) | Elasticsearch 8.15.0 (P50 Warm) |          Advantage |
| ---------------------------------------- | -----------------------------: | ------------------------------: | -----------------: |
| Typo-Tolerant Search (`fuzziness: AUTO`) |                    **3.68 ms** |                        93.98 ms |  **25.54× faster** |
| Prefix Typeahead (`match_phrase_prefix`) |                    **2.87 ms** |                         9.19 ms |   **3.20× faster** |
| Filtered BM25 + 2 Exact Terms Facets     |                    **3.42 ms** |                        10.13 ms |   **2.96× faster** |
| Geo-Radius 50 km + Distance Sort         |                    **3.53 ms** |                         8.20 ms |   **2.32× faster** |
| Full Host Server RSS (198K real docs)    |                  **248.5 MiB** |                     2,626.6 MiB | **10.6× less RAM** |
| Rust `/_bulk` Engine (Local Multi-Core)* |                 **556,134 /s** |                       72,827 /s |   **7.64× faster** |

_NDCG@10 vs. ES 8.15: **0.993** · Exact Total & Facet Error: **0.0%** · Edge Isolate Peak: **86.8 MiB**. \*Managed Cloud `/_bulk` ingestion runs at 8.3K–100K+ docs/s depending on plan._

### MIT Backends: Format v2 `.eseg` vs. 2-Shard D1 SQLite (Zero Free-Tier Cost Model)

| Metric (198,646 real docs)                            | `sqlite` 2-shard D1  | **`segments` v2 (Private R2 Worker)** | **`segments` v2 (Zero-Worker CDN)**      |
| ----------------------------------------------------- | -------------------- | ------------------------------------- | ---------------------------------------- |
| Storage                                               | 176.5 MB (888 B/doc) | **40.9 MB (206 B/doc)**               | **40.9 MB (206 B/doc)**                  |
| Full index build (wall / CPU)                         | 120.5 s / 28.8 s     | **8.4 s / 10.8 s**                    | **8.4 s / 10.8 s**                       |
| Zipf(0.9) local wall p50 / p95                        | 10.5 / 24.5 ms       | **2.36 / 7.15 ms**                    | browser-side (`95.16%` PoP hit)          |
| Zipf(0.9) CF-calibrated wall p50 / p95                | 22.5 / 37.5 ms       | **5.49 / 53.24 ms**                   | CDN PoP RTT only                         |
| Strict Cold CF-calibrated wall p50 / p95¹             | 19.5 / 39.5 ms       | **231.6 / 249.8 ms**                  | CDN PoP fill                             |
| Brute-force ref NDCG@10 · Sort Exact · Filter Viol.   | 0.750 · 100% · 0     | **0.993 · 100% · 0**                  | **0.993 · 100% · 0**                     |
| Exact-ref Total / Facet MAPE                          | 7.3% / 11.9%         | **0.0% / 0.0% (exact)**               | **0.0% / 0.0% (exact)**                  |
| Incremental churn (1.5k upserts + 500 deletes)        | ~8,010 D1 rows wr    | **3 R2 Class A** (`2,670×` fewer ops) | **3 R2 Class A** (`2,670×` fewer ops)    |
| Peak memory (`--max-old-space-size=96`)               | —                    | **86.8 MiB isolate peak**             | **6.13 MiB browser RAM**                 |
| List cost @ 10M q/mo (1.14M-doc scale, no free tier)  | $11.49 / 1M          | **$0.397 / 1M** (`29×` cheaper)       | **$0.0066–$0.041 / 1M** (CDN-cached R2)  |
| List cost @ 100M q/mo (1.14M-doc scale, no free tier) | ~$10.40 / 1M         | **$0.389 / 1M** (`27×` cheaper)       | **$0.0007–$0.0041 / 1M** (CDN-cached R2) |
| Workers Paid ($5/mo plan allowances)                  | overages at scale    | **$0 overage** (≤ 5M q/mo)            | **$0 overage** (10M–100M q/mo)           |

> ¹ **Cold latency note:** `231.6 ms` is a **strict cold start** on a brand-new empty Worker isolate (fetching manifest + dictionary + postings across multiple R2 range reads). On the live 1.17M-doc production R2 index (`v0.5.3`), uncached exact/fuzzy queries execute in **10–26 ms** once an isolate is warm, and strict cold starts complete in **~260 ms**. For legacy `segments` v1 and synthetic D1 SQLite scaling tables, see [docs/benchmarks.md](docs/benchmarks.md).

## Tradeoffs & When Not to Use

- **Batch writes, not raw single-doc streaming:** Format v2 `.eseg` segments are immutable and optimized for batched upserts/compaction. If you need thousands of unbatched single-doc `refresh=true` writes/sec with sub-second visibility, batch them via Queues/Kafka/Vector or use `sqlite` (up to ~1–3M/shard) or a traditional multi-node Elasticsearch cluster.
- **Cold-start latency on rarely queried indexes:** Warm cached edge reads return in ~1–5 ms, uncached warm-isolate R2 reads in **10–26 ms**, and strict empty-isolate cold starts in **~230–260 ms**.
- **Zero-Worker CDN is for public data only:** Use Worker-embedded private R2 (`r2StoreV2(env.INDEX)`) or server-side `s3FetchV2` for private, multi-tenant, or scrape-sensitive indexes.
- **Managed Cloud scope:** EdgeSearch Cloud intentionally omits Kibana 8 (coupled to proprietary X-Pack internals) — use Grafana, Elasticvue, or the EdgeSearch Console. Full list in [docs/limitations.md](docs/limitations.md) and [edgesearch.dev/docs/compatibility](https://edgesearch.dev/docs/compatibility).

## Documentation

- **Core Repo Docs:** [Architecture](docs/architecture.md) · [API Reference](docs/api.md) · [Benchmarks](docs/benchmarks.md) · [R2 Segments Design (100M+)](docs/segments-design.md) · [Scaling Guide](docs/scaling.md) · [Cost Guide](docs/costs.md) · [Hybrid Search](docs/hybrid.md) · [Ranking & Geo](docs/ranking.md) · [Relevance](docs/relevance.md) · [Search Worker](docs/worker.md) · [Sharding](docs/sharding.md) · [Durable Objects FTS5](docs/durable-objects.md) · [Limitations](docs/limitations.md) · [Roadmap](docs/roadmap.md)
- **Cloud & AI Docs:** [Live Playground](https://edgesearch.dev) · [Free Cost Calculators](https://edgesearch.dev/tools) · [Cloud Docs](https://edgesearch.dev/docs) · [ES Compatibility](https://edgesearch.dev/docs/compatibility) · [MCP Server](https://edgesearch.dev/mcp-server) · [llms.txt](https://edgesearch.dev/llms.txt) · [llms-full.txt](https://edgesearch.dev/llms-full.txt) · [40s Launch Video (MP4)](docs/media/edge-search-promo.mp4)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [Releasing & internal consumers](docs/releasing.md). `pnpm check` runs type checks, lint, format check, and unit tests; `pnpm test:workers` runs integration tests in Miniflare. Security issues: [SECURITY.md](SECURITY.md).

## Third-party code

edge-search reuses proven open-source work instead of re-implementing it (details and licence texts in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)):

| What                                   | From                                                                             | Licence             | How                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------- |
| typo candidates, memory backend        | [MiniSearch](https://github.com/lucaong/minisearch) `fuzzySearch`                | MIT                 | adapted (`core/src/fuzzy.ts`): runs over a sorted array, swaps = 1 edit |
| typo candidates, sqlite backend        | [SymSpell](https://github.com/wolfgarbe/SymSpell) symmetric deletes              | MIT                 | algorithm (delete keys in a table)                                      |
| Porter stemming (`stemming: 'porter'`) | [stemmer](https://github.com/words/stemmer)                                      | MIT                 | dependency                                                              |
| document → shard hash                  | [cyrb53](https://github.com/bryc/code/blob/master/jshash/experimental/cyrb53.js) | public domain / MIT | copied (`core/src/hash.ts`)                                             |

Evaluated and not used: MiniSearch's `SearchableMap` as a dependency (a radix tree: +15 MB per 50k terms, no swaps), mnemonist's SymSpell (≈ 185 MB in memory at 50k terms) and BK-tree (3× slower than a scan), fastest-levenshtein (no swaps), Snowball stemmers (≈ 330 KB), larger stop-word lists (no relevance change). Numbers in [architecture.md](docs/architecture.md#typo-candidates).

## License

[MIT](LICENSE)
