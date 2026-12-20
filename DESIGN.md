# edge-search — Architecture & Format v2 Design

Serverless full-text (and optional hybrid vector) search for Cloudflare Workers, browsers, and Node — backed directly by
Cloudflare R2, D1, or Durable Object SQLite with **no always-on search server**. Every backend implements the same
`@edge-search/core` `SearchIndex<D>` contract.

For detailed runtime internals of `memory`, `sqlite`, `sharded`, and `hybrid`, see
[docs/architecture.md](docs/architecture.md). For the original Format v1 segments specification, see
[docs/segments-design.md](docs/segments-design.md).

## 1. System Overview

```
 Client (Browser / Edge / Worker)
   ├── Zero-Worker CDN Mode ──► openCdnSearchIndex() ──► Cloudflare CDN PoP ──► R2 Custom Domain (immutable chunks)
   └── Worker Mode ───────────► @edge-search/worker (HTTP / Service-Binding RPC / Queues / Cron)
                                  ├── @edge-search/memory   (gzip NDJSON v3 snapshots in R2, ≤ ~50k docs)
                                  ├── @edge-search/sqlite   (D1 / Durable Object SQLite FTS5)
                                  ├── @edge-search/sharded  (scatter-gather over N shards)
                                  ├── @edge-search/segments (immutable R2 segments — Format v2 & v1)
                                  └── @edge-search/hybrid   (Vectorize + Workers AI RRF wrapper)
```

### Design Goals

1. **Zero always-on search infrastructure**: idle indexes cost only object/database storage; no managed cluster to size,
   patch, or keep warm.
2. **Bounded memory (128 MB Workers isolate safe)**: no hot query path buffers an entire index or object; all raw pages
   and decoded structures live inside a single byte-accounted LRU (`SharedPageCacheV2`).
3. **Zero-compromise search semantics**: BM25 with field weights, strictly positive IDF under boosts, exact filters,
   exact facets (including disjunctive facets), 100% exact sorts, prefix completion, Damerau-Levenshtein typo tolerance
   (including first-letter typos), phrases, exclusions, synonyms, geo radius & distance sort, highlights/snippets, and
   stable cursors.
4. **CDN-native economics**: immutable, content-addressed, page-aligned binary segments turn Cloudflare CDN PoPs into a
   distributed read tier so interactive queries can run directly from the browser with zero Worker invocations.

## 2. `@edge-search/segments` Format v2 Architecture

Format v2 (`packages/backend-segments/src/v2/`) redesigns the R2 segments backend from first principles to cut storage,
cold I/O round trips, R2 Class A/B operations, and Worker CPU by 10×–1,000×+ over SQLite/D1 and Format v1 while
improving ranking accuracy and keeping 100% generic, schema-driven execution.

### 2.1 File Layout & Atomic Commits (`format.ts`, `builder.ts`)

Each immutable segment consists of **1–2 objects** (down from ~12 files/segment in Format v1):

- **`<prefix>/CURRENT`**: single JSON `InlineManifestV2` object read in **1 GET** (no pointer → manifest hop). Holds
  `generation`, live `docs`, segment list with sizes, `hotHeaderLen`, and inline tombstones (spilling to `.del` only
  above 16 KiB). Swapped atomically via conditional `etagMatches` PUT.
- **`<prefix>/seg/<id>.eseg`**: self-contained index file with `Cache-Control: public, max-age=31536000, immutable`:
  - **Hot Header (`[0, hotHeaderLen)`)**: fetched in **1 parallel Range GET** on cold start and pinned in isolate cache.
    Embeds `meta` (schema, weights, primary sort, field stats), section directory, `dict_idx` (2-level dictionary root),
    `zones` (4,096-doc min/max zone maps), `fv` (facet value tables + exact corpus-wide totals), `docx` (32-doc block
    byte offsets up to 512 KiB ≈ 2M docs), `ids_idx` (sorted ID page index), and `typo` (compact front-coded binary
    vocabulary up to 1 MiB).
  - **Body sections**: `dict_leaves` (4 KiB front-coded leaves), `post` (BP128 text postings + Roaring/BP128 keyword &
    geo postings), `col_facets` (interleaved auto-packed facet lanes), `col_f.*` / `col_fm.*` (wide/multi-valued facets),
    `col_s.*` / `sv.*` (auto-narrowed sortable columns + string tables), `col_geo` (`f32` lat/lng pairs), `ord.*`
    (precomputed secondary sort permutations), `col_stamp` (only when non-dense), `ids` (sorted dual-53-bit-hash table),
    `ids_filter` (versioned Bloom filter over the same ID hashes, 18 bits/doc ≈ 0.02 % false positives; ID lookups
    read an `ids` page only for IDs the filter admits; absent in segments written before it existed),
    and optional inline `docs` (`inlineDocs: true` for deltas ≤ 2,048 docs → **2 R2 PUTs per delta**, 3 Class A ops
    total including manifest swap).
