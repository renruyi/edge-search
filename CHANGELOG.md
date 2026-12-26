# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).
All packages share one version.

## [Unreleased]

### Added

- **segments** v2: `s3FetchV2`, a `fetch` that signs requests for a private S3-compatible bucket (AWS S3, Hetzner, Ceph,
  MinIO, R2's S3 API). `openCdnSearchIndex` and `httpChunkStore` accept it as `fetch`, so a server can search an index
  in a private bucket without a copy on its own disk. No new dependency.

## [0.5.4] - 2026-12-26

### Added

- **segments** v2: `documents` option on `SegmentsV2Index` and `openCdnSearchIndex`, a source of document fields that
  `schema.stored` leaves out (DuckDB, Parquet, object storage, an API). Phrase checks, highlights, `hit.doc` and `get`
  read them by id, so long text doesn't have to be stored twice. Thanks to `@tacman` (#23, #24).

### Fixed

- **segments** CLI: `es-segments build` no longer splits NDJSON input on U+2028 / U+2029 inside JSON strings, which failed
  valid documents with `Unterminated string in JSON`. Thanks to `@tacman` (#22).
- **segments** v2: phrase queries no longer mark `totalExact: true` (or under-count) when phrase verification stops
  early after filling the requested page without checking every candidate.

## [0.5.1] - 2026-12-20

### Fixed

- **segments** v2: `SharedPageCacheV2` no longer shares in-flight fetch promises across `PageReaderV2` instances by
  default on Cloudflare Workers (`navigator.userAgent === 'Cloudflare-Workers'`), preventing cross-request promise
  rejection errors under `handle_cross_request_promise_resolution` while still sharing resolved cached page bytes.
  Override with `new SharedPageCacheV2(maxBytes, { shareInflight })` or `PageReaderV2Options.shareInflight`.

## [0.5.0] - 2026-12-20

### Added

- **segments** v2: per-segment document-ID filter (`ids_filter` section, versioned Bloom filter over the ID hashes,
  default 18 bits per document ≈ 0.02 % false positives, 2.25 bytes per document). `locateIdsV2` (used by `get`) and the
  tombstone search of `upsert` / `remove` / compaction skip a segment's `ids` pages for IDs its filter rules out: a batch
  of 1,000 new IDs no longer reads (nearly) every `ids` page of every segment. New option `idFilterBitsPerId`
  (`SegmentsV2Index`, `SegmentBuilderV2`, `appendDeltaV2`, `compactV2`; `0` = no filter). Backward compatible:
  segments without the section, or with a filter version a reader does not know, use the `ids` table as before; merges
  write filters, so older indexes gain them as they compact. Older readers ignore the new section.

### Fixed

- **worker** (security): API keys limited to some indexes could `/ingest` any object in the shared R2 bucket (another
  index's sources, snapshots or staging — then search it) and `/export` over any prefix. They are now confined to the
  index's `stagingPrefix` (new option, default `staging/<index>/`) and `exports/<index>/`; keys for every index are
  unchanged. docs/worker.md listed the write routes as admin-only; corrected.
- **segments**: a `-word` or `-"phrase"` exclusion of a text term whose postings span more than one 128-document
  block (format v1) read the skip table with the keyword layout and failed with `backend_error` (garbage read range).
- **segments** v2: a posting block, skip table, keyword bitmap, sort / facet / geo column or tombstone set missing from
  the page cache during the synchronous kernel phase (evicted under a small page budget, or never prefetched for
  postings over the contiguous-cache threshold) no longer reads as "end of list" / "no data", which silently dropped
  `-word` exclusions, matches, filters, sort values and deletions (a text query whose skip table was missing could
  also hang). The engine records every miss, fetches the ranges and re-runs the phase (at most 2 times), then fails with `too_large`;
  partially decoded keyword bitmaps are no longer cached. `get()` re-reads evicted tombstones instead of returning
  deleted documents.
- **worker**: a malformed percent-encoded document id, a JSON body that is not an object (`null`, a number,
  an array), a non-string `prefix` / `keys` in `/ingest` and a non-numeric `limit` / `page` / `k` in the query string now
  answer 400 instead of 500. `checkConfig` rejects non-object index entries, fractional shard counts, invalid or
  duplicate hybrid space names, a negative `cacheTtl` and a non-array `corsOrigins`.
- **segments**: the HTTP store protocol (`handleStoreRequest` / `httpStore`) answers a missing object on a ranged read
  with 404 and malformed keys, numbers or JSON bodies with 400 instead of 502, so the client fails at once instead of
  retrying for ~30 s; a non-numeric `small` limit no longer bypasses the size check; `httpStore` reports 413 as
  `too_large` and no longer sleeps after its last retry.
- **segments**: `httpStore` aborts the multipart upload itself when a part upload or the complete fails (callers such as the v1 builder never
  called `abort()`), and a complete whose response was lost no longer fails the build: before each retry and after
  the last failure the client checks the object with the new `HEAD /o/<key>` route and accepts it at the expected size.
- **segments**: the HTTP store's `GET /list` collected the whole listing in memory and answered it in one response. It
  now takes optional `limit` (≤ 1000) and `cursor` and answers one page `{objects, cursor?}`; `httpStore` follows the
  cursors. Without `limit` (older clients) it still answers the whole listing as a bare array, streamed page by page;
  the new client accepts that shape from older handlers.
- **segments**: `countingStore` counts string writes in UTF-8 bytes (was UTF-16 code units).
- **segments**: `PageReader.readExact` (stored document blocks) rejects a short read from the store instead of caching
  the truncated bytes, like page reads already did.
- **segments**: `mergeSegments(ix, [])` throws `invalid_request`; it used to commit an empty segment with an infinite
  stamp base in front of the oldest segment.
- **segments**: `es-segments` rejects non-numeric or out-of-range numeric flags (they became `NaN`), requires `--metas`
  for `attach`, and checks `build --metas <file>` before building instead of after; `--help` lists `--rewrite` and
  `--max-segment-docs` for `merge`.
- **segments**: `fsStore` writers and `fileSpill` runs report file errors (EISDIR, ENOSPC, …) from `write` / `close`
  instead of crashing the process with an unhandled stream `error` event.
- **core**: `mergeSorted` returned one element for a `limit` of 0 (or less); it now returns an empty list.
- **sharded**: collapsed searches returned an empty `partial` response when every shard failed; they now throw `backend_error`
  like non-collapsed searches.
- **segments** v2: range filters on sortable fields holding both numbers and strings no longer drop string
  values that match a numeric bound (zone maps pruned them).
- **segments** v2: `-word` and `-"phrase"` exclusions of text terms with more than 128 postings now exclude
  the right documents (their postings were decoded with the keyword layout).
- **segments** v2: `primarySort` / `secondaryOrders` keys without `dir` default to `'asc'` instead of
  throwing on the first write.
- **segments** v2: `BlobPackReader.get()` returns the last value of a key added twice to one pack, matching
  the pointers returned by `BlobPackWriter.commit()` (it returned the first).
- **segments** v2: `decodeBlobPointer()` rejects non-decimal parts (`''`, `0x20`, `1e1`) instead of
  coercing them with `Number()`.
- **segments** v2 rollups: `whereEq: { value: '' }` on a packed facet that also holds a literal `""` now
  matches missing values too (it matched only the literal `""`).

## [0.4.0] - 2026-12-06

### Added

- **`@edge-search/segments` Format v2** (`SegmentsV2Index`, subpath `@edge-search/segments/v2`, and all building blocks
  re-exported from `@edge-search/segments`):
  - 1–2 file immutable segment format (`.eseg` + `.docs`, or 1 inline `.eseg` for small deltas ≤ 2,048 docs → 3 R2 Class
    A ops per churn batch) with inline `CURRENT` manifest (`1 GET` cold open, atomic `etagMatches` swap, immutable CDN
    cache headers).
  - Compact encodings: **BP128** bitpacked postings with L0/L1 block-max skips and `u8` quantized BM25 `tfn` (strictly
    positive IDF floor preventing boost sign inversion); **Roaring bitmaps** (`Array` / `Bitmap` / `Run`) for dense
    keyword filters, geo cells, and tombstones; interleaved auto-packed facet lanes (~3 B/doc for 6 facets) + wide
    multi-valued columns; auto-narrowed sortable columns (`U16`/`U32`/`I32`/`F64`/`Str`/`Mixed`) with 4,096-doc zone
    maps, `f32` geo, and precomputed `ord.<key>` secondary sort permutations (100% `sortExact: true`).
  - Zero-dependency pure-TypeScript synchronous RFC 1951 **`inflateRawSync`** (~80–150 µs/block vs ~660 µs Web
    `DecompressionStream`) + per-doc framed 32-doc `.docs` blocks (`LazyDocBlock`) parsing only requested hit slots.
  - Hot-Header compact binary **`TypoVocabV2`** with length-bucketed 31-bit char-mask cold scanning and lazy TypedArray
    CSR **SymSpell** (`d=1`, `d=2`) for ~0.2 ms warm typo queries (including first-letter typos, 0 extra R2 RTTs).
  - Decoupled 3-phase execution (`executeSearchV2`) + zero-allocation synchronous TypedArray kernel (`KernelV2`) with
    Block-Max WAND / MaxScore, primary-sort early-exit, per-term 1-block caching, zero-alloc multi-part sorted merge,
    and zero-closure Roaring facet histogramming.
  - **Unified O(1) LRU `SharedPageCacheV2`** accounting for both raw `ArrayBuffer` pages and decoded views (columns,
    bitmaps, contiguous hot postings, `LazyDocBlock`s) under a single strict `maxBytes` cap, protecting pinned Hot
    Headers; verified under `node --max-old-space-size=96` (86.8 MB peak on 198,646 real docs).
  - **Zero-Worker Browser / Edge CDN client (`openCdnSearchIndex`)** over canonical page-aligned `httpChunkStore`
    (64 KiB / 256 KiB aligned `Range` chunks, 95.16% CDN PoP hit rate across 50 cold browser sessions, 6.13 MB browser
    RAM).
  - **Columnar rollups (`computeRollups`, `computeMultiSegmentRollups`, `mergeRollups`, `rollupViewFromEseg`)**:
    single-pass 1D/ND group-by, distinct cardinalities, and rolling time-window histograms with zero DB ops.
  - **Compressed Blob Packs (`BlobPackWriter`, `BlobPackReader`, `EBPK1`)**: content-addressed 32–128-blob compressed
    packs slashing R2 Class A writes 50×–500× with 1-Range-GET pointer reads.
  - Lifecycle helpers: `upsertChanged()`, tiered `compact()`, `gc()`, `clear()`, `stats()`, and `es-segments` CLI
    `--format v2` support (`build` / `info` / `compact` / `gc`).
- **`@edge-search/segments` Format v1** (`SegmentsIndex`, preserved intact): immutable index segments in R2 for 100M+
  documents, ranged GETs with bounded memory, block-max / MaxScore pruning, offline builder CLI (`es-segments`), and
  Worker HTTP store protocol (`handleStoreRequest`). Measured at 10M and 100M documents on R2
  ([benchmarks](docs/benchmarks.md#segments-backend-r2)). See [docs/segments-design.md](docs/segments-design.md).
- **Worker (`@edge-search/worker`)**: `backend: 'segments-v2'` (and `backend: 'segments'` with `segments: { version: 2 }`)
  alongside `backend: 'segments'` (v1), `/v1/indexes/:name/store/…` for offline builds, and cron compaction + GC.
- **Benchmarks & verification**: `bench/visajobs` real-corpus (198,646 docs) exact-oracle verification suite (Baseline A
  2-shard D1 vs Baseline B `segments` v1 vs Format v2 Worker & Zero-Worker CDN, unseen adversarial audit, hard memory
  verifier, zero-free-tier cost model), `bench/segments` 10M/100M suite, and `v2-relevance.test.ts` relevance regression
  gates (`NDCG@10 = 0.921–0.923` main, `0.890` first-letter typos, boosts + exact geo).
- THIRD_PARTY_NOTICES: tinyqueue (ISC), ported for the segments top-k heap; design references (Lucene, Tantivy,
  block-max WAND / MaxScore, Pagefind).

## [0.3.0] - 2026-12-03

### Fixed

- sqlite: after `refreshStats()`, an unfiltered faceted query on an index no larger than `window` returned empty facet
  counts from the second search on (the window was skipped, but the precomputed counts were only read for indexes
  larger than the window). Small indexes now keep counting in the window; whenever the window is skipped the
  precomputed counts are used.
- sqlite: `rankWindow` counted rowids, not documents. After deletes left gaps in the rowids, the window
  (`max(rid) − N`) held far fewer than N documents, so many documents could never be returned by relevance-ranked
  queries while `total` still counted them (measured on a production job-board shard: 29% of documents). The boundary
  is now the rowid of the N-th most recent document, stored by the new `refreshRankWindow()` (also run by
  `refreshStats()`) and estimated from the rowid density until then. The window now applies only to broad queries
  (more matches than `window`); narrow queries are ranked in full, and a broad query whose window can't fill the page
  is re-ranked without it. Responses ranked within the window carry `meta.rankWindowed: true`.
- sqlite: extrapolated `total` (and the scaled facet counts of broad queries) used the rowid span, not the document
  count: on shards where deletes left gaps in the rowids, totals of queries matching more than `window` documents came
  out too high (a production shard with 572k documents over 769k rowids: 1.34×; a test shard with 2,666 documents over
  4,000 rowids: 997 for 666 matches). `refreshStats()` now also stores a rowid → document-count histogram (256
  buckets, counted in its existing pass; with no facet fields it now reads every document once), and the estimate
  counts the documents the window spans with it (same test: 665). Each isolate reads the histogram once per refresh,
  only in a broad search (+1 row there); other searches read no extra rows (checked on D1). Until the first refresh
  the rowids are assumed gap-free, as before.
- sqlite: a sort cursor whose key value is NULL before the last sort key bound one parameter too many ("column index
  out of range" on the next page).

### Added

- Moving shards online: `DualWriteIndex` (core; modes `off` / `dual` / `new`, reads from a chosen side) and
  `compareSearches` (the same searches on two indexes: totals, top-N ids, facets); sqlite `exportRows` /
  `exportPages({ after })` / `export({ after })` (resumable, rowid order), `getRows`, `sampleRows`, `copyable()`;
  `moveChunk` jobs `copy` (keeps the source's rowid order, so "newest" stays the same), `reconcile` (missing /
  changed written, extras removed), `verify` (ids both ways, bodies, an (id, body) digest per side, counters),
  `pruneChunk`, `sampleCheck` — bounded chunks with a JSON cursor. Worker: index option `move` on `d1` indexes
  (same shard count or N → k × N), `GET /move`, `POST /move/copy | reconcile | verify | prune` (cursor re-entry or
  `queue: true`), `/move/sample`, `/move/compare`, RPC `move()`. Procedure and N → 2N resharding in
  docs/sharding.md. Tests: node:sqlite units, the contract over `DualWriteIndex` (sqlite, and D1 → Durable Objects),
  D1 moves in every mode and an in-place 2 → 4 reshard.
- Disjunctive facets: `disjunctiveFacets: true | string[]` counts a facet without the filter on its own field
  (multi-select filter UIs), in the same request and round trip. Memory: one more match pass; sqlite: one more window
  statement per disjunctive facet with an active filter (measured rows read and latency in api.md); sharded: per
  shard, summed. Worker GET: `disjunctiveFacets=1|a,b`. Contract tests on every backend.
- Typos in the first letter (`xoftware`, `oftware`, `osftware` → software) for words of ≥ 5 letters; a
  same-first-letter correction wins ties on edits. Option `firstLetterTypos` (sqlite, default true). Relevance: the
  main judged set is unchanged (NDCG@10 0.918 / 0.931 / 0.933); a new first-letter typo set goes from
  0.474 / 0.457 / 0.428 to 0.890 / 0.949 / 0.949 (memory / sqlite / sharded), guarded in CI.
- Analyzer option `stemming: 'porter'`: the Porter stemmer (the `stemmer` package, MIT) instead of plural folding.
  Opt-in: on the judged sets it loses to plural folding (main set NDCG@10 0.918 / 0.931 / 0.933 → 0.913 / 0.919 /
  0.921, first-letter typo set 0.890 / 0.949 / 0.949 → 0.689 / 0.710 / 0.722; see docs/relevance.md).
  `pnpm relevance --stemming=porter` runs the evaluation with it.
- `@edge-search/core`: `fuzzyTerms(sortedVocabulary, word, maxEdits)` and `deleteKeys(word, maxDeletes)`.
- `bench/local/typo-vocab.ts` (typo corrections on a 10k–100k-term vocabulary on local D1: refresh cost, rows read,
  round trips, accuracy), `bench/local/fuzzy-vocab.ts` (memory backend candidate search, before vs after).
- THIRD_PARTY_NOTICES.md (MiniSearch, SymSpell, cyrb53) and a "Third-party code" section in the README.
- Result grouping: `collapse: { field, depth? }` returns the best hit per value of a keyword field with
  `hit.group = { value, count }`; `total` and cursors count groups, `meta.matches` counts documents. Exact in memory;
  sqlite groups the first `depth` matches in result order in the same round trip (+360–815 rows read on D1 at 50k
  documents) and says so with `collapseExact: false` when the matches did not fit; sharded merges groups across
  shards (counts summed). Worker GET: `collapse=field&collapseDepth=n`. Contract tests on every backend.
- Worker: scoped API keys in `SEARCH_API_KEYS` (JSON: `indexes`, `ops` read / write / admin, `key` or its `sha256`,
  `rateLimit`), per-key rate limits through the Workers Rate Limiting binding (`rateLimits.keys` default,
  `rateLimits.anonymous` per IP for public searches; 429 `rate_limited`). `SEARCH_ADMIN_KEYS` / `SEARCH_KEYS` work as
  before. Index listings show only the key's indexes. New module `auth.ts` (exported: `authenticate`, `authorize`,
  `rateLimit`).
- `bench/local/d1-proxy.ts` (a Miniflare D1 for cost measurements from Node) and cost scripts
  `disjunctive-cost.ts`, `typo-cost.ts`, `collapse-cost.ts`; a first-letter typo set in the relevance evaluation.
- `@edge-search/core` streaming helpers: `gzipStream` / `gunzipStream`, `readLines` (bounded line length),
  `ndjsonStream`, `readBounded` / `limitBytes`, `putStream` (unknown-length stream → R2, multipart), `BlobWriter`,
  `blobStream`, `readNdjsonObject`. `BlobStore` gains optional `createMultipartUpload` (an `R2Bucket` has it).
- `@edge-search/memory`: `MemoryIndex.fromStream`, `loadIndex`, `snapshotLines()`, `export()`; `loadSnapshot` is
  deprecated (v2 only, buffered).
- `bench/local/memory-peak.ts` (smallest heap each snapshot load / save completes under, v2 vs v3) and a guard test.

- `@edge-search/hybrid`: hybrid keyword + vector search. `HybridIndex` wraps any index with Cloudflare Vectorize
  vector spaces (Workers AI embeddings — six known models — or vectors you supply on write and query), runs both
  sides in parallel and fuses them with weighted reciprocal rank fusion (partial-match keyword fallbacks
  down-weighted). Tenant scoping by metadata filter or namespace, required on every search and re-checked on every
  vector hit; filters pushed into Vectorize metadata where possible, checked on candidates otherwise; the keyword
  index stays the source of truth (stale vectors are dropped at query time); idempotent writes batched within
  Vectorize limits; `setVectors`, streamed `backfill`, per-isolate query-embedding cache; `MemoryVectorStore` (exact,
  Vectorize semantics) for tests and local development. Docs: docs/hybrid.md.
- Worker: `hybrid` index option; `hybrid` search options over HTTP and RPC; `POST /vectors` (NDJSON stream),
  resumable `POST /vectors/backfill` (self-continuing through the queue), `GET /vectors/status`; RPC `setVectors`,
  `backfillVectors`, `vectorStatus`.
- `examples/video-clips`: a per-user video clip library with hybrid search; `pnpm relevance:hybrid` (judged clip set:
  NDCG@10 paraphrased 0.28 → 0.83, exact 0.66 → 0.96, keyword → hybrid with bge-base-en-v1.5).

### Changed

- Typo candidates come from proven algorithms instead of scans:
  - memory: `fuzzyTerms` walks the sorted vocabulary as an implicit trie (adapted from MiniSearch's `fuzzySearch`,
    MIT, with adjacent swaps as one edit) instead of computing an edit distance per vocabulary term. Same candidates
    (checked against the scan), no extra memory; per typo 7.3 → 1.0 ms at 50k terms, 87 → 6.3 ms at 500k
    (`bench/local/fuzzy-vocab.ts`). A first-letter typo is now any single edit at the first letter (was four
    two-letter patterns).
  - sqlite: symmetric-delete keys (SymSpell, MIT): `refreshTerms()` stores each vocabulary term's keys (its first 7
    letters with up to 2 deleted; up to 1 for words of ≤ 5 letters) in a new `<p>_tkeys` table, and a correction reads
    the typed word's keys — a few B-tree ranges, a typo anywhere including the first letter. Replaces the
    (first letter, length) range scan and the second-letter key: every correction is 3 round trips (first-letter typos
    were 4) and reads far fewer rows on large vocabularies: local D1, 100k-term vocabulary, a typo search 5,068 → 574
    rows read, p95 280 → 73 ms, 93.0% → 94.5% corrected (`bench/local/typo-vocab.ts`). `refreshTerms()` writes
    ≈ 25 rows per new term (once; unchanged terms write nothing) and returns `added` / `removed` counts.
- sqlite storage format 3: the typo key table is added in place when an index is opened, and the vocabulary is emptied
  so the next `refreshTerms()` rebuilds it with keys (until then corrections scan the live vocabulary, as for an index
  never refreshed). Indexes at the unreleased format 2 (a `lead2` column) migrate the same way; their `lead2` index is
  dropped. Older releases refuse to open a format-3 index.
- Worker: the routes behind the admin keys are now two operations (`write`: documents, delete, ingest, vectors,
  backfill; `admin`: stats, maintenance, export, snapshot, vector status); legacy admin keys hold both, so nothing
  changes for them.
- sqlite: exact sorts of broad queries (more matches than `window`, up to `sortScanLimit`) walk the first sort key's
  B-tree index and stop once the page is provably complete, instead of sorting every match. Rows read drop from
  ≈ 3–4 to ≈ 1–1.5 per match, and cursor pages resume the walk at the cursor's value. Local 700k-document shard:
  a 8k-match filter sorted by date 37.5k → 17.5k rows, 44 → 13 ms; five cursor pages 187k → 95k rows. Falls back to
  the full sort when the first key has no index, matches are sparse, or the page ends in NULL keys.
- sqlite: nearest-first (`_distance`) sorts of broad `near` queries sort only the matches within a smaller circle
  sized to hold ≈ 3 pages (cursor pages start at the cursor's distance), widening once before falling back to the full
  sort. Exact at any match count (previously window-sorted beyond `sortScanLimit`). Local 700k-document shard: 12k
  matches 39.6k → 7.8k rows, 61 → 23 ms; five cursor pages 198k → 43k rows.
- sqlite: a search sends one statement fewer: the data version, document count and `facets_at` are read as scalar
  columns of the window statement instead of a separate `_meta` statement (it stays a statement of its own only when
  there is no window statement). A search was already one round trip in the common case.
- sqlite: opening an existing index (a cold isolate) costs one statement instead of three sequential round trips
  (`sqlite_master` probe, full `_meta` read, `CREATE INDEX IF NOT EXISTS` per sort index). The sort indexes that exist
  are recorded in `_meta.indexes`; `CREATE INDEX` runs only when an index is missing from that list.
- sharded: a shard that fails fast is retried once while at least half of its `timeoutMs` is left;
  `meta.shards[i]` says `timedOut` / `retried`; a search in which every shard failed throws `backend_error` instead
  of returning an empty `partial` response. A slow shard on a cursor page already gave partial results (regression
  test added); the shard resumes from its own cursor on the next page.
- sharded: `meta.shards[i]` also carries the shard's `rowsRead`, `statements`, `roundTrips` and plan flags
  (`sortExact`, `rankWindowed`, `fallback`) next to its time (`took`).
- sqlite: `refreshTerms()` is incremental: it writes only vocabulary rows (and delete keys) of terms that appeared or
  disappeared, and document counts that moved by more than 25% (the count only breaks ties between equally close
  corrections), instead of deleting and re-inserting every term. Local 700k-document shard, unchanged index: 33.6k →
  1 row written per refresh (rows read 289k → 560k: the new vocabulary is aggregated for the comparison and for the
  insert).
- **Streaming I/O everywhere in Workers** (128 MB isolates): no path reads or writes a whole object or body into
  memory any more. See the [memory budget](docs/architecture.md#memory-budget).
  - Memory snapshots use **format v3**, gzipped NDJSON streamed both ways (header, one line per document, posting
    chunks, trailer): saves upload 8 MiB multipart parts as they are produced, loads build the index as lines
    arrive. Peak heap of a 20k-job-posting load: 94 MB → 64 MB (index alone: 56 MB); 40k: 173 MB (+67 MB of
    buffers) → 116 MB. v2 snapshots are still read; unknown versions are rebuilt from the source as before.
  - Worker: memory sources, R2 ingestion and exports stream (gunzip / gzip and NDJSON line by line, multipart
    uploads); ingestion batches by documents and bytes.
  - HTTP request bodies: `maxBodyBytes` config (default **10 MiB**, previously a 50 MB `Content-Length`-only check),
    enforced on the bytes read; NDJSON uploads are parsed as they arrive.
  - sqlite `upsert` sends each round trip as soon as it is serialized instead of serializing the whole call first;
    `refreshStats` folds shard results without intermediate copies.

## [0.2.0] - 2026-12-03

### Fixed

- Cursor paging of boosted queries repeated (or skipped) hits across pages when the recency origin defaulted to
  "now": each page recomputed "now", so boosted scores drifted in their last digits and the cursor comparison let the
  previous page's last hits back in. Affected every backend; most visible on sharded indexes. Cursors now pin the time
  boosts are computed at (`t`), the sharded backend sends the pinned origin to every shard, and sqlite cursors also
  pin the re-scoring window size (`d`), so every page re-scores the same candidates. Regression tests: a contract test
  (all backends, including D1 and Durable Object SQLite) and multi-page sharded walks.

### Added

- Ranking boosts: recency decay on a date field (`exp` / `gauss` / `linear`, bounded by `weight`) and numeric field
  boosts with a modifier and a cap, multiplied with BM25. Schema defaults (`schema.ranking`) and per-request
  overrides (`boost`, `boost: false`). Exact in the memory backend; the sqlite backend re-scores the top `depth` BM25
  candidates per shard; works with sharding, `rankWindow` and cursors.
- Geo: `schema.geo` point fields, `near: { lat, lng, radiusKm }` radius filter, `_distance` sort and
  `hit.distanceKm`. The sqlite backend pre-filters with geohash cell tokens in the FTS index (index-friendly, no
  extra rows written) and checks the exact radius on numeric columns.
- Worker query string: `near=lat,lng,km`, `sort=_distance`, `boost=0`.
- Relevance checks for boosts (date-agnostic and intent sets) and geo (precision / recall).

### Changed

- Internal consumers install pinned release tarballs (`pnpm release:pack`, `scripts/update-edge-search.sh`, see
  [docs/releasing.md](docs/releasing.md)); the release workflow attaches them to the GitHub release.
- Scores keep 10 significant digits instead of 6 decimals (FTS5 clamps the IDF of very common terms to 1e-6, which
  made some scores round to 0).
- Contract test schema gains `updated`, `stars`, `lat`, `lng` fields.

## [0.1.0] - 2026-11-18

First release.

### Added

- `@edge-search/core`: backend-agnostic `SearchIndex` API, schema validation, Unicode analyzer with `Intl.Segmenter`
  segmentation for CJK / Thai, stop words, plural stemming and synonyms; query syntax (phrases, exclusions, prefix
  completion); keyword and range filters; facets; highlighting and snippets; stable cursors; result merging (k-way,
  reciprocal rank fusion); gzip and NDJSON helpers; a backend contract test suite (`@edge-search/core/testing`).
- `@edge-search/memory`: in-memory BM25 index with typo tolerance, prefix search, phrases, synonyms, filters, facets,
  sorting, cursors and versioned gzip snapshots in R2 (`openMemoryIndex`).
- `@edge-search/sqlite`: FTS5 backend for Cloudflare D1, Durable Object SQLite and `node:sqlite` — query-time BM25
  column weights, keyword filters in the FTS index, bounded match window for counts and facets, exact sorting up to a
  scan limit, typo correction via `fts5vocab` and a vocabulary table, "did you mean" suggestions, partial-match
  fallback, chunked JSON-bound writes within D1 limits, schema migrations, reindex, export, `rankWindow`.
- `@edge-search/sharded`: scatter-gather over N shards with hash routing, per-shard timeouts and partial results,
  score or RRF merging, per-shard cursors.
- `@edge-search/worker`: deployable Worker with HTTP API, API keys, CORS, edge caching, service-binding RPC
  (`SearchRpc`), Durable Object shards (`SearchShard`), R2 → Queue bulk ingestion, R2 exports and a maintenance cron.
- Benchmarks (local workerd D1 at 100k / 1M / 5M documents, 1 / 2 / 4 shards; remote D1 calibration at 100k),
  relevance evaluation (NDCG@10, P@5, MRR), examples, documentation, CI.

### Changed (from the in-repo prototype)

- `highlights: true` (matched terms) is now `matches: true`; `highlight` returns marked-up text.
- `filters` accept `{ any }`, `{ all }`, `{ not }` and ranges besides arrays (arrays still mean "all of").
- Memory snapshots use format v2 (older snapshots are rebuilt from the source automatically).

[Unreleased]: https://github.com/renruyi/edge-search/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/renruyi/edge-search/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/renruyi/edge-search/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/renruyi/edge-search/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/renruyi/edge-search/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/renruyi/edge-search/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/renruyi/edge-search/releases/tag/v0.1.0
