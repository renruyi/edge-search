# The search Worker (`@edge-search/worker`)

A ready-to-deploy Worker that serves one or more indexes over HTTP and service-binding RPC.

## Deploy

```sh
cp packages/worker/wrangler.example.jsonc wrangler.jsonc   # edit bindings + SEARCH_CONFIG
wrangler d1 create search-jobs-0                            # one per D1 shard
wrangler r2 bucket create search-data                       # staging / exports / memory snapshots
wrangler queues create search-ingest                        # optional: bulk ingestion
wrangler secret put SEARCH_ADMIN_KEYS                       # comma-separated, read + write
wrangler secret put SEARCH_KEYS                             # comma-separated, search only
wrangler secret put SEARCH_API_KEYS                         # optional: scoped, rate-limited keys (JSON)
wrangler deploy
```

Or build your own entry with code-defined config:

```ts
import { createSearchWorker, SearchRpc, SearchShard } from '@edge-search/worker';
export { SearchShard };
const app = createSearchWorker({
  bucket: 'DATA',
  queue: 'INGEST',
  indexes: { jobs: { backend: 'd1', d1: ['JOBS_0', 'JOBS_1'], schema } },
});
export default app.handler;
export class Search extends SearchRpc {}
```

## Index layouts

| `backend`        | Config                                                        | Notes                                                                                                               |
| ---------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `d1`             | `d1: ['DB']` or `['S0', 'S1', …]`, `readReplicas?`, `sqlite?` | one database or D1 shards; `readReplicas` reads through D1 sessions                                                 |
| `durable-object` | `binding: 'SHARDS'`, `shards: N`, `sqlite?`                   | N `SearchShard` objects named `<index>:<i>`; the search runs inside each object                                     |
| `memory`         | `bucket: 'DATA'`, `source: 'prefix/'`                         | built from NDJSON objects under `source`; snapshot at `<index>/<version>/memory.json.gz`, pointer `<index>/CURRENT` |
| `segments`       | `bucket: 'DATA'`, `prefix?`, `segments?`                      | immutable segments in R2 for 100M+ documents ([design](segments-design.md)); bulk loads built offline, see below    |

