/**
 * Format v2 segment builder and lifecycle manager (`buildSegmentV2`, `appendDeltaV2`, `compactV2`, `gcV2`).
 *
 * 100% generic & schema-driven — zero hardcoded corpus field names.
 *
 * Highlights:
 * - **Primary sort layout**: sorts segment docIDs `0 .. N-1` by `primarySort` (defaults to first sortable field DESC,
 *   else newest-first insertion order), making primary-order scans O(K) with 0 bytes of order-table overhead.
 * - **Secondary sort permutations**: builds optional `ord.<key>` `Uint32Array(N)` tables for secondary single-field
 *   or composite sorts (skipping any order already matching `primarySort`).
 * - **Single-file deltas (`inlineDocs: true`)**: small delta segments embed `.docs` + `docx` inside `.eseg`, so a
 *   delta publish with small inline tombstones takes **only 2 R2 Class A PUTs** (`.eseg` + conditional `CURRENT`).
 * - **2-file base segments**: large segments split immutable `.eseg` + standalone `EDOC2` `.docs` (never loaded into
 *   isolate RAM).
 * - **Inline manifest + inline small tombstones**: `<prefix>/CURRENT` holds `InlineManifestV2` directly (1 GET
 *   refresh), with inline sorted tombstones when `< 16 KiB` and automatic spill to immutable Roaring `.del` files
 *   beyond 16 KiB.
 *
 * @module
 */
import {
  BM25_B,
  BM25_K1,
  compareValues,
  docId,
  geoCells,
  pointOf,
  SearchError,
  sortValue,
  storedPart,
  textOf,
  valuesOf,
  type Doc,
  type ResolvedSchema,
  type SortKey,
} from '@edge-search/core';
import { ByteWriter, concatBytes, fromUtf8, utf8 } from '../bytes.js';
import { deflateRaw, inflateRaw, type Compressor } from '../deflate.js';
import { encodeBp128Postings, quantizeTfnV2 } from './bp128.js';
import {
  collectDocSchemaKeys,
  decodeDocBlock,
  decodeEdocHeader,
  encodeDocBlock,
  encodeDocxOffsets,
  encodeFacetColumns,
  encodeGeoColumn,
  encodeIdTable,
  encodeOrderTable,
  encodeSortColumn,
  encodeStandaloneDocs,
  encodeZoneMap,
  idHashes,
  ID_ENTRY_BYTES,
  ID_PAGE_BYTES,
  IdIndexView,
  readDocxRange,
  searchIdPage,
  type FacetFieldInput,
} from './columns.js';
import { compareUtf8Bytes, DictWriterV2, encodeTypoVocab } from './dict.js';
import {
  assembleEseg,
  currentKeyV2,
  delKeyV2,
  docsKeyV2,
  EDOC_HEADER_SIZE,
  emptyManifestV2,
  esegKeyV2,
  FORMAT_V2,
  geoTermV2,
  INLINE_DOCS_MAX_DOCS,
  INLINE_TOMBSTONE_MAX_BYTES,
  isTextTermV2,
  kwTermV2,
  SEC_COL_FACETS,
  SEC_COL_GEO,
  SEC_COL_STAMP,
  SEC_DICT_IDX,
  SEC_DICT_LEAVES,
  SEC_DOCS,
  SEC_DOCX,
  SEC_FV,
  SEC_IDS,
  SEC_IDS_FILTER,
  SEC_IDS_IDX,
  SEC_POST,
  SEC_TYPO,
  SEC_ZONES,
  secColFacet,
  secColFacetMulti,
  secColSort,
  secOrder,
  secSortStrings,
  segNameV2,
  sortOrderKey,
  STORED_BLOCK_V2,
  TermKind,
  unpackHotHeader,
  type InlineManifestV2,
  type SegmentManifestEntryV2,
  type SegmentMetaV2,
} from './format.js';
import { encodeIdFilter, ID_FILTER_DEFAULT_BITS_PER_ID, IdFilterView } from './idfilter.js';
import { RoaringBitmap } from './roaring.js';
import { PageReaderV2, type PutOptionsV2, type SegmentStoreV2 } from './store.js';

const IMMUTABLE_PUT_OPTS: PutOptionsV2 = {
  contentType: 'application/octet-stream',
  cacheControl: 'public, max-age=31536000, immutable',
};

const MANIFEST_PUT_OPTS: PutOptionsV2 = {
  contentType: 'application/json',
  cacheControl: 'no-cache',
};

const MAX_MANIFEST_BYTES = 16 << 20;
const SINGLE_PUT_MAX_BYTES = 4 << 20;
const DEFAULT_ROARING_MIN_DF = 32;
const DEFAULT_MAX_HOT_TYPO_BYTES = 1 << 20;
const DEFAULT_MAX_HOT_DOCX_BYTES = 512 << 10;
const DEFAULT_TYPO_MAX_TERMS = 100_000;

export const nonceV2 = (): string => Math.random().toString(36).slice(2, 8);

/** Resolves default primary sort: first sortable field DESC if present, else newest-first (`[]`). */
export function defaultPrimarySort(schema: ResolvedSchema): SortKey[] {
  for (const f of schema.sortable) {
    return [{ field: f, dir: 'desc' }];
  }
  return [];
}

/** Parses a canonical `sortOrderKey` string (e.g. `'a:desc,b:asc'`) back into `SortKey[]`. */
export function parseSortOrderKey(key: string): SortKey[] {
  if (!key) return [];
  return key.split(',').map((part) => {
    const idx = part.lastIndexOf(':');
    if (idx <= 0) throw new SearchError('invalid_request', `invalid sort order key: ${key}`);
    const dir = part.slice(idx + 1);
    if (dir !== 'asc' && dir !== 'desc') {
      throw new SearchError('invalid_request', `invalid sort direction in key: ${key}`);
    }
    return { field: part.slice(0, idx), dir };
  });
}

/** Applies the public `SortKey` default (`dir: 'asc'`), as `checkSort` does for search requests. */
function withDefaultDir(sort: readonly SortKey[]): SortKey[] {
  return sort.map((k) => ({ ...k, dir: k.dir ?? 'asc' }));
}

function validateSortKeys(schema: ResolvedSchema, sort: readonly SortKey[], label: string): void {
  for (const k of sort) {
    if (!schema.sortable.has(k.field)) {
      throw new SearchError('not_sortable', `${label}: field ${k.field} is not sortable`);
    }
    if (k.dir !== 'asc' && k.dir !== 'desc') {
      throw new SearchError('invalid_request', `${label}: invalid sort dir ${String(k.dir)}`);
    }
  }
}

/**
 * Comparator matching `@edge-search/core` `compareValues` + null-always-last + newest-stamp tie-break.
 */
