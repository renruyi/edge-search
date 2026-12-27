# API reference

Every backend implements the same `SearchIndex` interface from `@edge-search/core`. Types are exported from each
package's entry point and documented with TSDoc in the sources (`packages/core/src/types.ts` is the canonical
reference).

- [Schema](#schema)
- [SearchIndex](#searchindex)
- [SearchRequest](#searchrequest)
- [Query syntax](#query-syntax)
- [Filters](#filters)
- [SearchResponse](#searchresponse)
- [Backends](#backends): [memory](#edge-searchmemory) · [sqlite](#edge-searchsqlite) · [sharded](#edge-searchsharded) · [segments](#edge-searchsegments) ·
  [worker](#edge-searchworker) · [hybrid](#edge-searchhybrid)
- [Text helpers](#text-helpers)
- [Errors](#errors)

## Schema

```ts
import type { SearchSchema } from '@edge-search/core';

type Job = {
  id: string;
  title: string;
  company: string;
  skills: string[];
  description: string;
  state: string;
  salary_max: number;
  posted_day: number;
};

const schema: SearchSchema<Job> = {
  id: 'id',
  // Text fields and weights. Order matters: the first field is the "head" (memory backend: whole-query bonus).
  fields: { title: { weight: 6 }, company: { weight: 4 }, skills: { weight: 2 }, description: { weight: 1 } },
  filterable: ['state', 'company'], // keyword filters (exact match, string | number | boolean | arrays)
  facets: ['state', 'company'], // value counts
  sortable: ['salary_max', 'posted_day'], // sort keys and range filters
  stored: undefined, // fields returned in hit.doc (default: whole document)
  text: { stopWords: undefined, stemming: true, cjk: 'words', synonyms: { js: ['javascript'] } },
};
```

| Key          | Meaning                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | Field holding the unique id (any scalar, stringified).                                                                                                                    |
| `fields`     | Full-text fields → `{ weight }` (default 1, must be > 0).                                                                                                                 |
| `filterable` | Fields usable in keyword `filters`.                                                                                                                                       |
| `facets`     | Fields whose value counts can be requested.                                                                                                                               |
| `sortable`   | Fields usable in `sort` and range filters (`gte` …). Numbers or strings.                                                                                                  |
| `stored`     | Fields kept for `hit.doc` (default all). Text fields left out can't be highlighted (and the sqlite backend can't `reindex()` without them). Facet fields are always kept. |
| `text`       | Analyzer options — see [Text helpers](#text-helpers). Changing them (except synonyms) requires a reindex.                                                                 |
| `geo`        | `{ lat, lng }`: numeric fields holding a point, for `near` and `_distance` ([ranking.md](ranking.md#geo-radius-filter-and-distance-sort)).                                |
| `ranking`    | Default boosts for text queries: `{ recency?, numeric?, depth? }` ([ranking.md](ranking.md)).                                                                             |

Use a `type` alias (or extend `Doc`) for your document type: TypeScript `interface`s don't satisfy
`Record<string, unknown>`.

## SearchIndex

```ts
interface SearchIndex<D> {
  readonly backend: 'memory' | 'sqlite' | 'sharded' | string;
  readonly name: string;
  readonly schema: SearchSchema<D>;
  readonly version: string; // data version that answered the last request
  upsert(docs: Iterable<D>): Promise<WriteResult>; // insert or replace by id (last wins within a call)
  remove(ids: Iterable<string>): Promise<WriteResult>; // unknown ids are ignored
  get(ids: readonly string[]): Promise<D[]>; // stored documents, missing ids skipped
  search(req?: SearchRequest): Promise<SearchResponse<D>>;
  count(): Promise<number>;
  snapshot?(): Promise<string | null>; // memory: write the R2 snapshot
}
// WriteResult = { count, rowsWritten?, rowsRead? }   (sqlite reports D1 / DO billing counters)
```

## SearchRequest

| Field               | Default          | Meaning                                                                                                                           |
| ------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `q`                 | `''`             | Query text ([syntax](#query-syntax)). Empty = every document passing the filters.                                                 |
| `filters`           | —                | `field → condition` ([filters](#filters)). Conditions on different fields are ANDed.                                              |
| `facets`            | —                | Facet fields to count over the matched set (not just the page).                                                                   |
| `facetLimit`        | 30               | Max values per facet.                                                                                                             |
| `disjunctiveFacets` | —                | `true` or facet names: count those facets without the filter on their own field ([disjunctive facets](#disjunctive-facets)).      |
| `sort`              | relevance        | `[{ field, dir?: 'asc' \| 'desc' }]`, tie-breakers in order. Nulls sort last in both directions.                                  |
| `page`              | 1                | 1-based; clamped to the last page.                                                                                                |
| `limit`             | 20               | 1 … 1000.                                                                                                                         |
| `cursor`            | —                | From a previous response: the next page, stable under concurrent writes, at any depth.                                            |
| `fuzzy`             | true             | Typo tolerance: 1 edit for 4–7 letter words, 2 from 8 letters, none below 4; first-letter typos from 5 letters (see limitations). |
| `prefix`            | true             | Complete the last word (search-as-you-type). Send `false` for submitted searches — it is cheaper.                                 |
| `highlight`         | false            | `true` or `{ fields, pre, post, escapeHtml, snippetWords, ellipsis }` → `hit.highlights`.                                         |
| `matches`           | false            | `hit.matches`: field → matched index terms.                                                                                       |
| `fields`            | all              | Project `hit.doc` to these fields; `[]` returns no document.                                                                      |
| `timeoutMs`         | 5000             | Sharded: per-shard time limit (partial results after it).                                                                         |
| `hitCursors`        | false            | Attach `hit.cursor` (resume after this hit) — used by the sharded backend.                                                        |
| `boost`             | schema `ranking` | Ranking boosts for this text query, or `false` for plain BM25 ([ranking.md](ranking.md)).                                         |
| `near`              | —                | `{ lat, lng, radiusKm }`: only documents within the radius (needs `schema.geo`); sort with `{ field: '_distance' }`.              |

## Query syntax

| Input                | Meaning                                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `senior engineer`    | Both words must match (any text field). If nothing matches every word, documents matching the most words are returned (`meta.fallback`). |
| `"machine learning"` | Words adjacent and in order.                                                                                                             |
| `-intern`            | Exclude documents containing the word (or `-"part time"`).                                                                               |
| `eng` (last word)    | Prefix-completed unless the query ends with a space or `prefix: false`.                                                                  |
| `full-time`          | A word that splits into several terms is a phrase.                                                                                       |

Stop words are ignored; a query made only of stop words returns nothing. Parsing never throws.

## Filters

```ts
filters: {
  state: 'CA',                         // equals
  tags: ['remote', 'senior'],          // has ALL of these
  company: { any: ['Acme', 'Globex'] },// has at least one
  employment_type: { not: ['Internship'] },
  salary_max: { gte: 150000, lt: 300000 }, // range: sortable fields only
  posted_day: 2400,                    // equality on a sortable-only field = range gte/lte
  remote: undefined,                   // ignored (handy for optional UI filters)
}
```

A condition on a field not declared `filterable` (or `sortable` for ranges) throws `not_filterable` /
`not_sortable` — a typo never silently matches everything. Empty value lists mean "no constraint".

### Disjunctive facets

Multi-select filter UIs (tick several states, see how many jobs each other state would add) need facet counts that
ignore the facet's own filter. `disjunctiveFacets` does it in the same request:

```ts
await ix.search({
  q: 'nurse',
  filters: { state: { any: ['CA', 'TX'] }, employment_type: 'Full-time' },
  facets: ['state', 'employment_type', 'company'],
  disjunctiveFacets: ['state', 'employment_type'], // or true = every requested facet
});
// hits / total: every filter applies.
// facets.state: counted under q + employment_type (not the state filter).
// facets.employment_type: counted under q + state.  facets.company: under every filter (not disjunctive).
```

Names must also be in `facets` (`invalid_request` otherwise). A disjunctive facet without a filter on its own field is
counted normally. Counts use the same all-words / partial-match mode as the hits. Cost: nothing extra in the memory
backend beyond one more match pass; the sqlite backend adds one window statement per disjunctive facet that has a filter,
in the same round trip — up to ≈ `window` × 4 rows read each (measured on D1 at 50k documents: +4.7k rows / +13 ms for a
narrow query with one disjunctive facet, +6k rows / +23 ms with two; a relaxed query that becomes unfiltered reads the
precomputed `refreshStats()` counts instead and can be cheaper). The worker's GET form takes
`disjunctiveFacets=1` or `disjunctiveFacets=state,company`.

### Collapse (grouping)

One hit per value of a field — the best clip per video, one card per employer on a job board — with the number of
matching documents in each group:

```ts
const r = await ix.search({ q: 'nurse', collapse: { field: 'company' }, limit: 20 });
// r.hits[i].group = { value: 'Acme Health', count: 37 }   (count includes the hit itself)
// r.total / pages / cursor count groups; r.meta.matches = matching documents
// r.collapseExact: false when groups were built from a window of the matches (below)
```

The field must be `filterable` or a facet, and stored. Arrays collapse on their first value; documents without a
value are not collapsed (each is its own group, `value: null`). Facets still count documents. Sorting, boosts, filters
and cursors work as usual; a cursor resumes after the last group shown.

| Backend | How                                                                                                                                                                                                                                                                                                        | Exact?                                            |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| memory  | groups every match                                                                                                                                                                                                                                                                                         | always                                            |
| sqlite  | groups the first `depth` matches in result order (default max(200, 5 × groups up to the page end), ≤ 5,000), fetched by the hits statement in the same round trip; one deeper retry when a page comes up short. Measured on D1 at 50k postings, collapse by company: +360–815 rows read, +10–20 ms locally | when the matches fit in `depth` (`collapseExact`) |
| sharded | each shard collapses and returns its first (skipped + limit) groups; same values merge (best hit, counts summed); pages re-read earlier groups (≤ 1,000 groups deep)                                                                                                                                       | when every shard's list was complete and exact    |

When `collapseExact` is false, group counts are lower bounds, `total` is a lower bound (`totalExact: false`), and a
group whose every match lies beyond the window is not returned. The worker's GET form takes
`collapse=field&collapseDepth=n`.

## SearchResponse

```ts
{
  hits: [{ id, score, doc?, highlights?, matches?, sort?, cursor?, distanceKm?, group? }],
  facets: { state: { CA: 120, NY: 80 } },  // values in descending count order
  total: 1234,
  totalExact: true,    // false: total is an estimate (sqlite: more matches than the window)
  facetsExact: true,   // false: counts extrapolated from a sample, or precomputed (refreshStats)
  collapseExact?: true, // with collapse: false when groups come from a window of the matches
  page: 1, pages: 62, limit: 20,
  cursor: 'c1.…' | null,
  took: 12.5,          // ms inside the backend
  version: '1750',
  suggestion?: 'registered nurse',  // "did you mean" when typos were corrected
  partial?: true,      // sharded: a shard failed or timed out
  meta?: { rowsRead, statements, roundTrips, fallback?, sortExact?, shards?, matches? },
}
```

`score` is only comparable within one response. With a `cursor`, `page` is 0 on the sqlite and sharded backends.

## Backends

### `@edge-search/memory`

```ts
import { loadIndex, MemoryIndex, openMemoryIndex } from '@edge-search/memory';

const ix = new MemoryIndex(name, schema, version, docs?, store?); // direct use
const ix2 = await openMemoryIndex({ version, store: env.BUCKET, load: () => loadAll(), waitUntil }, name, schema);
ix.searchSync(req);   // synchronous search
await ix.snapshot();  // streams snapshot v3 (gzipped NDJSON) to <name>/<version>/memory.json.gz in the store
await loadIndex(store, name, version, schema); // streams it back (also reads v2); null when missing
MemoryIndex.fromStream(schema, gunzippedBytes); // the same from any ReadableStream<Uint8Array>
ix.snapshotLines();   // the v3 lines, lazily (a Generator<string>)
ix.toSnapshot();      // in-memory v2 object; MemoryIndex.fromSnapshot(schema, snap) — small indexes / tests
```

`openMemoryIndex` keeps one index per name in the isolate: same version → same object; new version → loads the
snapshot from R2, or builds from `load()` and writes the snapshot. Concurrent first calls share one load.

### `@edge-search/sqlite`

```ts
import { SqliteIndex, d1Driver, durableObjectDriver } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node'; // tests / offline builds

const ix = new SqliteIndex({ driver: d1Driver(env.DB), name: 'jobs', schema, ...options });
await ix.ready();           // create / migrate tables (called implicitly)
await ix.refreshTerms();    // typo vocabulary (cron)
await ix.refreshStats();    // whole-index facet counts + the rowid density histogram for estimated totals (cron)
await ix.stats();           // { docs, version, bytes, terms, facetsAt, termsAt }
await ix.reindex();         // re-tokenize from stored bodies
for await (const page of ix.export()) …  // all stored documents (export({ after, pageSize }) resumes)
await ix.exportRows(after, 1000);  // { rows: [{ rid, id, body }], next } — one page in rowid order, raw bodies
for await (const { rows, after } of ix.exportPages({ after: 0 })) …  // pages with their resume position
await ix.getRows(ids);      // stored rows by id;   ix.sampleRows(n): n rows at random positions
```

Moving a shard (see [sharding.md](sharding.md#moving-a-shard-online)):

```ts
import { moveChunk, pruneChunk, sampleCheck } from '@edge-search/sqlite';
let c = await moveChunk({ source, target, filter? }, 'copy', { budgetMs: 10_000, pageSize: 1000 });
while (!c.done) c = await moveChunk({ source, target }, c);           // or store c (plain JSON) and resume later
// 'reconcile' (write missing / changed, remove extras), 'verify' (read-only; c.ok, digests, c.targetCount)
await pruneChunk(index, (id) => keep(id), 'prune' | cursor, o);      // remove documents that moved away
await sampleCheck({ source, target }, 100);                          // { ok, missing, changed, extra }
```

`MoveCursor.totals`: `sourceDocs`, `skipped` (filtered out), `targetDocs`, `missing`, `changed`, `extra`, `written`,
`removed`, `samples` (≤ 20 ids), `rowsRead`, `rowsWritten`, and for verify `sourceDigest` / `targetDigest`. Copying
rebuilds documents from their stored bodies, so `schema.stored` must keep every indexed field (`copyable()`).

| Option                                       | Default           | Meaning                                                                                                                                                 |
| -------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `driver`                                     | —                 | `d1Driver(db or db.withSession())`, `durableObjectDriver(ctx.storage)`, `nodeDriver(new DatabaseSync())`.                                               |
| `name`                                       | —                 | Table prefix (`[A-Za-z][A-Za-z0-9_]*`); several indexes can share a database.                                                                           |
| `window`                                     | 1000              | Matches examined for counts / facets. Rows read per query scale with it.                                                                                |
| `prefixIndex`                                | `[3]`             | FTS5 prefix indexes; `[2, 3]` faster 2-letter prefixes, `false` smallest index.                                                                         |
| `minPrefixLength`                            | 3                 | Shortest last word that is prefix-completed.                                                                                                            |
| `indexSortable`                              | true              | B-tree index per sortable field (+1 row written per document each).                                                                                     |
| `sortScanLimit`                              | 20000             | Broad sorted queries are exact up to this many (estimated) matches (index walk on the first key when it has an index); above, sorted within the window. |
| `rankWindow`                                 | 0 (off)           | Rank broad queries only among the most recent N documents (bounds latency on very large shards; see below).                                             |
| `batchBytes` / `batchDocs` / `chunksPerTrip` | 256 KiB / 500 / 4 | Write batching (one JSON parameter per statement; D1 allows 2 MB per value).                                                                            |
| `firstLetterTypos`                           | true              | Correct a typo in the first letter (words of ≥ 5 letters; a correction with the typed first letter wins ties on edits).                                 |
| `onSchemaChange`                             | `'throw'`         | `'reindex'` re-tokenizes every document when text / filterable fields change.                                                                           |

**`rankWindow`** counts documents: its boundary is the rowid of the N-th most recent document, stored by
`refreshRankWindow()` (which `refreshStats()` also runs; it reads ≈ N rows of one FTS doclist) and estimated from the
rowid density until the first refresh. Gaps left by deletes don't shrink it. It only applies to broad queries (more
matches than `window`): a narrow query is ranked in full, and a broad query whose window can't fill the requested page
is re-ranked without it. `meta.rankWindowed: true` marks responses ranked within the window. Documents inserted
after a refresh are always inside it; deletes among the newest N shrink it until the next refresh.

### `@edge-search/sharded`

```ts
import { ShardedIndex } from '@edge-search/sharded';
const ix = new ShardedIndex({
  name,
  schema,
  shards: [a, b, c, d],
  timeoutMs: 5000,
  merge: 'score' | 'rrf',
  allowPartial: true,
});
ix.shardOf(id); // routing: hash53(id) mod N — never reorder shards
```

Shards are any objects with `upsert / remove / get / search / count` (local indexes or RPC stubs). Page × limit is
capped at 1000 — use cursors for deeper paging.

### Dual writes (`@edge-search/core`)

```ts
import { DualWriteIndex, compareSearches } from '@edge-search/core';
const ix = new DualWriteIndex({ old, new: next, mode: 'off' | 'dual' | 'new', readFrom: 'old', onSecondaryError? });
ix.setMode('dual', 'new'); // writes to both (read side first), reads from new
await compareSearches(old, next, [{ q: 'nurse', facets: ['state'] }], { topN: 20 }); // { ok, results }
```

A `SearchIndex` over two copies (any backends: one shard, or a whole sharded layout when resharding). In `dual` mode
a write that fails on the secondary side throws after the read side was written (`onSecondaryError: (e, op) => …`
records it and lets the call succeed instead; reconcile repairs).

### `@edge-search/segments`

```ts
import { r2Store, SegmentsIndex, SharedPageCache, memoryStore, handleStoreRequest } from '@edge-search/segments';
import { buildSegments, fsStore, httpStore } from '@edge-search/segments/node'; // offline builds (Node)

const shared = new SharedPageCache(16 << 20); // per isolate
const ix = new SegmentsIndex({
  store: r2Store(env.BUCKET),
  name: 'jobs',
  schema,
  pages: { budget: 16 << 20, shared, cache: caches.default, waitUntil: (p) => ctx.waitUntil(p) },
});
await ix.search({ q: 'nurse', facets: ['state'] }); // meta: gets, bytesRead, cacheHits, peakBytes, segments, …
await ix.upsert(docs); // ≤ maxWriteDocs: one new segment + tombstones, atomic manifest switch
await ix.remove(ids);
await ix.compact({ maxDocs: 200_000 }); // tiered merges (larger ones: CLI)
await ix.gc({ keep: 3, graceMs: 3_600_000 });
await ix.attach(await buildSegments(ndjsonDocs, { schema, store, prefix: 'jobs' })); // offline segments
await ix.exportPage(0, 1000); // resumable scan in stamp order
```

| Option                                    | Default         | Meaning                                                                                   |
| ----------------------------------------- | --------------- | ----------------------------------------------------------------------------------------- |
| `store`                                   | —               | `r2Store(bucket)`, `memoryStore()`, `fsStore(dir)` / `httpStore({ url, token })` (Node)   |
| `prefix`                                  | name            | key prefix of the index in the store                                                      |
| `pages`                                   | 64 KiB / 16 MiB | `pageSize`, `budget` (pages one query holds), `maxGet`, `shared` LRU, `cache` (Cache API) |
| `window` / `countLimit`                   | 1000 / 10k      | facet / exact-count limits (totals, split across segments)                                |
| `sortScanLimit`                           | 20k             | sorted queries without a zone-map bound scan at most this many matches                    |
| `rankWindow`                              | 0 (off)         | rank only the newest N documents (broad queries on huge corpora)                          |
| `minPrefixLength` / `maxPrefixExpansions` | 3 / 50          | prefix completion                                                                         |
| `maxWriteDocs`                            | 10,000          | documents per `upsert` call                                                               |
| `manifestTtlMs`                           | 2000            | how long a loaded manifest is reused                                                      |

Format v2 (`SegmentsV2Index`, `@edge-search/segments/v2`): each new segment carries an `ids_filter` section (a
versioned Bloom filter over its document IDs, default `idFilterBitsPerId: 18` ≈ 0.02 % false positives, 2.25 bytes per
document; `0` writes none). `get`, `upsert` / `remove` tombstoning and `locateIdsV2` skip a segment's ID table when its
filter rules an ID out, so a batch of new IDs reads only the filters. Segments without a filter (older versions, or
`idFilterBitsPerId: 0`) use the ID table as before; merges write filters, so older indexes gain them over time.

`documents` (v2 — supported on both `SegmentsV2Index` and `openCdnSearchIndex`) keeps long text out of the index so
`.eseg` acts as a compact full-text/facet sidecar for **DuckDB**, **Parquet**, **Postgres**, or **S3**. Leave the text
out of `schema.stored` and supply it by id:

```ts
const ix = new SegmentsV2Index({
  store,
  name: 'jobs',
  schema: { ...schema, stored: ['id'] },
  documents: {
    // One call per batch of candidates or hits, with distinct ids. Return a Map keyed by id.
    get: async (ids) => new Map((await db.jobsByIds(ids)).map((job) => [String(job.id), job])),
  },
});
```

Phrase checks, highlights, `hit.doc` and `get` use the supplied fields; stored fields win where both exist. Without a
source, a phrase (or a word split into several, such as `spider-man`) can't match a field that isn't stored. An id the
source doesn't return fails the call with `backend_error`. Re-upsert a document when its text changes, or phrase checks
and highlights will disagree with the index. `compact()` still needs every indexed field in `stored`, and
`upsertChanged` compares stored fields only.

#### Private S3-compatible buckets (v2)

`s3FetchV2` is a `fetch` that signs requests with AWS Signature Version 4. Pass it to `openCdnSearchIndex` (or
`httpChunkStore`) and a server can search an index in a private bucket on AWS S3, Hetzner, Ceph, MinIO or another
S3-compatible service, without a copy on its own disk:

```ts
import { openCdnSearchIndex, s3FetchV2 } from '@edge-search/segments';

const jobs = openCdnSearchIndex('https://my-bucket.fsn1.your-objectstorage.com', schema, {
  name: 'jobs',
  fetch: s3FetchV2({
    region: 'fsn1', // `auto` on R2
    accessKeyId: process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!, // plus `sessionToken` for temporary credentials
  }),
});
await jobs.search({ q: 'nurse' });
```

Build the index locally with `es-segments build --format v2 --target ./index` and upload the contents of `./index` with
any S3 tool, `<name>/CURRENT` last.

The URL is the bucket's, in either addressing style (`https://bucket.host` or `https://host/bucket`), plus any folder
the index is in. Keep the credentials on a server: whoever can sign can read the whole bucket. Each search reads over
the network until its pages are cached, so run the service near the bucket and give `sharedCacheBytes` room. On AWS,
give the key `s3:ListBucket` as well as `s3:GetObject`; without it a missing index answers 403 and throws instead of
reading as empty.

CLI: `es-segments build | attach | compact | merge | gc | info` (see [segments-design.md](segments-design.md)).

### `@edge-search/worker`

A deployable Worker. See [`packages/worker/wrangler.example.jsonc`](../packages/worker/wrangler.example.jsonc) and
[docs/worker.md](worker.md) for the HTTP API, auth, RPC, ingestion and exports.

### `@edge-search/hybrid`

Keyword + vector search over any backend ([hybrid.md](hybrid.md)). `HybridIndex` implements `SearchIndex`.

```ts
import { HybridIndex, workersAiEmbedder, MemoryVectorStore } from '@edge-search/hybrid';

const ix = new HybridIndex<Clip>({
  keyword, // any SearchIndex: the source of truth
  spaces: [{ name: 'text', store: env.VEC, embedder: workersAiEmbedder(env.AI), embed: ['caption', 'transcript'] }],
  tenant: { field: 'ownerId', mode: 'filter' }, // or 'namespace'
  metadata: { videoId: 'string', duration: 'number' },
  fusion: { k: 60, keywordWeight: 1, fallbackWeight: 0.25, candidates: 50 },
  defaultMode: 'hybrid',
  vectorBatch: 1000,
});
await ix.search({
  q,
  filters: { ownerId },
  hybrid: { mode, weights, k, fallbackWeight, candidates, vectors, minScore, explain },
});
await ix.upsert(docs); // → { count, …, vectors: { text: { upserted, deleted, embedded, mutationIds } } }
await ix.remove(ids);
await ix.setVectors('frames', [{ id, values }]); // → { upserted, missing, … }
await ix.indexVectors(storedDocs); // embed + write vectors only
await ix.backfill(asyncPagesOfDocs); // streamed backfill
await ix.vectorStatus(); // describe() per space
ix.requiredMetadataIndexes();
ix.setupCommands({ text: 'clips-text' });
```

| Space option                      | Meaning                                                                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                            | `[a-z][a-z0-9_]*`, not `keyword`                                                                                                                |
| `store`                           | a Vectorize binding (or any `VectorStore`)                                                                                                      |
| `embedder`                        | `workersAiEmbedder(env.AI, { model, dimensions, batchSize, maxChars, queryPrefix, … })` or your own `{ model, dimensions, embed(texts, kind) }` |
| `embed`                           | fields (or a function) giving the text to embed; default: the schema's text fields                                                              |
| `vectorField`                     | document field with a vector you computed (stripped before the keyword write)                                                                   |
| `dimensions`                      | required without an embedder                                                                                                                    |
| `weight`, `minScore`, `onMissing` | fusion weight (1), drop weaker matches, `'keep'` / `'delete'` the stored vector when an upsert has none                                         |

Also exported: `MemoryVectorStore` (exact, Vectorize semantics, for tests and local dev), `hashEmbedder` (deterministic
test embedder), `weightedRrf`, `translateFilters`, `vectorMetadata`, `WORKERS_AI_MODELS`, `VECTORIZE_LIMITS`.

## Text helpers

`createAnalyzer(textOptions)` returns `{ terms(text), words(text), term(token), synonyms(term) }`; `tokenize(text)` uses
the default analyzer. Rules: Unicode letters/digits form words; lower-cased, accents stripped (NFKD); Chinese, Japanese,
Thai, Lao, Khmer and Myanmar runs are segmented with `Intl.Segmenter` (`cjk: 'bigrams'` for overlapping pairs
instead); a short English stop-word list (`DEFAULT_STOP_WORDS`, `stopWords: false` keeps all); light plural stemming
(`stemming: false` turns it off, `stemming: 'porter'` uses the Porter stemmer — see relevance.md before choosing it).
Also exported: `normalize`, `stem`, `porterStem`, `boundedDistance`, `typoBudget`, `bestCorrection`, `fuzzyTerms`
(every term of a sorted vocabulary within n edits), `deleteKeys` (SymSpell delete keys), `surfaceForm`, `highlight`, `parseQuery`, `normalizeFilters`, `encodeCursor` / `decodeCursor`,
`mergeFacets`, `reciprocalRankFusion`, `shardOf`, `hash53`, `gzip` / `gunzip`, `readNdjson`.

## Errors

All validation errors are `SearchError` with a stable `code`:

| code                                              | HTTP (worker) | when                                           |
| ------------------------------------------------- | ------------- | ---------------------------------------------- |
| `invalid_request`, `invalid_cursor`               | 400           | malformed request / cursor from another query  |
| `not_filterable`, `not_sortable`, `not_facetable` | 400           | field not declared for that use                |
| `invalid_schema`                                  | 500           | schema rejected at construction                |
| `schema_mismatch`                                 | 409           | stored index built with an incompatible schema |
| `too_large`                                       | 413           | document or request too large                  |
| `backend_error`                                   | 502           | storage failure                                |

The worker adds `unauthorized` (401), `forbidden` (403), `rate_limited` (429) and `not_configured` (500/501).