- **`<prefix>/seg/<id>.docs`** (standalone `EDOC2` file for larger base segments): 32-doc compressed blocks + trailing
  `docx` offset table.

### 2.2 Encodings & Data Structures

| Component       | Module        | Representation & Key Property                                                                                   |
| --------------- | ------------- | --------------------------------------------------------------------------------------------------------------- |
| Text postings   | `bp128.ts`    | 128-doc **BP128** bitpacked doc deltas + field masks + `u8` quantized BM25 `tfn` + **L0 (64-block) / L1** skip tables with exact block-max impact bounds |
| Filter/del sets | `roaring.ts`  | **Roaring bitmaps** (`Array` / `Bitmap` / `Run` containers) with zero-alloc AND/OR/ANDNOT, `nextSetBit`, and `toDenseBitset` |
| Dictionary      | `dict.ts`     | Flat 2-level UTF-8 front-coded leaves (~4 KiB) with 16-entry restart points searched directly on raw bytes (zero `TextDecoder` on misses) |
| Typo index      | `dict.ts`     | Length-bucketed 31-bit char-mask cold scan (~0.5 ms) + lazy TypedArray CSR **SymSpell** (`d=1` & `d=2`, ~0.01 ms warm, 0 extra RTTs) |
| Packed facets   | `columns.ts`  | Auto-packed sub-byte / 1B / 2B interleaved record array (e.g. 6 facets in ~3 B/doc) + wide `u32` multi-valued overflow; zero-closure container histogramming |
| Sortables & geo | `columns.ts`  | Auto-narrowed `U16`/`U32`/`I32`/`F64`/`Str`/`Mixed` columns, 4,096-doc `ZoneMap`s, `f32` geo (<0.002 km vs WGS84 `distanceKm`), and `ord.<key>` `u32[]` permutations |
| Stored docs     | `columns.ts`  | Schema-key-stripped bitmask tuples framed (`0x02` u16 / `0x03` u32) inside 32-doc `deflate-raw` blocks; **lazy per-slot `JSON.parse`** (`LazyDocBlock`) |
| Sync inflate    | `inflate.ts`  | Pure-TypeScript zero-dependency RFC 1951 `inflateRawSync` (stored, fixed & dynamic Huffman with 9-bit/6-bit tables; ~80–150 µs/block vs ~660 µs Web `DecompressionStream`) |

### 2.3 Decoupled 3-Phase Execution & Zero-Alloc Kernel (`engine.ts`, `kernel.ts`)

To eliminate `async`/`await` overhead inside inner posting loops and minimize cold R2 RTTs:

1. **Phase 1 (Hot Headers + Super-Coalesced Wave 2)**:
   - Wave 1 loads `<prefix>/CURRENT` and any uncached `.eseg` Hot Headers (`ParsedSegmentV2` is reused across warm
     queries with zero re-decoding via `withEntry()`).
   - Wave 2 coalesces `dict_leaves` + `prefix` leaves + all required columns (`col_facets`, `col_s.*`, `col_geo`,
     `ord.*`, external `.del`) into **one parallel `prefetchMany`** wave (skipping anything already in the decoded
     cache).