function compareStagedBySort(a: StagedDoc, b: StagedDoc, sort: readonly SortKey[]): number {
  for (let i = 0; i < sort.length; i++) {
    const k = sort[i]!;
    const va = sortValue(a.doc[k.field]);
    const vb = sortValue(b.doc[k.field]);
    const c = compareValues(va, vb);
    if (c !== 0) {
      return k.dir === 'desc' && va !== null && vb !== null ? -c : c;
    }
  }
  if (a.stamp !== b.stamp) return b.stamp - a.stamp;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

async function writeObject(
  store: SegmentStoreV2,
  key: string,
  bytes: Uint8Array,
  opts: PutOptionsV2 = IMMUTABLE_PUT_OPTS,
): Promise<void> {
  if (bytes.byteLength <= SINGLE_PUT_MAX_BYTES) {
    await store.put(key, bytes, opts);
    return;
  }
  const w = await store.writer(key, opts);
  try {
    for (let off = 0; off < bytes.byteLength; off += SINGLE_PUT_MAX_BYTES) {
      await w.write(bytes.subarray(off, Math.min(bytes.byteLength, off + SINGLE_PUT_MAX_BYTES)));
    }
    await w.close();
  } catch (err) {
    await w.abort().catch(() => undefined);
    throw err;
  }
}

// ---- Manifest & Tombstone Persistence ----------------------------------------------------------------------

export interface LoadedManifestV2 {
  manifest: InlineManifestV2;
  /** Current etag of `CURRENT`, or `null` when the index does not exist yet. */
  etag: string | null;
}

/** Loads `InlineManifestV2` from `<prefix>/CURRENT` in 1 single store GET. */
export async function loadManifestV2(
  store: SegmentStoreV2,
  prefix: string,
  name: string,
  fingerprint: string,
): Promise<LoadedManifestV2> {
  const obj = await store.getSmall(currentKeyV2(prefix), MAX_MANIFEST_BYTES);
  if (!obj) {
    return { manifest: emptyManifestV2(name, fingerprint), etag: null };
  }
  const manifest = JSON.parse(fromUtf8(obj.bytes)) as InlineManifestV2;
  if (manifest.format !== FORMAT_V2) {
    throw new SearchError(
      'schema_mismatch',
      `segments format ${String(manifest.format)} (this library reads ${FORMAT_V2})`,
    );
  }
  if (manifest.fingerprint !== fingerprint) {
    throw new SearchError('schema_mismatch', `index ${name} was built with a different schema`);
  }
  return { manifest, etag: obj.etag };
}

/** Atomically writes `InlineManifestV2` to `<prefix>/CURRENT` if etag matches (1 conditional PUT). */
export async function commitManifestV2(
  store: SegmentStoreV2,
  prefix: string,
  manifest: InlineManifestV2,
  etag: string | null,
): Promise<boolean> {
  return store.putIf(currentKeyV2(prefix), JSON.stringify(manifest), etag, MANIFEST_PUT_OPTS);
}

/**
 * Loads a segment's tombstones as a {@link RoaringBitmap} (from inline manifest array or external Roaring `.del`).
 */
export async function loadTombstonesV2(
  store: SegmentStoreV2,
  prefix: string,
  entry: SegmentManifestEntryV2,
): Promise<RoaringBitmap> {
  if (entry.deleted === 0) return RoaringBitmap.EMPTY;
  if (entry.inlineDeletes) {
    return RoaringBitmap.fromSorted(entry.inlineDeletes);
  }
  if (entry.deletesKey) {
    const key = delKeyV2(prefix, entry.id, entry.deletesKey);
    const bytes =
      entry.deletesSize !== undefined
        ? await store.getRange(key, 0, entry.deletesSize)
        : (await store.getSmall(key, MAX_MANIFEST_BYTES))?.bytes;
    if (!bytes) throw new SearchError('backend_error', `missing tombstones object ${key}`);
    return RoaringBitmap.decode(bytes);
  }
  return RoaringBitmap.EMPTY;
}

/**
 * Persists a sorted list of deleted local docIDs for `entry`:
 * - inline in `entry.inlineDeletes` when serialized JSON < `INLINE_TOMBSTONE_MAX_BYTES` (0 extra PUTs!)
 * - external immutable Roaring `.del` object when >= `INLINE_TOMBSTONE_MAX_BYTES` (1 PUT).
 */
export async function applyTombstonesV2(
  store: SegmentStoreV2,
  prefix: string,
  entry: SegmentManifestEntryV2,
  sortedDeletes: readonly number[],
  generation: number,
  inlineMaxBytes = INLINE_TOMBSTONE_MAX_BYTES,
): Promise<SegmentManifestEntryV2> {
  if (sortedDeletes.length === 0) {
    const next: SegmentManifestEntryV2 = { ...entry, deleted: 0 };
    delete next.inlineDeletes;
    delete next.deletesKey;
    delete next.deletesSize;
    return next;
  }
  const inlineJsonLen = JSON.stringify(sortedDeletes).length;
  if (inlineJsonLen < inlineMaxBytes) {
    const next: SegmentManifestEntryV2 = {
      ...entry,
      deleted: sortedDeletes.length,
      inlineDeletes: [...sortedDeletes],
    };
    delete next.deletesKey;
    delete next.deletesSize;
    return next;
  }
  const delBytes = RoaringBitmap.fromSorted(sortedDeletes).encode();
  const suffix = `del.${generation}-${nonceV2()}`;
  await writeObject(store, delKeyV2(prefix, entry.id, suffix), delBytes, IMMUTABLE_PUT_OPTS);
  const next: SegmentManifestEntryV2 = {
    ...entry,
    deleted: sortedDeletes.length,
    deletesKey: suffix,
    deletesSize: delBytes.byteLength,
  };
  delete next.inlineDeletes;
  return next;
}

// ---- SegmentBuilderV2 --------------------------------------------------------------------------------------

export interface SegmentBuilderV2Options {
  /** Starting monotonic document stamp (default `0`). */
  stampBase?: number;
  /** Primary sort order for docID `0 .. N-1`. Defaults to first sortable field DESC (or `[]` = stamp DESC). */
  primarySort?: readonly SortKey[];
  /** Optional secondary sort orders to precompute as `ord.<key>` `Uint32Array(N)` tables. */
  secondaryOrders?: readonly (readonly SortKey[])[];
  /** Force inline `.docs` inside `.eseg` (`true`) or standalone `.docs` (`false`). Default: `n <= inlineDocsMaxDocs`. */
  inlineDocs?: boolean;
  /** Auto-inline threshold when `inlineDocs` is unset (default `INLINE_DOCS_MAX_DOCS` = 2048). */
  inlineDocsMaxDocs?: number;
  /** Compressor for 32-doc blocks (default web-standard `deflate-raw`). */
  compress?: Compressor;
  /** Minimum df for keyword/geo terms to encode as `RoaringKeyword` vs `Bp128Keyword` (default `32`). */
  roaringMinDf?: number;
  /** Minimum df for a text term (length >= 3) to enter the `typo` vocab (default `1` so rare/company terms are preserved). */
  typoMinDf?: number;
  /** Max terms kept in the `typo` vocab (default `100_000`, highest-df kept). */
  typoMaxTerms?: number;
  /** Max byte size of `typo` section to keep inside the Hot Header (default 1 MiB). */
  maxHotTypoBytes?: number;
  /** Max byte size of `docx` offset table to embed inside the Hot Header (default 512 KiB ≈ 2M docs). */
  maxHotDocxBytes?: number;
  /**
   * Bits per document of the `ids_filter` section (default 18: about 0.02 % false positives, 2.25 bytes per
   * document); `0` writes no filter (ID lookups then read the `ids` table, like segments from older versions).
   */
  idFilterBitsPerId?: number;
}

export interface BuiltSegmentV2 {
  entry: SegmentManifestEntryV2;
  meta: SegmentMetaV2;
  esegKey: string;
  docsKey: string | null;
  /** Number of raw documents passed to `add()` (before intra-batch ID deduplication). */
  rawCount: number;
}

interface StagedDoc {
  id: string;
  doc: Doc;
  stamp: number;
}

interface TextPostingAcc {
  docs: number[];
  masks: number[];
  tfs: number[];
}

/**
 * Builds one immutable Format v2 segment (`seg/<id>.eseg` + optional standalone `seg/<id>.docs`).
 *
 * Documents are staged, deduplicated by `schema.id` (newest wins), sorted into primary sort order so
 * `docId = 0 .. N-1` serves the primary sort with 0 bytes of order-table overhead, and encoded using
 * the v2 binary codecs (`bp128`, `roaring`, `dict`, `columns`, `format`).
 */
export class SegmentBuilderV2 {
  private readonly staged: StagedDoc[] = [];
  private rawCount = 0;
  private readonly primarySort: SortKey[];
  private readonly secondaryOrders: SortKey[][];
  private readonly stampBase: number;
  private readonly compress: Compressor;

  constructor(
    readonly schema: ResolvedSchema,
    private readonly store: SegmentStoreV2,
    private readonly prefix: string,
    readonly id: string,
    private readonly o: SegmentBuilderV2Options = {},
  ) {
    this.stampBase = o.stampBase ?? 0;
    this.compress = o.compress ?? deflateRaw;
    this.primarySort = o.primarySort !== undefined ? withDefaultDir(o.primarySort) : defaultPrimarySort(schema);
    validateSortKeys(schema, this.primarySort, 'primarySort');

    const primaryKey = sortOrderKey(this.primarySort);
    const seenOrders = new Set<string>([primaryKey]);
    this.secondaryOrders = [];
    for (const ord of o.secondaryOrders ?? []) {
      if (ord.length === 0) continue;
      const keys = withDefaultDir(ord);
      validateSortKeys(schema, keys, 'secondaryOrders');
      const k = sortOrderKey(keys);
      if (seenOrders.has(k)) continue;
      seenOrders.add(k);
      this.secondaryOrders.push(keys);
    }
  }

  /** Number of documents added so far (before finish-time deduplication). */
  get size(): number {
    return this.staged.length;
  }

  /** Adds one document (optional explicit monotonic `stamp`). */
  add(doc: Doc, stamp?: number): void {
    const id = docId(this.schema, doc);
    const st = stamp ?? this.stampBase + this.rawCount;
    this.rawCount++;
    this.staged.push({ id, doc, stamp: st });
  }

  /** Adds a batch of documents. */
  addAll(docs: Iterable<Doc>): void {
    for (const d of docs) this.add(d);
  }

  /** Encodes, assembles, and writes the immutable v2 segment files to the store. */
  async finish(): Promise<BuiltSegmentV2> {
    const s = this.schema;

    // 1. Deduplicate by id (last/highest-stamp occurrence wins).
    const dedupMap = new Map<string, StagedDoc>();
    for (let i = 0; i < this.staged.length; i++) {
      const item = this.staged[i]!;
      const prev = dedupMap.get(item.id);
      if (!prev || item.stamp >= prev.stamp) {
        dedupMap.set(item.id, item);
      }
    }
    const items = [...dedupMap.values()];

    // 2. Sort into primary sort order (`docId = 0 .. n - 1`).
    items.sort((a, b) => compareStagedBySort(a, b, this.primarySort));
    const n = items.length;

    let stampMin = this.stampBase;
    let stampMax = this.stampBase - 1;
    let dense = true;
    if (n > 0) {
      stampMin = items[0]!.stamp;
      stampMax = items[0]!.stamp;
      for (let i = 1; i < n; i++) {
        const st = items[i]!.stamp;
        if (st < stampMin) stampMin = st;
        if (st > stampMax) stampMax = st;
      }
      for (let i = 0; i < n; i++) {
        if (items[i]!.stamp !== stampMin + (n - 1 - i)) {
          dense = false;
          break;
        }
      }
    }

    // 3. Analyze text, keyword filters, geo, facets, sortables, and IDs in local docId order (0..n-1).
    const nf = s.textFields.length;
    const weights = [...s.weights];
    const sumLen = new Array<number>(nf).fill(0);
    const fieldLens = new Uint16Array(n * nf);

    const textPostings = new Map<string, TextPostingAcc>();
    const kwPostings = new Map<string, number[]>();

    const facetFields = [...s.facets];
    const facetRawValues: Array<Array<string | string[] | null>> = facetFields.map(() => new Array(n));
    const sortFields = [...s.sortable];
    const sortRawValues: Array<Array<number | string | null>> = sortFields.map(() => new Array(n));
    const stampValues: number[] = new Array(n);

    const hasGeo = Boolean(s.source.geo);
    const lats: Array<number | null> = hasGeo ? new Array(n) : [];
    const lngs: Array<number | null> = hasGeo ? new Array(n) : [];

    const docIds: string[] = new Array(n);
    const storedDocs: Doc[] = new Array(n);
    const filterableList = [...s.filterable];

    for (let docIdx = 0; docIdx < n; docIdx++) {
      const item = items[docIdx]!;
      const doc = item.doc;
      docIds[docIdx] = item.id;
      stampValues[docIdx] = item.stamp;
      storedDocs[docIdx] = storedPart(s, doc);

      // Text fields
      const perTerm = new Map<string, number[]>();
      for (let f = 0; f < nf; f++) {
        const toks = s.analyzer.terms(textOf(doc[s.textFields[f]!]));
        const len = toks.length;
        fieldLens[docIdx * nf + f] = len > 65535 ? 65535 : len;
        sumLen[f]! += len;
        for (let ti = 0; ti < len; ti++) {
          const term = toks[ti]!;
          let arr = perTerm.get(term);
          if (!arr) {
            arr = new Array<number>(nf).fill(0);
            perTerm.set(term, arr);
          }
          arr[f]!++;
        }
      }
      for (const [term, tfs] of perTerm) {
        let acc = textPostings.get(term);
        if (!acc) {
          acc = { docs: [], masks: [], tfs: [] };
          textPostings.set(term, acc);
        }
        acc.docs.push(docIdx);
        let mask = 0;
        for (let f = 0; f < nf; f++) {
          const tf = tfs[f]!;
          if (tf > 0) {
            mask = (mask | (1 << f)) >>> 0;
            acc.tfs.push(tf);
          }
        }
        acc.masks.push(mask);
      }

      // Keyword filter terms
      for (let fi = 0; fi < filterableList.length; fi++) {
        const f = filterableList[fi]!;
        const vals = valuesOf(doc[f]);
        if (vals.length === 0) continue;
        const uniq = vals.length === 1 ? vals : [...new Set(vals)];
        for (let vi = 0; vi < uniq.length; vi++) {
          const key = kwTermV2(f, uniq[vi]!);
          let list = kwPostings.get(key);
          if (!list) {
            list = [];
            kwPostings.set(key, list);
          }
          list.push(docIdx);
        }
      }

      // Geo cells + f32 lat/lng
      if (hasGeo) {
        const pt = pointOf(s, doc);
        if (pt) {
          lats[docIdx] = pt[0];
          lngs[docIdx] = pt[1];
          const cells = geoCells(pt[0], pt[1]);
          for (let ci = 0; ci < cells.length; ci++) {
            const key = geoTermV2(cells[ci]!);
            let list = kwPostings.get(key);
            if (!list) {
              list = [];
              kwPostings.set(key, list);
            }
            list.push(docIdx);
          }
        } else {
          lats[docIdx] = null;
          lngs[docIdx] = null;
        }
      }

      // Facet column values
      for (let fi = 0; fi < facetFields.length; fi++) {
        const vals = valuesOf(doc[facetFields[fi]!]);
        if (vals.length === 0) facetRawValues[fi]![docIdx] = null;
        else if (vals.length === 1) facetRawValues[fi]![docIdx] = vals[0]!;
        else facetRawValues[fi]![docIdx] = [...new Set(vals)];
      }

      // Sortable column values
      for (let si = 0; si < sortFields.length; si++) {
        sortRawValues[si]![docIdx] = sortValue(doc[sortFields[si]!]);
      }
    }

    // 4. Encode postings (BP128 text + Roaring/BP128 keyword/geo) + Dictionary + Typo vocab.
    const avgLen = sumLen.map((x) => (n > 0 ? x / n : 0) || 1);
    const allTermEntries: Array<{ term: string; utf8: Uint8Array; isText: boolean }> = [];
    for (const term of textPostings.keys()) {
      allTermEntries.push({ term, utf8: utf8(term), isText: true });
    }
    for (const term of kwPostings.keys()) {
      allTermEntries.push({ term, utf8: utf8(term), isText: false });
    }
    allTermEntries.sort((a, b) => compareUtf8Bytes(a.utf8, 0, a.utf8.length, b.utf8, 0, b.utf8.length));

    const postWriter = new ByteWriter(Math.max(4096, n * 32));
    const dictWriter = new DictWriterV2();
    const roaringMinDf = this.o.roaringMinDf ?? DEFAULT_ROARING_MIN_DF;
    const typoMinDf = this.o.typoMinDf ?? 1;
    const typoMaxTerms = this.o.typoMaxTerms ?? DEFAULT_TYPO_MAX_TERMS;
    const typoCandidates: Array<[string, number]> = [];
    const k1 = BM25_K1;
    const bParam = BM25_B;

    for (let ti = 0; ti < allTermEntries.length; ti++) {
      const entry = allTermEntries[ti]!;
      if (entry.isText) {
        const acc = textPostings.get(entry.term)!;
        const df = acc.docs.length;
        const tfns = new Uint8Array(acc.tfs.length);
        let tp = 0;
        for (let k = 0; k < df; k++) {
          const docIdx = acc.docs[k]!;
          let mask = acc.masks[k]!;
          for (let f = 0; mask !== 0; f++, mask >>>= 1) {
            if ((mask & 1) === 0) continue;
            const tf = acc.tfs[tp]!;
            const dl = fieldLens[docIdx * nf + f]!;
            const tfn = (tf * (k1 + 1)) / (tf + k1 * (1 - bParam + (bParam * dl) / avgLen[f]!));
            tfns[tp] = quantizeTfnV2(tfn);
            tp++;
          }
        }
        const { maxImpact, bytesWritten } = encodeBp128Postings(
          { docs: acc.docs, masks: acc.masks, tfns },
          nf,
          weights,
          postWriter,
        );
        dictWriter.add(entry.term, df, bytesWritten, maxImpact, TermKind.Bp128Text);
        if (isTextTermV2(entry.term) && entry.term.length >= 3 && df >= typoMinDf) {
          typoCandidates.push([entry.term, df]);
        }
      } else {
        const docs = kwPostings.get(entry.term)!;
        const df = docs.length;
        if (df >= roaringMinDf) {
          const encoded = RoaringBitmap.fromSorted(docs).encode();
          postWriter.bytes(encoded);
          dictWriter.add(entry.term, df, encoded.byteLength, 0, TermKind.RoaringKeyword);
        } else {
          const { bytesWritten } = encodeBp128Postings({ docs }, 0, [], postWriter);
          dictWriter.add(entry.term, df, bytesWritten, 0, TermKind.Bp128Keyword);
        }
      }
    }

    const postBytes = postWriter.finish();
    const { dictIdx, dictLeaves, terms: dictTerms, leaves: dictLeavesCount } = dictWriter.finish();

    let typoList = typoCandidates;
    if (typoList.length > typoMaxTerms) {
      typoList.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
      typoList = typoList.slice(0, typoMaxTerms);
    }
    const typoBytes = typoList.length > 0 ? encodeTypoVocab(typoList) : new Uint8Array(0);

    // 5. Encode columnar sections (facets, sortables, geo, zones, stamps, secondary orders, IDs).
    const facetInputs: FacetFieldInput[] = facetFields.map((field, fi) => ({
      field,
      values: facetRawValues[fi]!,
    }));
    const encodedFacets = encodeFacetColumns(n, facetInputs);

    const sortColsMeta = [];
    const coldSections: Array<{ name: string; data: Uint8Array }> = [];
    const hotSections: Array<{ name: string; data: Uint8Array }> = [];

    // Hot sections (loaded in 1 coalesced range GET on cold isolate!)
    hotSections.push({ name: SEC_DICT_IDX, data: dictIdx });
    hotSections.push({ name: SEC_FV, data: encodedFacets.fvBytes });

    const zoneFields = ['_stamp', ...sortFields];
    const zoneBytes = encodeZoneMap(n, [stampValues, ...sortRawValues]);
    hotSections.push({ name: SEC_ZONES, data: zoneBytes });

    const { idsBytes, idxBytes: idsIdxBytes } = encodeIdTable(docIds);
    hotSections.push({ name: SEC_IDS_IDX, data: idsIdxBytes });

    const maxHotTypoBytes = this.o.maxHotTypoBytes ?? DEFAULT_MAX_HOT_TYPO_BYTES;
    if (typoBytes.byteLength > 0) {
      if (typoBytes.byteLength <= maxHotTypoBytes) {
        hotSections.push({ name: SEC_TYPO, data: typoBytes });
      } else {
        coldSections.push({ name: SEC_TYPO, data: typoBytes });
      }
    }

    // Cold sections
    coldSections.push({ name: SEC_DICT_LEAVES, data: dictLeaves });
    coldSections.push({ name: SEC_POST, data: postBytes });

    if (encodedFacets.packedMeta.recordBytes > 0) {
      coldSections.push({ name: SEC_COL_FACETS, data: encodedFacets.packedBytes });
    }
    for (const [field, bytes] of encodedFacets.wideCols) {
      coldSections.push({ name: secColFacet(field), data: bytes });
    }
    for (const [field, bytes] of encodedFacets.wideMulti) {
      coldSections.push({ name: secColFacetMulti(field), data: bytes });
    }

    for (let si = 0; si < sortFields.length; si++) {
      const field = sortFields[si]!;
      const enc = encodeSortColumn(field, sortRawValues[si]!);
      sortColsMeta.push(enc.meta);
      coldSections.push({ name: secColSort(field), data: enc.bytes });
      if (enc.stringTable) {
        coldSections.push({ name: secSortStrings(field), data: enc.stringTable });
      }
    }

    if (hasGeo) {
      coldSections.push({ name: SEC_COL_GEO, data: encodeGeoColumn(lats, lngs) });
    }

    if (!dense) {
      const stampCol = new Uint8Array(n * 4);
      const sdv = new DataView(stampCol.buffer);
      for (let i = 0; i < n; i++) sdv.setUint32(i * 4, (stampValues[i]! - stampMin) >>> 0, true);
      coldSections.push({ name: SEC_COL_STAMP, data: stampCol });
    }

    // Secondary sort order permutations (`ord.<key>`)
    const secondaryOrderKeys: string[] = [];
    for (const ord of this.secondaryOrders) {
      const key = sortOrderKey(ord);
      const perm = new Uint32Array(n);
      for (let i = 0; i < n; i++) perm[i] = i;
      perm.sort((a, b) => compareStagedBySort(items[a]!, items[b]!, ord));
      coldSections.push({ name: secOrder(key), data: encodeOrderTable(perm) });
      secondaryOrderKeys.push(key);
    }

    coldSections.push({ name: SEC_IDS, data: idsBytes });
    const idFilterBits = this.o.idFilterBitsPerId ?? ID_FILTER_DEFAULT_BITS_PER_ID;
    if (idFilterBits > 0 && n > 0) {
      coldSections.push({ name: SEC_IDS_FILTER, data: encodeIdFilter(docIds.map(idHashes), idFilterBits) });
    }

    // 6. Stored documents: inline inside `.eseg` (small deltas -> 1 file!) or standalone `EDOC2` `.docs` file.
    const docSchemaKeys = collectDocSchemaKeys(storedDocs);
    const inlineDocs =
      this.o.inlineDocs !== undefined ? this.o.inlineDocs : n <= (this.o.inlineDocsMaxDocs ?? INLINE_DOCS_MAX_DOCS);
    const docBlockCount = Math.ceil(n / STORED_BLOCK_V2);
    let docsSize = 0;
    let writtenDocsKey: string | null = null;

    const maxHotDocxBytes = this.o.maxHotDocxBytes ?? DEFAULT_MAX_HOT_DOCX_BYTES;
    if (inlineDocs) {
      const blocks: Uint8Array[] = new Array(docBlockCount);
      const offsets: number[] = new Array(docBlockCount + 1);
      let pos = 0;
      for (let b = 0; b < docBlockCount; b++) {
        offsets[b] = pos;
        const chunk = storedDocs.slice(b * STORED_BLOCK_V2, Math.min(n, (b + 1) * STORED_BLOCK_V2));
        const enc = await encodeDocBlock(chunk, docSchemaKeys, this.compress);
        blocks[b] = enc;
        pos += enc.byteLength;
      }
      offsets[docBlockCount] = pos;
      coldSections.push({ name: SEC_DOCS, data: concatBytes(blocks) });
      const docxBytes = encodeDocxOffsets(offsets);
      if (docxBytes.byteLength <= maxHotDocxBytes) {
        hotSections.push({ name: SEC_DOCX, data: docxBytes });
      } else {
        coldSections.push({ name: SEC_DOCX, data: docxBytes });
      }
    } else {
      const standalone = await encodeStandaloneDocs(storedDocs, docSchemaKeys, this.compress);
      docsSize = standalone.bytes.byteLength;
      writtenDocsKey = docsKeyV2(this.prefix, this.id);
      await writeObject(this.store, writtenDocsKey, standalone.bytes, IMMUTABLE_PUT_OPTS);
      // Embed `docx` offset table directly in `.eseg` Hot Header so cold queries eliminate the `.docs` header+tail wave!
      const docxBytes = standalone.bytes.subarray(standalone.docxOffset, standalone.docxOffset + standalone.docxLength);
      if (docxBytes.byteLength <= maxHotDocxBytes) {
        hotSections.push({ name: SEC_DOCX, data: docxBytes });
      } else {
        coldSections.push({ name: SEC_DOCX, data: docxBytes });
      }
    }

    // 7. Assemble `.eseg` and write immutable object.
    const meta: SegmentMetaV2 = {
      format: FORMAT_V2,
      id: this.id,
      docs: n,
      stampMin,
      stampMax,
      dense,
      primarySort: this.primarySort,
      secondaryOrders: secondaryOrderKeys,
      textFields: [...s.textFields],
      avgLen,
      weights,
      packedFacets: encodedFacets.packedMeta,
      wideFacets: encodedFacets.wideMeta,
      sortCols: sortColsMeta,
      zoneFields,
      hasGeo,
      docSchemaKeys,
      docBlockCount,
      inlineDocs,
      dictTerms,
      dictLeaves: dictLeavesCount,
      typoTerms: typoList.length,
    };

    const assembled = assembleEseg({ meta, hotSections, coldSections, align: 8 });
    const esegKey = esegKeyV2(this.prefix, this.id);
    await writeObject(this.store, esegKey, assembled.bytes, IMMUTABLE_PUT_OPTS);

    const entry: SegmentManifestEntryV2 = {
      id: this.id,
      docs: n,
      deleted: 0,
      esegSize: assembled.bytes.byteLength,
      docsSize,
      inlineDocs,
      hotHeaderLen: assembled.header.hotHeaderLen,
      stampMin,
      stampMax,
      dense,
      primarySort: this.primarySort,
      secondaryOrders: secondaryOrderKeys,
      created: Date.now(),
    };

    return { entry, meta, esegKey, docsKey: writtenDocsKey, rawCount: this.rawCount };
  }
}

/** Convenience helper to build one v2 segment from an iterable of documents. */
export async function buildSegmentV2(
  schema: ResolvedSchema,
  store: SegmentStoreV2,
  prefix: string,
  id: string,
  docs: Iterable<Doc>,
  options: SegmentBuilderV2Options = {},
): Promise<BuiltSegmentV2> {
  const builder = new SegmentBuilderV2(schema, store, prefix, id, options);
  builder.addAll(docs);
  return builder.finish();
}

// ---- Segment ID Lookup & Live-Doc Extraction Helpers -------------------------------------------------------

/**
 * Finds local docIDs matching any of `targets` (`[h1, h2]`) inside an existing v2 segment using coalesced
 * ranged reads (Hot Header -> `ids_idx` -> only touched 64 KiB `ids` pages).
 */
async function findLocalDocIdsInSegment(
  store: SegmentStoreV2,
  prefix: string,
  entry: SegmentManifestEntryV2,
  allTargets: ReadonlyArray<readonly [number, number]>,
  reader: PageReaderV2,
): Promise<number[]> {
  let targets = allTargets;
  if (entry.docs === 0 || targets.length === 0) return [];
  const key = esegKeyV2(prefix, entry.id);
  reader.setSize(key, entry.esegSize);

  const hotBuf = await reader.read(key, 0, entry.hotHeaderLen);
  const hot = unpackHotHeader(hotBuf);
  const idsSec = hot.sections.get(SEC_IDS);
  const idxSec = hot.sections.get(SEC_IDS_IDX);
  if (!idsSec || idsSec.length === 0 || !idxSec) return [];

  // Membership filter first (segments written before it existed have none): IDs it rules out need no `ids` page.
  const filterSec = hot.sections.get(SEC_IDS_FILTER);
  if (filterSec && filterSec.length > 0) {
    const filter = IdFilterView.open(await reader.read(key, filterSec.offset, filterSec.length));
    if (filter) {
      targets = targets.filter(([h1, h2]) => filter.mayContain(h1, h2));
      if (targets.length === 0) return [];
    }
  }

  const idxBuf = hot.hotSlice(SEC_IDS_IDX) ?? (await reader.read(key, idxSec.offset, idxSec.length));
  const idIdx = new IdIndexView(idxBuf);

  // Plan exact `ids` pages needed across all targets and fetch them in 1 coalesced parallel wave.
  const pagesNeeded = new Set<number>();
  const targetPages: number[][] = new Array(targets.length);
  for (let i = 0; i < targets.length; i++) {
    const pages = idIdx.pagesFor(targets[i]![0]);
    targetPages[i] = pages;
    for (const p of pages) pagesNeeded.add(p);
  }

  const ranges: Array<{ key: string; offset: number; length: number }> = [];
  for (const p of pagesNeeded) {
    const relOff = p * ID_PAGE_BYTES;
    if (relOff >= idsSec.length) continue;
    const len = Math.min(ID_PAGE_BYTES, idsSec.length - relOff);
    ranges.push({ key, offset: idsSec.offset + relOff, length: len });
  }
  if (ranges.length === 0) return [];
  await reader.prefetchMany(ranges);

  const found: number[] = [];
  for (let i = 0; i < targets.length; i++) {
    const [h1, h2] = targets[i]!;
    const pages = targetPages[i]!;
    for (let pi = 0; pi < pages.length; pi++) {
      const p = pages[pi]!;
      const relOff = p * ID_PAGE_BYTES;
      if (relOff >= idsSec.length) continue;
      const len = Math.min(ID_PAGE_BYTES, idsSec.length - relOff);
      const pageBuf =
        reader.tryGet(key, idsSec.offset + relOff, len) ?? (await reader.read(key, idsSec.offset + relOff, len));
      // Scan all duplicate entries for (h1, h2) in this page (normally 0 or 1).
      const hit = searchIdPage(pageBuf, h1, h2);
      if (hit >= 0) {
        found.push(hit);
        // Check if adjacent entries share the exact same (h1, h2) (defensive for multi-entry pages).
        const m = Math.floor(pageBuf.byteLength / ID_ENTRY_BYTES);
        const dv = new DataView(pageBuf.buffer, pageBuf.byteOffset, pageBuf.byteLength);
        let lo = 0;
        let hi = m - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const off = mid * ID_ENTRY_BYTES;
          const x1 = dv.getFloat64(off, true);
          const x2 = dv.getFloat64(off + 8, true);
          if (x1 < h1 || (x1 === h1 && x2 < h2)) lo = mid + 1;
          else hi = mid - 1;
        }
        for (let k = lo + 1; k < m; k++) {
          const off = k * ID_ENTRY_BYTES;
          if (dv.getFloat64(off, true) === h1 && dv.getFloat64(off + 8, true) === h2) {
            found.push(dv.getUint32(off + 16, true));
          } else {
            break;
          }
        }
      }
    }
  }
  return found;
}

