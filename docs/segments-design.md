# Design: R2 segments backend (`@edge-search/segments`)

Status: built (format 1). This document describes the backend as built; [§ Changes from the original design](#changes-from-the-original-design)
lists what measurement changed and why. Numbers: [benchmarks.md](benchmarks.md#segments-backend-r2).

## Why

Sharded SQLite scales storage linearly, but every query visits every shard and FTS5 scores every match on each, so
at 100M+ documents the cost per query (rows read × shards) and the fan-out dominate. Object storage is ~50× cheaper
than D1 per GB ($0.015 vs $0.75 per GB-month), R2 has no egress fees, and an immutable, query-optimized layout lets
a Worker read only the few kilobytes a query needs.

## Hard rules

1. **A Worker never reads a whole large object.** Every read of segment data is a ranged GET of page-aligned bytes;
   only the pointer (`CURRENT`, < 100 B) and the manifest (a few KB per segment) are read whole. Tests run the query
   suite against a store that throws on any read above 64 KiB.
2. **Memory per query is bounded by configuration, not by segment size** (see [§ Memory bound](#memory-bound)).
3. **Builds stream**: documents stream into segment objects, postings spill to sorted runs, uploads are multipart.
   Bulk builds run offline (Node CLI / a batch container), never inside a request.

## Layout

```
<prefix>/CURRENT                        {"gen": 17, "key": "<prefix>/manifest/0000000017-x1y2z3.json"}
<prefix>/manifest/<gen>-<nonce>.json    Manifest: generation, live doc count, next stamp, segments (newest first)
<prefix>/seg/<id>/post                  postings of every term, in dictionary order
<prefix>/seg/<id>/dict                  term dictionary: static B-tree, ≈ 16 KiB nodes, interior nodes contiguous
<prefix>/seg/<id>/typo                  typo candidates: top 2,048 terms by df per (first letter, length)
<prefix>/seg/<id>/docs, docx            stored documents: deflate-raw blocks of 32 + f64 block offsets
<prefix>/seg/<id>/c.<field>             doc-value columns: stamp (u32), sort / geo values (f64), facet ordinals (u8/u16/u32)
<prefix>/seg/<id>/zones                 min / max of every numeric doc value per 4,096 documents
<prefix>/seg/<id>/ids, idsx             (hash53, hash53', doc) sorted by hash + first hash of every 64 KiB page
<prefix>/seg/<id>/fv.<k>, fm.<k>        facet values (first-seen order, whole-segment counts, top 1,000)
                                        + multi-valued facet ordinals
<prefix>/seg/<id>/sv.<k>                sortable string values + their sort rank
<prefix>/seg/<id>/del.<gen>-<nonce>     tombstones: sorted u32 local doc numbers
```

A segment is a directory of objects rather than one object with sections: range reads cost the same, each section
streams to its own multipart upload while building, and tombstones can be replaced without touching the rest.

**Numbering.** Documents are numbered by insertion (`i`, oldest first) in stored blocks, columns, zones and ids, and by
`local = n − 1 − i` (newest first) in postings and tombstones, so every walk visits the newest documents first. Each
document carries a global **stamp** (insertion sequence) that merges keep; segments cover disjoint, ordered stamp
ranges (merges are adjacent-only). Cursors store stamps, so they survive merges.

**Postings** (per term, in `post`):

```
df ≤ 128:  [block]
df > 128:  [L0 entry × ⌈blocks / 64⌉][L1 entry × blocks][block]…
  L0 / L1 entry: lastDoc u32, data start / end u32, maxImpact u16, per-field max u8 × text fields
block (128 docs): doc deltas (varint), then for text terms a field mask (varint) per doc and one byte per set bit:
                  BM25's saturated tf  tf·(k1+1) / (tf + k1·(1 − b + b·len/avgLen))  quantized to 0…255 over 0…2.2
```

The score of a term in a document is `idf × term weight × Σ field weight × tfn`; idf is computed at query time from
the summed df of all segments (exact global statistics, unlike per-shard BM25), field weights stay query-time.
`maxImpact` is the block maximum of `Σ weight × tfn` at the build-time weights (tight bound); the per-field maxima
give a valid bound for any weights. Keyword filter values (`\u0001field\u0001value`) and geohash cells
(`\u0002cell`) are terms too, with doc-only postings.

**Columns** (one object per field, by insertion index): `stamp` u32 relative to the segment's base; 8 bytes per sortable
field (f64; strings as a tagged NaN carrying an `sv` ordinal; null as NaN); facet ordinals in the narrowest width that
fits the segment (u8 / u16 / u32; a u32 column marks multi-valued documents with the high bit + an offset into
`fm.<k>`); geo lat / lng f64. The benchmark schema stores 26 bytes per document; a state facet column is 1 MB per
million documents, so a sparse query reads it in one or two ranged GETs.

**Dense keyword terms** (filter values or trie buckets in ≥ 1/16 of a segment of ≥ 4,096 documents) are stored as a
bitmap of local doc numbers instead of a posting list — Roaring's dense-container idea: probing sparse candidates
against `remote: false` or `visa_sponsor: true` touches one or two pages instead of one block per candidate.

**Numeric range terms**: every numeric sortable value is also indexed as keyword terms at 7 precisions of an
order-preserving 32-bit key (top 32 bits of the double, sign-flipped; shifts 4, 8, … 28) — the trie encoding of
Lucene's legacy `NumericRangeQuery`, re-implemented. A range filter becomes the union of ≤ ~2 × 15 bucket terms per
level; only candidates in the two finest edge buckets read their column value. When that union is more than 4× denser
than the query's cheapest clause, the range is checked on the column instead.

## Query path (in a Worker)

1. **Manifest**: pointer + manifest, cached per isolate (`manifestTtlMs`, default 2 s; the bench uses 60 s).
2. **Terms**, all segments in parallel: the dictionary's interior nodes are prefetched in one read (they are
   contiguous), so each lookup is one leaf read. Prefix completion scans the leaves from the prefix (≤ 4,096 terms)
   and keeps the 50 most frequent; typo correction reads the (first letter, length ± budget) groups and keeps up to
   8 candidates within the edit budget; synonyms are looked up like terms.
3. **Plan per segment**: required clauses (each query word = a union of its expansions; each keyword filter value;
   geo cover cells), exclusions, tombstones, row predicates (ranges, radius), zone predicates. The skip data of every
   term (L0 + the first L1 group, plus the first data page) is read in one parallel round trip.
4. **Execution, range at a time** (`engine.ts`): a range is the current block of the cheapest required clause (the
   lead). Per range, async loads (blocks, columns) are issued together, then candidates are intersected, filtered and
   scored synchronously. Segments run concurrently and share one bounded top-k list:
   - **counting phase**: the first `countLimit` matches (default 10,000 in total, split across segments, ≥ 1,000 each) are counted exactly and the first
     `window` (1,000 in total, ≥ 200 per segment) give facet counts; no skipping, so totals and facets are exact for queries under the limits;
   - **block-max pruning**: afterwards, a superblock (64 blocks) and then a block whose summed upper bound cannot beat
     the k-th score is skipped without reading its postings; candidates whose partial score plus the remaining
     clauses' maxima cannot beat it are dropped before other clauses' blocks are read (MaxScore). Ties are broken by
     processing order (newest first), so equal-bound ranges further down are skipped too;
   - **zone maps** skip ranges for range filters, and for sorted queries the ranges whose best possible first sort value
     cannot enter the top-k (on recency-ordered data a `posted_day desc` sort reads only the first ranges);
   - **doc order** (no text, no sort): stops as soon as the top-k is full.
5. **Totals / facets**: exact when every segment finished within the limits; otherwise each segment's count is
   extrapolated from the density of the counted range (`totalExact: false`) and its window facets scaled by the same
   factor (`facetsExact: false`) — the sqlite backend's window semantics. Unfiltered browse queries use the exact live
   count and the precomputed per-segment facet counts.
6. **Post-processing** on the top-k only: phrase verification against stored text (over-fetching 3×), boosts
   (re-scoring the top `depth`, like sqlite), stored documents for the page (one `docx` read + one block read per
   distinct block), highlights.

## Memory bound

Per query: **pages** ≤ `budget` (default 16 MiB) + the pages of the reads in flight (each ≤ `maxGet`, 1 MiB);
**decoded postings** ≤ 4 blocks × 1.5 KB per term cursor + L0 skip data (≤ 32 B per 8,192 postings, ≤ 64 KB for a
16M-document segment); **candidates** ≤ the lead block per range (128 docs per lead term; 1,024 without text);
**top-k** ≤ offset + limit (capped at 10,000; boosts: `depth`); **facets** ≤ `window` distinct values per field per
segment. Nothing scales with the size of a segment or a posting list.

Isolate-wide: the shared page LRU (`SharedPageCache`, default 16 MiB in the search Worker) and the cached manifest.

Proof: `packages/backend-segments/test/memory-bound.test.ts` runs the 66-query suite on 6k and 24k-document indexes
(2.7 MB and 10.4 MB of objects) with a 256 KiB budget and 8 KiB pages behind a store that rejects reads > 64 KiB: the
peak held pages were 220 KiB and 293 KiB (≤ 2 × budget), decoded postings ≤ 103 KB, flat while the index grew 4×. In
the R2 benchmark the largest query held [see benchmarks](benchmarks.md#segments-backend-r2).

## Write path

- **`upsert(docs)`** (≤ `maxWriteDocs`, default 10,000): builds a small segment in memory, writes it, tombstones
  older copies of the ids (id-table lookups in every segment, newest first), writes a new manifest and swaps the
  pointer with a **conditional put on its etag** (`onlyIf: etagMatches`; `If-None-Match: *` for the first commit).
  On a conflict it reloads and retries (the segment objects are reused; stamps are reassigned in the manifest — the
  stamp column is relative to the segment's base).
- **`remove(ids)`**: tombstones only.
- **Readers** hold one manifest for the whole query; everything it references is immutable, so a query sees one
  consistent generation.
- **Offline builds** (`es-segments build`, `buildSegments`): stream NDJSON into segments of `--segment-docs`
  (default 5M), spilling postings to sorted runs on disk (SPIMI), then `attach` commits them (stamps shifted after the
  index's newest; `--dedupe` tombstones older copies). The build can write to a directory or through a Worker that
  mounts `handleStoreRequest` (multipart uploads via the R2 binding — no S3 credentials). The protocol is listed in
  the header of `src/http-store.ts`. Listings are paged (`GET /list?prefix=&limit=≤1000&cursor=` → `{objects,
cursor?}`); a request without `limit` (older clients) still gets the whole listing as a bare array, streamed page
  by page, and the client takes a bare array from an older handler as the complete listing. The client never retries
  a multipart create (a lost response would leave an upload it cannot abort), aborts the upload when a part or the
  complete fails, and treats a retried complete as done when `HEAD /o/<key>` shows the object at the expected size.
- **Merge policy** (`compact()`): tiered and adjacent-only. Tier = ⌊log_f(live / 1,000)⌋ (f = 10); f adjacent
  segments of one tier merge; a segment with > 30% deleted is rewritten alone. In a Worker (cron) only merges up to
  `maxMergeDocs` live documents (default 200,000) run; larger ones are reported as `deferred` for the CLI
  (`es-segments compact` / `merge --all`). A merge streams the inputs' live stored documents (oldest first, bounded
  page reader) into a new segment keeping stamps, and carries over tombstones added while it ran.
- **Schema changes**: the manifest records the schema fingerprint (id field, text field names in order, filterable
  and sortable fields, geo, analyzer options), and every read and write (v1 and v2) refuses another fingerprint with
  `schema_mismatch`. Text postings store one tf lane per text field in schema order, so adding, removing, renaming or
  reordering a text field needs a rebuild under a new prefix (an emptied index keeps its fingerprint, so `clear()` is
  not enough). Field weights are not in the fingerprint: they are applied at query time (blocks keep the build
  weights only for tighter skip bounds, which loosen when the weights differ), so changing them scores old segments
  exactly like a rebuild.
- **GC** (`gc()`): deletes manifests beyond the newest `keep` (3) and segment objects only they referenced, after a
  grace period (1 h) so in-flight readers of an older generation finish.

## Changes from the original design

| Original design                                           | As built                                                                                 | Why                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Dictionary split by 2–3 letter prefix files               | One B-tree object per segment, interior nodes contiguous and prefetched                  | Prefix files have unbounded size for skewed prefixes; the B-tree bounds every node at ~16 KiB and costs one leaf GET per term after one interior read.                                                                                                                   |
| 256-doc gzip stored blocks                                | 32-doc deflate-raw blocks                                                                | Hits are scattered: a query fetches one block per hit, so smaller blocks cut bytes per query 8× for +10% storage.                                                                                                                                                        |
| Bit-packed `facets.bin`                                   | Narrow per-field doc-value columns + zone maps                                           | Measured: a first version used one 40-byte row per document; sparse faceted / range-filtered queries read one 64 KiB row page per match (2,136 GETs for one query at 10M). Narrow columns (1 byte per document for a small facet) are read in coalesced ranges: 20 GETs. |
| Roaring tombstone bitmap                                  | Sorted u32 list + first value per 64 KiB page in the manifest                            | No dependency; probed by page like postings; the merge policy keeps it small.                                                                                                                                                                                            |
| WAL in a Durable Object merged into results               | Small segments per write batch + tiered merges                                           | Keeps one read path and no extra billing; write latency is a few R2 PUTs. A DO WAL remains an option for high-rate small writes.                                                                                                                                         |
| Per-term posting reads for each segment one after another | Everything a step needs is requested at once (all segments, all terms, columns + blocks) | Measured: a ranged GET from a Worker takes 40–50 ms (IAD, cold), so latency ≈ the number of sequential steps; a first version spent 15 sequential GETs (≈ 1 s) on a 3k-document smoke index, the as-built path 5–7.                                                      |
| Range filters on doc values only                          | Numeric trie terms + dense keyword bitmaps                                               | Measured: `kubernetes aws` + `salary ≥ 150k` read every candidate's value: 5,120 GETs / 47 s cold at 10M; with trie terms (edge buckets verified) and bitmaps, ≈ 280 GETs.                                                                                               |
| Newest-first order was not specified                      | Postings and tie-breaks newest first                                                     | Lets counting windows, doc-order browsing and block-max ties stop early on recency-shaped data (job postings, listings, news); `insertionOrder` in the contract suite is `false` for this backend.                                                                       |

## Open problems (measured)

- **Worker CPU** is the steady-state cost: 0.3–0.6 s p50 per query at 10M (JavaScript varint decoding and per-range
  bookkeeping), more for broad queries at 100M. Candidates: batch decoding (fewer awaits per block), a WebAssembly
  decoder, SIMD-friendly block formats (PFOR / bit-packing instead of varints).
- **Broad queries are exhaustive**: when the best scores are spread over the whole list (`software engineer`: 20M
  matches at 100M), block-max bounds skip little; `rankWindow` bounds the work for recency-ordered corpora.
- **Sorts on fields uncorrelated with insertion order** scan up to `sortScanLimit` matches (then `sortExact: false`);
  walking the field's trie buckets in value order would make them exact and cheap.
- **Cold latency is round-trip bound** (40–90 ms per sequential R2 GET): one big segment walks its ranges one after
  another (fewer reads, more latency); many segments run in parallel (more reads). 5–10M documents per segment
  balances them.
- Typo candidates are the 2,048 most frequent terms per (letter, length) group: rare words are not corrected.
- Merges re-analyze stored documents (simple, streaming); a postings-level merge would be faster and would allow
  `stored` to omit indexed fields.
