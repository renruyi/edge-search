# edge-search

**[Website](https://edgesearch.dev)** · **[Docs](https://edgesearch.dev/docs)** · **[MCP Server (AI Agents)](https://edgesearch.dev/mcp-server)** · **[Benchmarks](https://edgesearch.dev/open-source/benchmarks)** · **[Cost Guides](https://edgesearch.dev/guides)** · **[llms.txt](https://edgesearch.dev/llms.txt)**

Full-text search for **Cloudflare Workers**, **Node.js**, and **Browsers** that scales from 1,000 to 100M+ documents —
with no always-on search servers. Your index lives where Cloudflare already keeps your data (R2, D1, Durable Object
SQLite), queries run in your Worker or directly in the browser off an R2 Custom Domain CDN, and an idle index costs
only object storage.

[![Watch the edge-search v0.4 launch film (40s · 1080p60 · Generated with Vidsue)](docs/media/edge-search-promo.webp)](https://vidsue.com/gallery/edge-search)

**[Watch the 40s launch film on Vidsue](https://vidsue.com/gallery/edge-search)** · [Play local 1080p60 MP4](docs/media/edge-search-promo.mp4) — **Generated with [Vidsue](https://vidsue.com)** (40s 1080p60 launch film, zero AI hero shots — pure kinetic motion graphics & procedural studio audio).

> **Powered by edge-search**:
>
> - **[EdgeSearch Cloud](https://edgesearch.dev)** — the managed serverless **Elasticsearch 8.15.0**, **Algolia v1 REST** (InstantSearch UI), and **AI vector + hybrid search** cloud built on `@edge-search/*`, with per-tenant AES-256-GCM encryption, RBAC, and zero idle server bills ([docs](https://edgesearch.dev/docs) · [llms.txt](https://edgesearch.dev/llms.txt)).
> - **[VisaJobs.io](https://visajobs.io)** — a live H-1B visa-sponsored US job search engine indexing **1.1M+ live jobs**; its real production corpus and query workload drove **Format v2** and our open, oracle-verified [benchmark suite](bench/visajobs/README.md).
> - **[Vidsue](https://vidsue.com) clip search** — BM25 + Porter stemming + typo-tolerant transcript and clip search powering Vidsue's video studio (which also produced the launch film above).

## Why edge-search?

- **Sub-millisecond performance & exact results**: **`0.21–0.47 ms`** warm in-RAM queries (`0.213 ms` zero-hit typo,
  `0.399 ms` primary-sorted keyword, `0.467 ms` filtered browse) and **`2.36 ms` p50 / `7.15 ms` p95** across a
  2,000-query Zipf(0.9) stream on 198,646 real job postings — **`9.5×–20×` faster** than Format v1 (`20.3×` Zipf p95,
  `9.5×–10×` Worker CPU) and **`100×–388×` faster** on warm queries than live Cloudflare D1. Verified against an exact
  brute-force reference oracle: **`0.993` NDCG@10** (`0.996` on unseen adversarial queries), **`0.0%` total & facet
  MAPE**, **`100%` exact multi-key sorts**, and **`0` filter violations**.
- **Up to 1,000×–10,000× lower cost**:
  - _Workers Paid ($5/mo) allowances_: **Zero-Worker CDN** (`openCdnSearchIndex`) serves **10M–100M interactive
    queries/month with $0 overage** (R2 egress is $0; immutable chunk PoP fills stay well inside R2's 10M Class B
    allowance). Worker-embedded Format v2 serves 540k–5M queries/month at **$0 incremental**.
  - _Zero-free-tier list prices (1.14M-doc scale, every op billed from #1)_: Zero-Worker CDN costs **`$0.0066–$0.010 /
1M` at 10M q/mo (`1,149×–1,740×` cheaper than D1)** and **`$0.0007–$0.0010 / 1M` at 100M q/mo (`>10,000×` cheaper
    than D1)**; Worker-embedded Format v2 costs **`$0.397 / 1M`** (`29×–56×` cheaper than D1). _(Any standalone search
    Worker pays Cloudflare's irreducible **$0.30 / 1M** Worker request fee — `$0.697 / 1M` at 10M/mo, 17× cheaper than
    D1 — which is why Zero-Worker CDN moves execution to the browser/client.)_
  - _Write & auxiliary DB savings_: **`~2,300×` fewer write ops** on incremental churn (`3` R2 Class A ops vs `~7,000+`
    D1 rows written for 1,500 upserts + 500 deletes), **`512×` fewer R2 Class A PUTs** (`7.28×` compression) via
    `BlobPackWriter`, and **0 D1 ops** for 1D/ND group-by & rolling time-window analytics via `computeRollups`
    (`33.6 ms` over 198.6k docs).
- **Flexible, portable & bounded-memory**:
  - _One `SearchIndex` contract from 1k to 100M+ docs_: start in-memory (`1k–50k`), move to D1 / Durable Object SQLite
    (`1M–5M`), or scale to immutable R2 Format v2 segments (`50k–100M+`) without changing a single search call.
  - _One codebase across Cloudflare Workers, Node.js, and Browsers_: TypeScript, strict types, zero required runtime
    dependencies (one opt-in 2 KB `stemmer` for Porter stemming), MIT, and strictly bounded memory (**`86.8 MB` total**
    — `26.3 MB` heap + `60.4 MB` ArrayBuffers — under `node --max-old-space-size=96`, safely inside Cloudflare Workers'
    128 MB isolate limit; `6.13 MB` in the browser with `95.16%` CDN PoP hit rate).
  - _Full production feature set_: BM25 with field weights + recency/numeric boosts, filters (keyword, any / all / not,
    ranges), exact facets, exact multi-key sorts, geo radius & `_distance` sorting, synonyms, typo tolerance (including
    cross-first-letter) + "did you mean", prefix typeahead, highlights & snippets, CJK / Thai segmentation, stable deep
    cursors, columnar rollups, compressed blob packs, plus a deployable search Worker with API keys, RPC, Queues ingest,
    and maintenance cron.

| Package                                              | What                                                                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [`@edge-search/core`](packages/core)                 | API types, analyzer, query parser, filters, highlighting, cursors, contract tests                                 |
| [`@edge-search/memory`](packages/backend-memory)     | in-memory index with versioned gzip snapshots in R2 (≤ ~50k docs)                                                 |
| [`@edge-search/sqlite`](packages/backend-sqlite)     | FTS5 on D1 / Durable Object SQLite / node:sqlite (millions per shard)                                             |
| [`@edge-search/sharded`](packages/backend-sharded)   | scatter-gather over N shards                                                                                      |
| [`@edge-search/segments`](packages/backend-segments) | immutable R2/CDN segments (Format v2 & v1), Zero-Worker CDN client, columnar rollups, BlobPack store, offline CLI |
| [`@edge-search/worker`](packages/worker)             | the deployable search Worker                                                                                      |
| [`@edge-search/hybrid`](packages/hybrid)             | hybrid keyword + vector search: Vectorize, Workers AI or your own embeddings, RRF                                 |

## Quick start

```sh
npm install @edge-search/sqlite @edge-search/core
```

```ts
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';
import type { SearchSchema } from '@edge-search/core';

type Job = { id: string; title: string; company: string; description: string; state: string; salary_max: number };

const schema: SearchSchema<Job> = {
  id: 'id',
  fields: { title: { weight: 6 }, company: { weight: 4 }, description: { weight: 1 } },
  filterable: ['state', 'company'],
  facets: ['state'],
  sortable: ['salary_max'],
};

let jobs: SqliteIndex<Job> | undefined; // one per isolate

export default {
  async fetch(req: Request, env: { DB: D1Database }) {
    jobs ??= new SqliteIndex<Job>({ driver: d1Driver(env.DB), name: 'jobs', schema }); // tables are created on first use
    const q = new URL(req.url).searchParams.get('q') ?? '';
    return Response.json(
      await jobs.search({ q, filters: { salary_max: { gte: 120000 } }, facets: ['state'], highlight: true }),
    );
  },
};
// elsewhere: await jobs.upsert(docs); await jobs.remove(ids); cron: jobs.refreshTerms(), jobs.refreshStats()
```

```jsonc
// response
{
  "hits": [{ "id": "j-41", "score": 7.21, "doc": { … }, "highlights": { "title": "Senior <mark>Data</mark> …" } }],
  "facets": { "state": { "CA": 412, "NY": 301 } },
  "total": 1874, "totalExact": true, "facetsExact": true,
  "page": 1, "pages": 94, "limit": 20, "cursor": "c1.eyJr…",
  "took": 31.4, "version": "1750",
  "suggestion": "registered nurse",           // when a typo was corrected
  "meta": { "rowsRead": 1036, "roundTrips": 1 }
}
```

Small catalog? Use the memory backend and keep a snapshot in R2:

```ts
import { openMemoryIndex } from '@edge-search/memory';
const index = await openMemoryIndex(
  { version, store: env.BUCKET, load: loadAllDocs, waitUntil: (p) => ctx.waitUntil(p) },
  'catalog',
  schema,
);
```

Want the lowest cost and sub-10 ms warm queries from R2 — or **zero-Worker browser/edge search** straight off an R2 Custom Domain CDN? Use `@edge-search/segments` Format v2 (`SegmentsV2Index` or `openCdnSearchIndex`):

```ts
// Worker-embedded R2 (Format v2)
import { r2StoreV2, SegmentsV2Index, SharedPageCacheV2 } from '@edge-search/segments';

const shared = new SharedPageCacheV2(32 << 20); // unified 32 MiB LRU (pages + decoded columns/blocks)
const jobs = new SegmentsV2Index({
  store: r2StoreV2(env.INDEX),
  name: 'jobs',
  schema,
  pages: { shared, cache: caches.default, waitUntil: (p) => ctx.waitUntil(p) },
});
const res = await jobs.search({ q: 'software engineer', filters: { state: 'CA' }, facets: ['state'] });
```

```ts
// Zero-Worker browser / edge CDN client (0 Worker invocations per interactive query)
import { openCdnSearchIndex } from '@edge-search/segments';

const jobs = openCdnSearchIndex('https://cdn.example.com/search', schema, { name: 'jobs' });
const res = await jobs.search({ q: 'software engineer', filters: { state: 'CA' }, facets: ['state'] });
```

### Security & Data Exposure (Zero-Worker CDN vs. Worker-Embedded)

> **Public data only for Zero-Worker CDN**: `openCdnSearchIndex` / `httpChunkStore` fetches `.eseg` and `.docs` chunks
> directly from your public R2 Custom Domain CDN. That means **the entire published index is publicly readable by any
> client** — every indexed token, dictionary term, filter/facet/sort/geo column (`.eseg`), and every stored document
> field (`.docs`) can be downloaded over HTTP:
>
> - **Never index private, multi-tenant, PII, or internal fields** into a public CDN segment. Strip non-public fields
>   before building segments.
> - **Bulk scraping bypasses Worker gates**: because queries do not hit a Worker, scrapers can download the full public
>   catalog directly without passing through Worker API-key checks, per-user rate limits, or custom bot rules.
> - **What is _not_ leaked**: R2 credentials, Worker secrets, write paths, and objects in separate private buckets are
>   never exposed to the browser.
>
> **Private, authenticated, or scrape-sensitive data?** Run **`SegmentsV2Index` Worker-Embedded** against a **private
> R2 binding** (`r2StoreV2(env.INDEX)` with no public R2 custom domain). All segment bytes remain strictly server-side
> behind your Worker's auth, tenant filters, WAF, and rate limits.

`@edge-search/segments` also ships `computeRollups` / `computeMultiSegmentRollups` (single-pass columnar 1D/ND group-by & rolling time-window analytics with zero DB ops) and `BlobPackWriter` / `BlobPackReader` (content-addressed compressed blob packs for auxiliary HTML/JSON payloads).

A whole search service instead? Deploy [`@edge-search/worker`](docs/worker.md) (supporting `d1`, `durable-object`, `memory`, `segments`, and `segments-v2` / `segments` with `version: 2`) and call it over a service binding:
`await env.SEARCH.search('jobs', { q: 'nurse', filters: { state: 'TX' } })`.

More in [examples/](examples).

## Which backend?

| Documents                                                              | Backend                                    | Typical latency (server / client)          | Cost driver                                         |
| ---------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------ | --------------------------------------------------- |
| snapshot ≤ ~5 MB gzipped (≈ 50k short listings, ≈ 10–20k job postings) | `memory` (snapshot in R2)                  | 1–10 ms after load                         | none per query                                      |
| 50k – 100M+, read-heavy, lowest TCO                                    | `segments` **Format v2** (R2 Worker)       | 2.4–5.5 ms warm / ~230 ms cold (198k real) | Worker CPU (~5.6 ms avg) + ~0.2 R2 GETs warm        |
| 50k – 100M+, public / browser search                                   | `segments` **Format v2** (Zero-Worker CDN) | CDN PoP chunk fetch (~95% PoP hit rate)    | R2 Class B PoP fills only ($0.0007–$0.04/1M @ 10M+) |
| up to ~1–3M per database (strictly immediate writes)                   | `sqlite` on D1 or a Durable Object         | tens of ms; broad queries more             | rows read (≈ 1–10k per query)                       |
| 3M – 100M (SQLite writes)                                              | `sharded` over N sqlite shards             | slowest shard                              | rows read × N                                       |
| 100M+ legacy deployments                                               | `segments` v1 in R2                        | 0.3–0.6 s warm, 2–3 s cold (10M)           | Worker CPU + R2 reads                               |

See the [scaling guide](docs/scaling.md) and [cost guide](docs/costs.md).

## Benchmarks

### Format v2 vs D1 & Segments v1 (198,646 real job postings)

Measured on a frozen real-world [VisaJobs.io](https://visajobs.io) corpus (**198,646 documents**, 1,220 unique queries across 10 classes, 2,000-query Zipf α=0.9 stream, 60×5 cursor walks, and 100 freshly seeded unseen queries), verified against an exact reference oracle with **zero free-tier credit** in the cost model. Full methodology and per-class tables: [docs/benchmarks.md](docs/benchmarks.md#segments-v2-vs-d1-and-segments-v1-198646-real-job-postings) and [docs/costs.md](docs/costs.md#segments-format-v2-r2--cdn).

| Metric (198,646 real docs)                         | `sqlite` 2-shard D1  | `segments` v1       | **`segments` v2 (Worker)** | **`segments` v2 (Zero-Worker CDN)**        |
| -------------------------------------------------- | -------------------- | ------------------- | -------------------------- | ------------------------------------------ |
| Storage                                            | 176.5 MB (888 B/doc) | 47.2 MB (238 B/doc) | **40.9 MB (206 B/doc)**    | **40.9 MB (206 B/doc)**                    |
| Full index build (wall / CPU)                      | 120.5 s / 28.8 s     | 15.0 s / 16.2 s     | **8.4 s / 10.8 s**         | **8.4 s / 10.8 s**                         |
| Zipf(0.9) local wall p50 / p95                     | 10.5 / 24.5 ms       | 21.7 / 144.9 ms     | **2.36 / 7.15 ms**         | browser-side (95.16% PoP hit)              |
| Zipf(0.9) CF-calibrated wall p50 / p95             | 22.5 / 37.5 ms       | 33.2 / 216.9 ms     | **5.49 / 53.24 ms**        | CDN PoP RTT only                           |
| Strict Cold CF-calibrated wall p50 / p95           | 19.5 / 39.5 ms       | 338.8 / 570.2 ms    | **231.6 / 249.8 ms**       | CDN PoP fill                               |
| Oracle NDCG@10 · Sort Exact · Filter Viol.         | 0.750 · 100% · 0     | 0.278 · 97.9% · 0   | **0.993 · 100% · 0**       | **0.993 · 100% · 0**                       |
| Oracle Total / Facet MAPE                          | 7.3% / 11.9%         | 2.8% / 16.7%        | **0.0% / 0.0% (exact)**    | **0.0% / 0.0% (exact)**                    |
| Incremental churn (1.5k upserts + 500 del)         | ~8,010 D1 rows wr    | 32 R2 Class A       | **3 R2 Class A** (~2,300×) | **3 R2 Class A** (~2,300×)                 |
| 128 MB isolate memory (`--max-old-space-size=96`)  | —                    | —                   | **86.8 MB peak (PASS)**    | **6.13 MB browser RAM**                    |
| Cost @ 10M q/mo (1.14M-doc scale, zero free tier)  | $11.49 / 1M          | $5.87 / 1M          | **$0.397 / 1M** (29×)      | **$0.0066–$0.041 / 1M** (278×–1,740×)      |
| Cost @ 100M q/mo (1.14M-doc scale, zero free tier) | ~$10.40 / 1M         | ~$5.84 / 1M         | **$0.389 / 1M** (27×)      | **$0.0007–$0.0041 / 1M** (2,500×–>10,000×) |
| Cost on Workers Paid ($5/mo plan allowances)       | overages at scale    | overages at scale   | **$0 overage** (≤ 5M/mo)   | **$0 overage** (10M–100M/mo)               |

### SQLite / D1 scaling (synthetic job postings)

Synthetic job postings (≈ 920 B JSON each: title, company, skills, ~600-character description, location, salary,
dates), 66 typical queries (keyword, typeahead, filtered, faceted, typo, sorted, browse). Local runs use wrangler
dev's D1 (workerd, same SQLite and the same row counters as production — verified against real D1 at 100k
documents). Full methodology, per-class tables and raw results: [docs/benchmarks.md](docs/benchmarks.md).

| Documents | Shards                                  | Storage / shard | Server p50 / p95 | Rows read / query (avg, all shards) | $ / 1M queries¹     |
| --------- | --------------------------------------- | --------------- | ---------------- | ----------------------------------- | ------------------- |
| 100k      | 1 (measured on Cloudflare D1)           | 0.18 GB         | 36 / 86 ms       | 5.5k (mixed suite)                  | $5.9                |
| 1M        | 1                                       | 1.8 GB          | 104 / 441 ms     | 4.6k                                | $5.0                |
| 5M        | 1                                       | 8.9 GB          | 516 / 2,511 ms   | 3.3k                                | $3.6                |
| 5M        | 4 (parallel, est.²)                     | 2.2 GB          | 121 / 537 ms     | 20k (keyword: 4.2k)                 | $21 (keyword: $4.6) |
| 5M        | 4 + `rankWindow` 250k (parallel, est.²) | 2.2 GB          | 67 / 224 ms      | 20k (keyword: 4.2k)                 | $21 (keyword: $4.6) |

Ingest: 5 rows written per document ($5 per million documents beyond the 50M rows/month included); one D1
database took 2,900 documents/s from one writer. Relevance on a hand-judged set: NDCG@10 0.92–0.93 for every
backend ([relevance.md](docs/relevance.md)).

¹ List prices beyond the Workers Paid allowances (25 billion rows read/month are included, so most deployments pay
nothing per query). The mixed suite includes exact sorted queries, the most expensive class.
² Local wrangler dev serves all D1 databases from one thread; on Cloudflare shards run in parallel, so the estimate is
one shard of the split measured alone.

## MCP Server for AI Agents

Connect Claude Code, Cursor, Antigravity, Windsurf, or any Streamable HTTP MCP client directly to EdgeSearch:

- **Remote MCP Endpoint:** `https://edgesearch.dev/mcp` (Streamable HTTP `2025-03-26`)
- **Server Card:** `https://edgesearch.dev/.well-known/mcp/server-card.json`
- **Setup Guide:** [edgesearch.dev/mcp-server](https://edgesearch.dev/mcp-server)

```bash
# Zero-auth quick test (demo index + search cost calculator + docs search)
claude mcp add --transport http edgesearch https://edgesearch.dev/mcp

# Connected to your own EdgeSearch Cloud cluster (BM25, typos, facets, AI vectors & SQL)
claude mcp add --transport http edgesearch https://edgesearch.dev/mcp \
  --header "Authorization: ApiKey $EDGESEARCH_API_KEY"
```

Includes 3 zero-auth tools (`search_demo_index`, `estimate_search_cost`, `search_edgesearch_docs`), 7 authenticated cluster tools (`list_indices`, `get_mapping`, `search_index`, `index_documents`, `get_document`, `delete_document`, `sql_query`), and 3 Markdown resources (`edgesearch://llms.txt`, `edgesearch://docs/quickstart`, `edgesearch://docs/compatibility`).

## Documentation

- **Managed Cloud & AI Docs**: [edgesearch.dev](https://edgesearch.dev) · [EdgeSearch Docs](https://edgesearch.dev/docs) · [MCP Server](https://edgesearch.dev/mcp-server) · [Search Cost Guides](https://edgesearch.dev/guides) · [Architecture](https://edgesearch.dev/open-source/architecture) · [Comparisons](https://edgesearch.dev/compare) · [llms.txt](https://edgesearch.dev/llms.txt) · [llms-full.txt](https://edgesearch.dev/llms-full.txt)
- [Releasing & internal consumers](docs/releasing.md) · [API reference](docs/api.md) · [Hybrid search](docs/hybrid.md) · [Ranking boosts & geo](docs/ranking.md) · [Architecture](docs/architecture.md) · [Scaling guide](docs/scaling.md) ·
  [Cost guide](docs/costs.md) · [Sharding](docs/sharding.md) · [Search Worker](docs/worker.md)
- [Benchmarks](docs/benchmarks.md) · [Relevance](docs/relevance.md) ·
  [FTS5 in Durable Objects](docs/durable-objects.md) · [Limitations](docs/limitations.md) ·
  [Design: R2 segments for 100M+](docs/segments-design.md) · [Roadmap](docs/roadmap.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). `pnpm check` runs type checks, lint, format check and the unit tests;
`pnpm test:workers` runs the integration tests in Miniflare. Security issues: [SECURITY.md](SECURITY.md).

## Third-party code

edge-search reuses proven open-source work instead of re-implementing it (details and licence texts in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)):

| What                                   | From                                                                             | Licence             | How                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------- |
| typo candidates, memory backend        | [MiniSearch](https://github.com/lucaong/minisearch) `fuzzySearch`                | MIT                 | adapted (`core/src/fuzzy.ts`): runs over a sorted array, swaps = 1 edit |
| typo candidates, sqlite backend        | [SymSpell](https://github.com/wolfgarbe/SymSpell) symmetric deletes              | MIT                 | algorithm (delete keys in a table)                                      |
| Porter stemming (`stemming: 'porter'`) | [stemmer](https://github.com/words/stemmer)                                      | MIT                 | dependency                                                              |
| document → shard hash                  | [cyrb53](https://github.com/bryc/code/blob/master/jshash/experimental/cyrb53.js) | public domain / MIT | copied (`core/src/hash.ts`)                                             |

Evaluated and not used: MiniSearch's `SearchableMap` as a dependency (a radix tree: +15 MB per 50k terms, no swaps),
mnemonist's SymSpell (≈ 185 MB in memory at 50k terms) and BK-tree (3× slower than a scan), fastest-levenshtein (no
swaps), Snowball stemmers (≈ 330 KB), larger stop-word lists (no relevance change). Numbers in
[architecture.md](docs/architecture.md#typo-candidates).

## License

[MIT](LICENSE)