/**
 * Extracts all live (non-tombstoned) documents and their exact stamps from a v2 segment.
 */
export async function readLiveDocsV2(
  store: SegmentStoreV2,
  prefix: string,
  entry: SegmentManifestEntryV2,
  tombstones?: RoaringBitmap,
  decompress: (b: Uint8Array) => Promise<Uint8Array> = inflateRaw,
): Promise<Array<{ doc: Doc; stamp: number; localDocId: number }>> {
  if (entry.docs === 0 || entry.deleted >= entry.docs) return [];
  const del = tombstones ?? (await loadTombstonesV2(store, prefix, entry));
  const esegKey = esegKeyV2(prefix, entry.id);
  const reader = new PageReaderV2(store, { budget: 32 << 20 });
  reader.setSize(esegKey, entry.esegSize);

  const hotBuf = await reader.read(esegKey, 0, entry.hotHeaderLen);
  const hot = unpackHotHeader(hotBuf);
  const meta = hot.meta;

  let stampView: DataView | null = null;
  if (!meta.dense) {
    const stampSec = hot.sections.get(SEC_COL_STAMP);
    if (stampSec && stampSec.length > 0) {
      const stampBuf = await reader.read(esegKey, stampSec.offset, stampSec.length);
      stampView = new DataView(stampBuf.buffer, stampBuf.byteOffset, stampBuf.byteLength);
    }
  }

  const stampOf = (localDocId: number): number => {
    if (stampView) return meta.stampMin + stampView.getUint32(localDocId * 4, true);
    return meta.stampMin + (meta.docs - 1 - localDocId);
  };

  let docsKey: string;
  let docxBuf: Uint8Array;
  let blockBaseOffset = 0;
  let blockCount = meta.docBlockCount;

  const hotDocx = hot.hotSlice(SEC_DOCX);
  if (meta.inlineDocs) {
    docsKey = esegKey;
    const docsSec = hot.sections.get(SEC_DOCS);
    const docxSec = hot.sections.get(SEC_DOCX);
    if (!docsSec || !docxSec) return [];
    blockBaseOffset = docsSec.offset;
    docxBuf = hotDocx ?? (await reader.read(esegKey, docxSec.offset, docxSec.length));
  } else {
    docsKey = docsKeyV2(prefix, entry.id);
    reader.setSize(docsKey, entry.docsSize);
    if (hotDocx) {
      docxBuf = hotDocx;
      blockCount = meta.docBlockCount;
    } else {
      const docxSec = hot.sections.get(SEC_DOCX);
      if (docxSec && docxSec.length > 0) {
        docxBuf = await reader.read(esegKey, docxSec.offset, docxSec.length);
        blockCount = meta.docBlockCount;
      } else {
        const hdrBuf = await reader.readExact(docsKey, 0, EDOC_HEADER_SIZE);
        const edoc = decodeEdocHeader(hdrBuf, 0);
        blockCount = edoc.blockCount;
        docxBuf = await reader.readExact(docsKey, edoc.docxOffset, edoc.docxLength);
      }
    }
  }

  const liveBlocks: number[] = [];
  for (let b = 0; b < blockCount; b++) {
    const startDoc = b * STORED_BLOCK_V2;
    const endDoc = Math.min(meta.docs, startDoc + STORED_BLOCK_V2);
    let hasLive = false;
    for (let d = startDoc; d < endDoc; d++) {
      if (!del.has(d)) {
        hasLive = true;
        break;
      }
    }
    if (hasLive) liveBlocks.push(b);
  }

  const out: Array<{ doc: Doc; stamp: number; localDocId: number }> = [];
  // Fetch blocks in bounded batches of 64 to keep memory strictly bounded while coalescing I/O.
  const BATCH = 64;
  for (let i = 0; i < liveBlocks.length; i += BATCH) {
    const batch = liveBlocks.slice(i, i + BATCH);
    const ranges = batch.map((b) => {
      const [s, e] = readDocxRange(docxBuf, b);
      return { key: docsKey, offset: blockBaseOffset + s, length: e - s };
    });
    const rawBlocks = await reader.readExactMany(ranges);
    for (let bi = 0; bi < batch.length; bi++) {
      const b = batch[bi]!;
      const docs = await decodeDocBlock(rawBlocks[bi]!, meta.docSchemaKeys, decompress);
      const baseDoc = b * STORED_BLOCK_V2;
      for (let k = 0; k < docs.length; k++) {
        const localDocId = baseDoc + k;
        if (del.has(localDocId)) continue;
        out.push({ doc: docs[k]!, stamp: stampOf(localDocId), localDocId });
      }
    }
  }
  return out;
}