2. **Phase 2 (Postings Wave → 100% Synchronous Kernel)**:
   - Prefetches any uncached `post` ranges in one parallel wave, then executes `KernelV2` synchronously with zero
     Promises and reusable TypedArray scratch buffers:
     - Roaring filter algebra + zone-skipped range/geo filters.
     - Single-pass exact facet counting (or O(1) Hot-Header `fv` totals on clean unfiltered queries).
     - Adaptive **100% exact sorting** (`sortExact: true`): O(K) docID walk when matching `primarySort`, adaptive
       crossover to `ord.<key>` permutation walk with O(log N) cursor binary search, or primitive Top-K heap + ZoneMap
       pruning.
     - Block-Max WAND / MaxScore with per-term 1-block cache (`decodeBlockCached`) and zero-alloc linear sorted merge
       for multi-part prefix/synonym/typo clauses, primary-sort early-exit on text+sort queries, and strictly positive
       IDF (`Math.max(1e-6, idf(...))`) so boosted BM25 scores never sign-invert.
3. **Phase 3 (Page-Aligned `.docs` Hydration)**:
   - Reads `[start, end]` offsets synchronously from Hot-Header `hotDocx` (0 RTTs), checks `SharedPageCacheV2` for
     cached `LazyDocBlock`s, fetches misses via canonical page-aligned `readAlignedMany`, inflates synchronously with
     `inflateRawSync`, and `JSON.parse`s only the specific hit slots before highlighting and encoding stamp cursors.

### 2.4 Canonical Page-Aligned CDN Caching & Memory Budgeting (`store.ts`, `client.ts`)

- **`httpChunkStore` (`alignChunks: true`, default 64 KiB, configurable e.g. 256 KiB)** and **`PageReaderV2.readAlignedMany`**
  map every read onto fixed canonical byte boundaries (`Range: bytes=0-65535`, `65536-131071`, …). Distinct queries
  reading different offsets within the same chunk hit the **exact same Cloudflare Cache API and CDN PoP cache key**,
  delivering **95.16% CDN PoP hit rate** across cold browser sessions and **99.2% Zipf hit rate** in Workers.
- **`SharedPageCacheV2`** enforces a single unified `maxBytes` cap (`retainedBytes + decodedBytes <= maxBytes`) via an
  intrusive O(1) doubly-linked LRU across raw pages, decoded columns/bitmaps/postings, and `LazyDocBlock`s, protecting
  pinned Hot Headers from eviction.

### 2.5 Columnar Rollups & Compressed Blob Packs (`rollup.ts`, `blob-pack.ts`)

- **`computeRollups` / `computeMultiSegmentRollups`**: generic single-pass 1D/ND group-by counts, distinct
  cardinalities, and rolling time-window histograms over Format v2 columnar slices (replacing SQLite rollup triggers
  and full-table scans).
- **`BlobPackWriter` / `BlobPackReader` (`EBPK1`)**: content-addressed compressed block packs (32–128 blobs per
  `deflate-raw` block) that cut R2 Class A writes 50×–500× while supporting 1-Range-GET pointer reads.

## 3. Verified Results Summary

Measured on 198,646 real job postings against an exact reference oracle (full methodology & tables in
[docs/benchmarks.md](docs/benchmarks.md) and [docs/costs.md](docs/costs.md)):

- **Storage**: `40.9 MB` (`206 B/doc`, 4.3× smaller than D1 `176.5 MB`).
- **Warm Zipf(0.9) latency**: `2.36 ms` p50 / `7.15 ms` p95 local (`5.49 ms` CF-calibrated p50; `2.80 ms` CPU p50).
- **Oracle accuracy**: `0.9933` NDCG@10 (`0.9959` unseen adversarial), `100.0%` exact sorts, `0` filter violations,
  `0.0%` total & facet MAPE.
- **Memory**: `26.3 MB` V8 heap + `60.4 MB` ArrayBuffers = `86.8 MB` peak under `--max-old-space-size=96` (compliant
  with 128 MB Workers isolates); `6.13 MB` in browser CDN mode.
- **Cost (zero free-tier list prices, 1.14M-doc scale)**: `$0.296/mo` Worker-embedded at 540k q/mo (56× cheaper than D1
  `$16.63/mo`), down to `$0.0066–$0.041/1M` @ 10M q/mo and `$0.0007–$0.0041/1M` @ 100M q/mo in Zero-Worker CDN mode.