Common options: `public` (search without a key), `cacheTtl` (cache GET searches at the edge, seconds), `timeoutMs`
(per shard). `sqlite` passes [SqliteIndex options](api.md#edge-searchsqlite) (`window`, `prefixIndex`,
`indexSortable`, `onSchemaChange`). `d1` indexes also take `move` ([moving shards](#moving-shards)).

## HTTP API

All responses are JSON. Errors: `{"error": {"code", "message"}}` (400 validation, 401 no/invalid key, 403 key without that operation or
index, 429 over the key's rate limit, 404 unknown index/route, 409 schema mismatch, 413 too large, 502 storage).

| Method & path                             | Key           | Body / query                                                                                                                                                                                                                                       |
| ----------------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                             | —             |                                                                                                                                                                                                                                                    |
| `GET /v1/indexes`                         | search        | lists indexes and schemas                                                                                                                                                                                                                          |
| `GET /v1/indexes/:name/search`            | search/public | `q, limit, page, cursor, sort=field:desc,f2, facets=a,b, facetLimit, disjunctiveFacets=1\|a,b, filters=<JSON>, fields=a,b, fuzzy, prefix, highlight, matches, timeoutMs, near=lat,lng,km (sort=_distance), boost=0, collapse=field, collapseDepth` |
| `POST /v1/indexes/:name/search`           | search/public | a `SearchRequest`                                                                                                                                                                                                                                  |
| `GET /v1/indexes/:name/documents/:id`     | search        |                                                                                                                                                                                                                                                    |
| `POST /v1/indexes/:name/documents`        | write         | JSON array or NDJSON (`content-type: application/x-ndjson`, parsed as it arrives), ≤ `maxBodyBytes` (10 MiB); larger loads: R2 + `/ingest`                                                                                                         |
| `POST /v1/indexes/:name/documents/delete` | write         | `{"ids": [...]}`                                                                                                                                                                                                                                   |
| `GET /v1/indexes/:name/stats`             | admin         | per-shard documents, bytes, data version                                                                                                                                                                                                           |
| `POST /v1/indexes/:name/maintenance`      | admin         | `{"terms": true, "facets": true}` (default both)                                                                                                                                                                                                   |
| `POST /v1/indexes/:name/ingest`           | write         | `{"prefix": "staging/"}` or `{"keys": [...]}`                                                                                                                                                                                                      |
| `POST /v1/indexes/:name/export`           | admin         | `{"prefix"?: "backups/jobs/2026-11-18"}`                                                                                                                                                                                                           |
| `POST /v1/indexes/:name/snapshot`         | admin         | memory indexes: rebuild from `source`, bump the version                                                                                                                                                                                            |
| `* /v1/indexes/:name/store/…`             | admin         | segments indexes: object store protocol for offline builds (`es-segments … --target <this URL>`), keys limited to the index prefix                                                                                                                 |
| `POST /v1/indexes/:name/vectors?space=s`  | write         | hybrid: NDJSON `{"id", "values"}` lines (streamed), vectors computed elsewhere                                                                                                                                                                     |
| `POST /v1/indexes/:name/vectors/backfill` | write         | hybrid: `{"cursor"?, "maxDocs"?, "pageSize"?, "spaces"?}` → `{docs, vectors, next}`; 202 + background with a queue                                                                                                                                 |
| `GET /v1/indexes/:name/vectors/status`    | admin         | hybrid: Vectorize `describe()` per space                                                                                                                                                                                                           |
| `GET /v1/indexes/:name/move`              | admin         | shard moves: mode, pairs (source → target shard) with both document counters, shards to prune                                                                                                                                                      |
| `POST /v1/indexes/:name/move/:op`         | admin         | `op` = `copy`, `reconcile`, `verify`, `prune`: `{"cursor"?, "pair"?, "budgetMs"?, "pageSize"?, "queue"?}` → `{done, cursor, current, results, ok?}`; 202 + background with `queue: true`                                                           |
| `POST /v1/indexes/:name/move/sample`      | admin         | `{"n"?: 100}`: random rows of each side of every pair looked up on the other                                                                                                                                                                       |
| `POST /v1/indexes/:name/move/compare`     | admin         | `{"requests": [SearchRequest…], "topN"?: 20}`: the same searches on the old and new layout                                                                                                                                                         |

Hybrid indexes also take `hybrid=keyword|vector|hybrid, weights=keyword:1,text:2, k, explain=1` on GET searches and
a `hybrid` object in POST bodies.

Auth: `Authorization: Bearer <key>`. Keys are compared in constant time (SHA-256 digests). CORS for browser search
is opt-in via `corsOrigins`.

Request bodies are limited to `maxBodyBytes` (config, default 10 MiB). `Content-Length` rejects early, but the limit
is enforced on the bytes actually read, so a missing or false length can't push a large body into memory; over the
limit the response is `413 too_large`. Raise it with care: a JSON body is held as bytes, text and parsed documents at
once (≈ 3–5× its size in a 128 MB isolate). Bulk loads belong in R2 (below).

## API keys, scopes and rate limits

Three secrets, all optional and combinable:

| Secret              | Format                         | Grants                                                    |
| ------------------- | ------------------------------ | --------------------------------------------------------- |
| `SEARCH_ADMIN_KEYS` | comma-separated keys           | every operation on every index                            |
| `SEARCH_KEYS`       | comma-separated keys           | `read` on every index                                     |
| `SEARCH_API_KEYS`   | JSON array of scoped key specs | the listed operations on the listed indexes, rate-limited |

```jsonc
// wrangler secret put SEARCH_API_KEYS
[
  { "name": "site", "key": "…", "indexes": ["jobs"], "ops": ["read"], "rateLimit": "RL_SITE" },
  { "name": "importer", "sha256": "<hex SHA-256 of the key>", "indexes": ["jobs"], "ops": ["read", "write"] },
]
```

- **Operations**: `read` = search, `GET /documents/:id`, list indexes (filtered to the key's indexes); `write` = upsert,
  delete, ingest, hybrid vectors and backfill; `admin` = stats, maintenance, export, snapshot, vector status. Default `["read"]`; `indexes` default all.
- **Bucket scope**: the R2 bucket is shared by every index, so a key limited to some indexes may only `/ingest` objects
  under the index's `stagingPrefix` (default `staging/<index>/`) or `exports/<index>/`, and only `/export` under
  `exports/<index>/`; anything else is 403 `forbidden`. Keys for every index are not limited.
- **`sha256`** instead of `key` keeps the plain key out of the secret (`printf %s "$KEY" | sha256sum`).
- Wrong scope → 403 `forbidden`; unknown key → 401 (or an anonymous search on a `public` index, as before).

Rate limits use the [Workers Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/):

```jsonc
// wrangler.jsonc (Wrangler ≥ 4.36)
"ratelimits": [
  { "name": "RL_SITE", "namespace_id": "1001", "simple": { "limit": 600, "period": 60 } },
  { "name": "RL_KEYS", "namespace_id": "1002", "simple": { "limit": 100, "period": 60 } },
  { "name": "RL_ANON", "namespace_id": "1003", "simple": { "limit": 30, "period": 10 } },
],
// SEARCH_CONFIG
"rateLimits": { "keys": "RL_KEYS", "anonymous": "RL_ANON" }
```

A key's own `rateLimit` binding wins over `rateLimits.keys`; every request of the key counts once (counter key
`key:<name>`). `rateLimits.anonymous` counts keyless searches of public indexes per client IP (`cf-connecting-ip`) —
coarse (shared IPs, mobile carriers), meant as abuse protection. Over the limit: 429 `rate_limited`. A configured
binding missing from the environment is a 500 (fail closed). Service-binding RPC is never limited or checked (it is
private to your account).

Binding limits (Cloudflare docs, checked 2026-12): `period` is 10 or 60 seconds; counts are per Cloudflare location and
eventually consistent, so limits are approximate (a burst can pass the limit before counters sync) — use a Durable
Object counter if you need exact global quotas. The docs list no separate charge for the binding. Rate limiting
bindings don't show in the dashboard: watch 429s in Workers Logs.

## Service-binding RPC

```jsonc
// caller's wrangler.jsonc
"services": [{ "binding": "SEARCH", "service": "edge-search", "entrypoint": "SearchService" }]
```

```ts
const r = await env.SEARCH.search('jobs', { q: 'nurse', filters: { state: 'TX' } });
await env.SEARCH.upsert('jobs', docs);
await env.SEARCH.remove('jobs', ['id-1']);
await env.SEARCH.get('jobs', ['id-2']);
await env.SEARCH.count('jobs');
await env.SEARCH.stats('jobs');
// hybrid indexes
await env.SEARCH.search('clips', { q, filters: { ownerId }, hybrid: { weights: { text: 2 } } });
await env.SEARCH.setVectors('clips', 'frames', [{ id, values }]);
await env.SEARCH.backfillVectors('clips', { cursor, maxDocs: 1000 }); // → { docs, vectors, next }
await env.SEARCH.vectorStatus('clips');
// shard moves (index config `move`): one bounded chunk per call
await env.SEARCH.move('jobs', 'copy', { cursor, budgetMs: 10_000 }); // → { done, cursor, current, results }
```

Service bindings are private to your account, so RPC calls need no API key.

## Hybrid indexes

Any index can add vector search with a `hybrid` block (see [hybrid.md](hybrid.md)): Vectorize bindings per space,
a Workers AI binding for spaces that embed text, the tenant field and the fields mirrored to Vectorize metadata.

```jsonc
"vectorize": [{ "binding": "CLIPS_TEXT", "index_name": "clips-text" }],
"ai": { "binding": "AI" },
"vars": { "SEARCH_CONFIG": { "indexes": { "clips": {
  "backend": "d1", "d1": ["DB"], "schema": { … },
  "hybrid": {
    "spaces": [{ "name": "text", "vectorize": "CLIPS_TEXT", "ai": "AI", "model": "@cf/baai/bge-base-en-v1.5" }],
    "tenant": { "field": "ownerId" },
    "metadata": { "videoId": "string", "duration": "number" },
    "fusion": { "candidates": 50, "fallbackWeight": 0.25 }
  }
} } } }
```

Writes (`POST /documents`, R2 ingestion, RPC `upsert` / `remove`) keep both sides in step. For an index that already
has documents, `POST /v1/indexes/clips/vectors/backfill` embeds them: without a queue it processes one chunk and
returns `next` (call again with `{"cursor": next}`); with a queue it runs in the background, one chunk per message.

## Bulk ingestion through R2

1. Write NDJSON objects (optionally gzipped, `*.ndjson` / `*.ndjson.gz`) to the configured bucket, e.g. 10k–100k
   documents each.
2. `POST /v1/indexes/jobs/ingest {"prefix": "staging/2026-11-18/"}`.
3. With a queue configured, the worker enqueues one message per object (`202 {"queued": n}`); the consumer streams
   each object (gunzip → NDJSON line by line → upserts of 2,000 documents or ~4 MB of JSON, whichever comes first,
   routed to shards). Without a queue the objects are ingested in the request. Objects are never read whole, so their
   size is not limited by isolate memory; a single line (document) may be up to 16 Mi characters.

Messages are idempotent (upserts by id), so retries are safe; failures retry with exponential backoff. Throughput:
one D1 database ingested ≈ 2,900 documents/s from a single writer in the benchmark — run one consumer per shard
(`max_concurrency` ≈ number of shards) to load shards in parallel. Rows written ≈ 3 + (indexed sort fields) per
document.

## Backups and exports

`POST /v1/indexes/:name/export` streams every stored document into gzipped NDJSON objects
(`exports/<index>/<timestamp>/shard-000-00000.ndjson.gz`, ≤ 100k documents each) plus a
`manifest.json` with the schema. An export is valid ingestion input, so restore = `ingest` of the export prefix
into an empty index; it is also the backfill step of [rebalancing](sharding.md#rebalancing-changing-n). Each object
is serialized, gzipped and uploaded while the documents are read (multipart, 8 MiB parts), so an export holds one
page of documents and one part at a time, whatever the index size.

D1 additionally offers Time Travel (point-in-time restore of a database; see Cloudflare's D1 docs for the retention window) — useful for
operator mistakes; exports are portable (other accounts, other backends).

## Moving shards

A `d1` index can move shards to other databases, or reshard N → k × N, while it serves traffic. Bind the new
databases and describe the new layout under `move`; the switch is a config change per step (the procedure and its
guarantees: [sharding.md](sharding.md#moving-a-shard-online)).

```jsonc
"jobs": {
  "backend": "d1",
  "d1": ["SEARCH_0", "SEARCH_1"],
  "schema": { … },
  // shard 0 moves to a new database; shard 1 stays (same binding: neither copied nor written twice)
  "move": { "d1": ["SEARCH_0_NEW", "SEARCH_1"], "mode": "off" }        // then "dual", "dual" + "readFrom": "new", "new"
}
```

| `mode` | Searches                   | Writes                                                                     |
| ------ | -------------------------- | -------------------------------------------------------------------------- |
| `off`  | old layout                 | old layout (run `copy` now)                                                |
| `dual` | `readFrom` (default `old`) | both: per moved shard when the shard count is unchanged, else both layouts |
| `new`  | new layout                 | new layout                                                                 |

1. Deploy with `mode: "off"`; `POST /move/copy` until `done` (each call copies pages for `budgetMs`, default 10 s,
   and returns a `cursor` to send back; or `"queue": true` to let the queue consumer continue chunk by chunk).
2. Deploy `mode: "dual"`. `POST /move/reconcile` until done, then `POST /move/verify` until done: `ok: true` when
   every id, body and counter matches. `POST /maintenance` refreshes both layouts while dual.
3. `POST /move/compare` with a few typical searches, `mode: "dual", "readFrom": "new"`, then `mode: "new"`.
4. Afterwards make the new bindings the index's `d1` and drop `move`. Resharding in place: `POST /move/prune` until
   done right after switching to `new` (removes what moved off the old shards).

Jobs never hold more than one page per side (`pageSize`, default 1,000 documents), and a call never runs longer than
its budget plus one page. With `queue: true` the final report is logged and, when a bucket is configured, written to
`moves/<index>/<op>-<time>.json`. `move` is available for `d1` indexes only; Durable Object shards move through
`/export` + `/ingest`.

## Segments indexes

```jsonc
{ "backend": "segments", "bucket": "DATA", "schema": { … },
  "segments": { "budget": 16777216, "cacheApi": true, "sharedCache": 16777216, "maxMergeDocs": 200000 } }
```

Bulk loads are built offline and pushed through the Worker (no R2 S3 keys needed):

```sh
ES_STORE_TOKEN=<admin key> es-segments build --schema schema.json --name jobs --input jobs.ndjson.gz \
  --target https://search.example.com/v1/indexes/jobs/store --segment-docs 5000000
```

`POST /documents` and `/documents/delete` add small segments and tombstones (≤ `maxWriteDocs` per call). Searches read
pages through an isolate LRU (`sharedCache`) and the Cache API (`cacheApi`); `segments.budget` caps the pages one query
holds. The cron runs `compact()` (merges up to `maxMergeDocs` live documents in the Worker; larger ones are reported for
`es-segments compact`) and `gc()`.

## Maintenance cron

With a `triggers.crons` entry, the worker refreshes every sqlite index's typo vocabulary (`refreshTerms`) and
whole-index facet counts (`refreshStats`, chunked by row ranges to stay under D1's 30 s statement limit). Set
`maintenanceOnCron: false` to manage it yourself.