// ---- Delta Append (Upsert + Remove Batch) ------------------------------------------------------------------

export interface AppendDeltaV2Options {
  schema: ResolvedSchema;
  store: SegmentStoreV2;
  prefix: string;
  name: string;
  /** Documents to insert or replace. */
  upserts?: readonly Doc[];
  /** Document IDs to delete. */
  removes?: readonly string[];
  primarySort?: readonly SortKey[];
  secondaryOrders?: readonly (readonly SortKey[])[];
  /** Override inlineDocs decision for the new delta segment. */
  inlineDocs?: boolean;
  inlineDocsMaxDocs?: number;
  compress?: Compressor;
  /** Max CAS retry attempts on manifest conflict (default 8). */
  maxRetries?: number;
  /** Inline tombstone cap override (default `INLINE_TOMBSTONE_MAX_BYTES`). */
  inlineTombstoneMaxBytes?: number;
  /** `ids_filter` bits per document of the new delta segment (see `SegmentBuilderV2Options.idFilterBitsPerId`). */
  idFilterBitsPerId?: number;
}

export interface AppendDeltaV2Result {
  manifest: InlineManifestV2;
  /** Newly created delta segment entry, or `null` if `upserts` was empty. */
  segment: SegmentManifestEntryV2 | null;
  /** Number of unique live documents written in the new delta segment. */
  upserted: number;
  /** Number of newly tombstoned doc occurrences in older segments. */
  tombstoned: number;
}

/**
 * Atomically appends a delta batch (upserts and/or removes) to a v2 index:
 * - Writes 1 delta `.eseg` (with `inlineDocs: true` for small batches -> 1 PUT)
 * - Tombstones replaced/removed IDs in older segments (inline in `CURRENT` when `< 16 KiB` -> 0 extra PUTs!)
 * - Swaps `<prefix>/CURRENT` via conditional `etagMatches` PUT (1 PUT).
 *
 * Total R2 Class A ops for a typical small delta tick: **2 PUTs**.
 */
export async function appendDeltaV2(opts: AppendDeltaV2Options): Promise<AppendDeltaV2Result> {
  const { schema, store, prefix, name } = opts;
  const upserts = opts.upserts ?? [];
  const removes = opts.removes ?? [];
  const maxRetries = opts.maxRetries ?? 8;

  if (upserts.length === 0 && removes.length === 0) {
    const { manifest } = await loadManifestV2(store, prefix, name, schema.fingerprint);
    return { manifest, segment: null, upserted: 0, tombstoned: 0 };
  }

  // Deduplicate upserts (last wins) and compute all IDs to tombstone in older segments.
  const removeSet = new Set<string>(removes.map(String));
  const upsertById = new Map<string, Doc>();
  for (let i = 0; i < upserts.length; i++) {
    const d = upserts[i]!;
    const id = docId(schema, d);
    upsertById.set(id, d);
  }
  const idsToTombstoneSet = new Set<string>(removeSet);
  for (const id of upsertById.keys()) idsToTombstoneSet.add(id);
  const targets: Array<[number, number]> = [];
  for (const id of idsToTombstoneSet) targets.push(idHashes(id));

  // Initial manifest load (also gives nextSegment & nextStamp for building the delta segment).
  const initial = await loadManifestV2(store, prefix, name, schema.fingerprint);
  let built: BuiltSegmentV2 | null = null;
  const finalUpserts = [...upsertById.values()];
  if (finalUpserts.length > 0) {
    const segId = `${segNameV2(initial.manifest.nextSegment)}-${nonceV2()}`;
    built = await buildSegmentV2(schema, store, prefix, segId, finalUpserts, {
      stampBase: initial.manifest.nextStamp,
      primarySort: opts.primarySort,
      secondaryOrders: opts.secondaryOrders,
      inlineDocs: opts.inlineDocs,
      inlineDocsMaxDocs: opts.inlineDocsMaxDocs,
      compress: opts.compress,
      idFilterBitsPerId: opts.idFilterBitsPerId,
    });
  }

  const reader = new PageReaderV2(store, { budget: 32 << 20 });

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const loaded = attempt === 0 ? initial : await loadManifestV2(store, prefix, name, schema.fingerprint);
    const cur = loaded.manifest;
    const nextGen = cur.generation + 1;

    // If a concurrent writer advanced nextStamp beyond our prebuilt delta, rebuild delta with updated stamps.
    if (built && cur.nextStamp > built.entry.stampMin) {
      const segId = `${segNameV2(cur.nextSegment)}-${nonceV2()}`;
      built = await buildSegmentV2(schema, store, prefix, segId, finalUpserts, {
        stampBase: cur.nextStamp,
        primarySort: opts.primarySort,
        secondaryOrders: opts.secondaryOrders,
        inlineDocs: opts.inlineDocs,
        inlineDocsMaxDocs: opts.inlineDocsMaxDocs,
        compress: opts.compress,
        idFilterBitsPerId: opts.idFilterBitsPerId,
      });
    }

    let totalNewTombstones = 0;
    const updatedSegments: SegmentManifestEntryV2[] = [];
    if (built) updatedSegments.push(built.entry);

    for (const seg of cur.segments) {
      if (targets.length === 0 || seg.deleted >= seg.docs) {
        updatedSegments.push(seg);
        continue;
      }
      const hits = await findLocalDocIdsInSegment(store, prefix, seg, targets, reader);
      if (hits.length === 0) {
        updatedSegments.push(seg);
        continue;
      }
      const existingDel = await loadTombstonesV2(store, prefix, seg);
      let added = 0;
      const mergedSet = new Set<number>(existingDel.toArray());
      for (const d of hits) {
        if (!mergedSet.has(d)) {
          mergedSet.add(d);
          added++;
        }
      }
      if (added === 0) {
        updatedSegments.push(seg);
        continue;
      }
      totalNewTombstones += added;
      const sortedDeletes = [...mergedSet].sort((a, b) => a - b);
      const nextSeg = await applyTombstonesV2(store, prefix, seg, sortedDeletes, nextGen, opts.inlineTombstoneMaxBytes);
      updatedSegments.push(nextSeg);
    }

    if (!built && totalNewTombstones === 0) {
      return { manifest: cur, segment: null, upserted: 0, tombstoned: 0 };
    }

    // Drop completely dead (100% deleted) segments from the active manifest so gcV2 can reclaim them.
    const liveSegments = updatedSegments.filter((s) => s.docs > s.deleted);
    const totalLiveDocs = liveSegments.reduce((sum, s) => sum + (s.docs - s.deleted), 0);

    const nextManifest: InlineManifestV2 = {
      format: FORMAT_V2,
      name,
      fingerprint: schema.fingerprint,
      generation: nextGen,
      nextStamp: built ? Math.max(cur.nextStamp, built.entry.stampMax + 1) : cur.nextStamp,
      nextSegment: built ? Math.max(cur.nextSegment + 1, initial.manifest.nextSegment + 1) : cur.nextSegment,
      docs: totalLiveDocs,
      segments: liveSegments,
      updated: Date.now(),
    };

    const ok = await commitManifestV2(store, prefix, nextManifest, loaded.etag);
    if (ok) {
      return {
        manifest: nextManifest,
        segment: built?.entry ?? null,
        upserted: built?.entry.docs ?? 0,
        tombstoned: totalNewTombstones,
      };
    }
  }

  throw new SearchError('backend_error', 'appendDeltaV2: too many concurrent writers (manifest conflicts)');
}

// ---- Compaction (Tiered Merge & Tombstone Stripping) -------------------------------------------------------

export interface CompactionPolicyV2 {
  /** Minimum same-tier segments before triggering a merge (default 4). */
  mergeFactor?: number;
  /** Maximum segments merged in a single compaction step (default 64, >= mergeFactor). */
  maxMergeSegments?: number;
  /** Rewrite a segment when `deleted / docs > deleteRatio` (default 0.25). */
  deleteRatio?: number;
  /** Max live docs in a single compacted output segment (default 16,000,000). */
  maxSegmentDocs?: number;
}

/**
 * Computes segment ID groups to compact under a tiered policy (same-tier merges, adjacent low-tier consolidation
 * when small segments span tiers, and high-tombstone rewrites). Every group is a contiguous slice in manifest order
 * (returned oldest-first) so newer-segment override semantics are never inverted.
 */
export function planCompactionV2(manifest: InlineManifestV2, policy: CompactionPolicyV2 = {}): string[][] {
  const f = Math.max(2, policy.mergeFactor ?? 4);
  const maxSegs = Math.max(f, policy.maxMergeSegments ?? 64);
  const ratio = policy.deleteRatio ?? 0.25;
  const cap = policy.maxSegmentDocs ?? 16_000_000;

  // Segments in manifest are newest-first; work oldest-first.
  const oldest = [...manifest.segments].reverse();
  const liveOf = (s: SegmentManifestEntryV2) => Math.max(0, s.docs - s.deleted);
  const tierOf = (s: SegmentManifestEntryV2) =>
    Math.max(0, Math.floor(Math.log(Math.max(1, liveOf(s)) / 1000) / Math.log(f)));

  /** Greedily packs a contiguous run `[start, end]` into chunks of <= `maxSegs` segments and <= `cap` live docs. */
  const packRun = (start: number, end: number, out: string[][]): void => {
    let k = start;
    while (end - k + 1 >= f) {
      let count = 0;
      let totalLive = 0;
      while (k + count <= end && count < maxSegs) {
        const nextLive = liveOf(oldest[k + count]!);
        if (count > 0 && totalLive + nextLive > cap) break;
        if (count === 0 && nextLive > cap) break;
        totalLive += nextLive;
        count++;
      }
      if (count >= 2) {
        out.push(oldest.slice(k, k + count).map((s) => s.id));
        k += count;
      } else {
        k++;
      }
    }
  };

  const groups: string[][] = [];
  let i = 0;
  while (i < oldest.length) {
    let j = i;
    const t = tierOf(oldest[i]!);
    while (j + 1 < oldest.length && tierOf(oldest[j + 1]!) === t) j++;
    if (j - i + 1 >= f) {
      packRun(i, j, groups);
    }
    i = j + 1;
  }

  // Fallback: if small segments are interleaved across low tiers (e.g. Tier-0 and Tier-1) so no single-tier run
  // reached `f`, pack contiguous runs of segments that each fit inside `cap`.
  if (groups.length === 0) {
    let p = 0;
    while (p < oldest.length) {
      if (liveOf(oldest[p]!) > cap) {
        p++;
        continue;
      }
      let q = p;
      while (q + 1 < oldest.length && liveOf(oldest[q + 1]!) <= cap) q++;
      if (q - p + 1 >= f) {
        packRun(p, q, groups);
      }
      p = q + 1;
    }
  }

  // Also compact individual segments with excessive tombstones (respecting `cap` so memory-bounded callers don't OOM).
  for (const s of oldest) {
    if (s.docs > 0 && liveOf(s) <= cap && s.deleted / s.docs > ratio && !groups.some((g) => g.includes(s.id))) {
      groups.push([s.id]);
    }
  }

  return groups;
}

export interface CompactV2Options {
  schema: ResolvedSchema;
  store: SegmentStoreV2;
  prefix: string;
  name: string;
  /** Explicit segment IDs to compact. If omitted, uses `forceAll` or `planCompactionV2`. */
  segmentIds?: readonly string[];
  /** Compact ALL segments in the manifest into 1 clean base segment. */
  forceAll?: boolean;
  policy?: CompactionPolicyV2;
  primarySort?: readonly SortKey[];
  secondaryOrders?: readonly (readonly SortKey[])[];
  inlineDocs?: boolean;
  inlineDocsMaxDocs?: number;
  compress?: Compressor;
  decompress?: (b: Uint8Array) => Promise<Uint8Array>;
  maxRetries?: number;
  inlineTombstoneMaxBytes?: number;
  /** `ids_filter` bits per document of the merged segment (default 18; merges add filters to old segments). */
  idFilterBitsPerId?: number;
}

export interface CompactV2Result {
  compacted: boolean;
  manifest: InlineManifestV2;
  segment: SegmentManifestEntryV2 | null;
  removedSegmentIds: string[];
}

/**
 * Compacts selected segments (or the first planned tier group, or all segments when `forceAll: true`) into a single
 * clean segment with all tombstones stripped, preserving concurrent deletes that arrive mid-compaction.
 */
export async function compactV2(opts: CompactV2Options): Promise<CompactV2Result> {
  const { schema, store, prefix, name } = opts;
  const maxRetries = opts.maxRetries ?? 8;

  // Verify stored fields cover all indexed fields before re-analyzing stored docs.
  if (schema.stored) {
    const needed = [
      ...schema.textFields,
      ...schema.filterable,
      ...schema.facets,
      ...schema.sortable,
      ...(schema.source.geo ? [schema.source.geo.lat, schema.source.geo.lng] : []),
    ];
    const missing = needed.filter((f) => !schema.stored!.includes(f));
    if (missing.length > 0) {
      throw new SearchError(
        'invalid_schema',
        `compaction needs every indexed field stored; missing ${missing.join(', ')}`,
      );
    }
  }

  const initial = await loadManifestV2(store, prefix, name, schema.fingerprint);
  const m0 = initial.manifest;
  if (m0.segments.length === 0) {
    return { compacted: false, manifest: m0, segment: null, removedSegmentIds: [] };
  }

  let targetIds: string[];
  if (opts.segmentIds && opts.segmentIds.length > 0) {
    targetIds = [...opts.segmentIds];
  } else if (opts.forceAll) {
    targetIds = [...m0.segments].reverse().map((s) => s.id);
  } else {
    const plan = planCompactionV2(m0, opts.policy);
    if (plan.length === 0) {
      return { compacted: false, manifest: m0, segment: null, removedSegmentIds: [] };
    }
    targetIds = plan[0]!;
  }

  const targetSet = new Set(targetIds);
  const inputEntries = targetIds.map((id) => {
    const found = m0.segments.find((s) => s.id === id);
    if (!found) throw new SearchError('invalid_request', `compactV2: unknown segment ${id}`);
    return found;
  });

  // Load initial tombstones and extract all live docs from inputs (deduplicating by id, highest stamp wins).
  const initialTombstones = new Map<string, RoaringBitmap>();
  const docById = new Map<string, { doc: Doc; stamp: number }>();
  // Map `(segId, localDocId)` -> doc `id` so any concurrent deletes arriving during compaction map cleanly.
  const inputDocIdMap = new Map<string, Map<number, string>>();

  for (const entry of inputEntries) {
    const del = await loadTombstonesV2(store, prefix, entry);
    initialTombstones.set(entry.id, del);
    const live = await readLiveDocsV2(store, prefix, entry, del, opts.decompress);
    const localToId = new Map<number, string>();
    for (const item of live) {
      const id = docId(schema, item.doc);
      localToId.set(item.localDocId, id);
      const prev = docById.get(id);
      if (!prev || item.stamp >= prev.stamp) {
        docById.set(id, { doc: item.doc, stamp: item.stamp });
      }
    }
    inputDocIdMap.set(entry.id, localToId);
  }

  let built: BuiltSegmentV2 | null = null;
  if (docById.size > 0) {
    const newSegId = `${segNameV2(m0.nextSegment)}-${nonceV2()}`;
    let minStamp = Infinity;
    for (const v of docById.values()) {
      if (v.stamp < minStamp) minStamp = v.stamp;
    }
    if (!Number.isFinite(minStamp)) minStamp = 0;
    let resolvedSecondary = opts.secondaryOrders;
    if (resolvedSecondary === undefined) {
      const inheritedKeys = new Set<string>();
      for (const e of inputEntries) {
        for (const k of e.secondaryOrders) inheritedKeys.add(k);
      }
      resolvedSecondary = [...inheritedKeys].map(parseSortOrderKey);
    }
    const builder = new SegmentBuilderV2(schema, store, prefix, newSegId, {
      stampBase: minStamp,
      primarySort: opts.primarySort ?? inputEntries[0]!.primarySort,
      secondaryOrders: resolvedSecondary,
      inlineDocs: opts.inlineDocs,
      inlineDocsMaxDocs: opts.inlineDocsMaxDocs,
      compress: opts.compress,
      idFilterBitsPerId: opts.idFilterBitsPerId,
    });
    for (const { doc, stamp } of docById.values()) {
      builder.add(doc, stamp);
    }
    built = await builder.finish();
  }

  const reader = new PageReaderV2(store, { budget: 32 << 20 });

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const loaded = attempt === 0 ? initial : await loadManifestV2(store, prefix, name, schema.fingerprint);
    const cur = loaded.manifest;
    const nextGen = cur.generation + 1;

    // Ensure every compacted input segment is still present in current manifest.
    for (const id of targetIds) {
      if (!cur.segments.some((s) => s.id === id)) {
        throw new SearchError('backend_error', `compactV2: input segment ${id} disappeared (concurrent compaction?)`);
      }
    }

    // Carry over any tombstones added to the input segments while compaction was running.
    let finalEntry = built?.entry ?? null;
    if (finalEntry) {
      const newlyDeletedIds = new Set<string>();
      for (const orig of inputEntries) {
        const now = cur.segments.find((s) => s.id === orig.id)!;
        if (now.deleted === orig.deleted && now.deletesKey === orig.deletesKey) continue;
        const oldDel = initialTombstones.get(orig.id)!;
        const curDel = await loadTombstonesV2(store, prefix, now);
        const diff = curDel.andNot(oldDel);
        const localMap = inputDocIdMap.get(orig.id)!;
        diff.forEach((localDocId) => {
          const id = localMap.get(localDocId);
          if (id) newlyDeletedIds.add(id);
        });
      }
      if (newlyDeletedIds.size > 0) {
        const hashTargets = [...newlyDeletedIds].map((id) => idHashes(id));
        const newHits = await findLocalDocIdsInSegment(store, prefix, finalEntry, hashTargets, reader);
        if (newHits.length > 0) {
          const sorted = [...new Set(newHits)].sort((a, b) => a - b);
          finalEntry = await applyTombstonesV2(
            store,
            prefix,
            finalEntry,
            sorted,
            nextGen,
            opts.inlineTombstoneMaxBytes,
          );
        }
      }
    }

    // Insert the new compacted segment at the oldest position of the compacted inputs (preserving newest-first order).
    const remaining: SegmentManifestEntryV2[] = [];
    let insertAt = -1;
    for (let i = 0; i < cur.segments.length; i++) {
      const s = cur.segments[i]!;
      if (targetSet.has(s.id)) {
        insertAt = remaining.length;
      } else {
        remaining.push(s);
      }
    }
    if (finalEntry && finalEntry.docs > finalEntry.deleted) {
      if (insertAt < 0) remaining.push(finalEntry);
      else remaining.splice(insertAt, 0, finalEntry);
    }

    const totalLiveDocs = remaining.reduce((sum, s) => sum + (s.docs - s.deleted), 0);
    const nextManifest: InlineManifestV2 = {
      format: FORMAT_V2,
      name,
      fingerprint: schema.fingerprint,
      generation: nextGen,
      nextStamp: cur.nextStamp,
      nextSegment: built ? Math.max(cur.nextSegment + 1, m0.nextSegment + 1) : cur.nextSegment,
      docs: totalLiveDocs,
      segments: remaining,
      updated: Date.now(),
    };

    const ok = await commitManifestV2(store, prefix, nextManifest, loaded.etag);
    if (ok) {
      return {
        compacted: true,
        manifest: nextManifest,
        segment: finalEntry,
        removedSegmentIds: targetIds,
      };
    }
  }

  throw new SearchError('backend_error', 'compactV2: too many concurrent writers (manifest conflicts)');
}

// ---- Garbage Collection ------------------------------------------------------------------------------------

export interface GcV2Options {
  store: SegmentStoreV2;
  prefix: string;
  name: string;
  fingerprint: string;
  /** Minimum object age in ms before deleting unreferenced files (default `0`). */
  minAgeMs?: number;
  /** Reference clock in ms since epoch (default `Date.now()`). */
  nowMs?: number;
}

export interface GcV2Result {
  deleted: string[];
  kept: number;
}

/**
 * Deletes unreferenced segment objects (`.eseg`, `.docs`, `.del`) under `<prefix>/seg/` that are no longer
 * referenced by `<prefix>/CURRENT` and are at least `minAgeMs` old.
 */
export async function gcV2(opts: GcV2Options): Promise<GcV2Result> {
  const { store, prefix, name, fingerprint } = opts;
  const minAgeMs = opts.minAgeMs ?? 0;
  const nowMs = opts.nowMs ?? Date.now();

  const { manifest } = await loadManifestV2(store, prefix, name, fingerprint);
  const referenced = new Set<string>();
  for (const s of manifest.segments) {
    referenced.add(esegKeyV2(prefix, s.id));
    if (!s.inlineDocs) referenced.add(docsKeyV2(prefix, s.id));
    if (s.deletesKey) referenced.add(delKeyV2(prefix, s.id, s.deletesKey));
  }

  const dead: string[] = [];
  let kept = 0;
  for await (const obj of store.list(`${prefix}/seg/`)) {
    if (referenced.has(obj.key)) {
      kept++;
    } else if (nowMs - obj.uploaded >= minAgeMs) {
      dead.push(obj.key);
    } else {
      kept++;
    }
  }

  if (dead.length > 0) {
    await store.delete(dead);
  }
  return { deleted: dead, kept };
}

/**
 * Resets an index's `CURRENT` manifest to an empty segment list (incrementing generation so readers invalidate).
 * Run {@link gcV2} afterwards to delete unreferenced segment files.
 */
export async function clearIndexV2(
  store: SegmentStoreV2,
  prefix: string,
  name: string,
  fingerprint: string,
  maxRetries = 8,
): Promise<InlineManifestV2> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const loaded = await loadManifestV2(store, prefix, name, fingerprint);
    if (loaded.manifest.segments.length === 0 && loaded.etag !== null) {
      return loaded.manifest;
    }
    const next: InlineManifestV2 = {
      ...emptyManifestV2(name, fingerprint),
      generation: loaded.manifest.generation + 1,
      nextStamp: loaded.manifest.nextStamp,
      nextSegment: loaded.manifest.nextSegment,
      updated: Date.now(),
    };
    if (await commitManifestV2(store, prefix, next, loaded.etag)) {
      return next;
    }
  }
  throw new SearchError('backend_error', 'clearIndexV2: too many concurrent writers (manifest conflicts)');
}
