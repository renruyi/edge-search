/**
 * Binary Format v2 (`ESEG2`) for `@edge-search/segments`.
 *
 * Design goals:
 * - **2 content-addressed immutable files per base segment** (`seg/<id>.eseg` + `seg/<id>.docs`), or **1 single file**
 *   (`seg/<id>.eseg` with `inlineDocs: true`) for tiny delta segments so a crawler tick is 2 R2 PUTs total (`.eseg` +
 *   `CURRENT`).
 * - **Single-GET Hot Header**: `[0, hotHeaderLen)` of `.eseg` holds the 64-byte header, section directory, segment
 *   metadata, `dict_idx`, `zones`, `fv` (facet value tables + exact whole-segment counts), and compact `typo` vocab —
 *   loaded in ONE coalesced range read on a cold isolate and pinned in the isolate LRU.
 * - **Inline Manifest in `CURRENT`**: small manifests (< 64 KiB) live directly inside `<prefix>/CURRENT`, cutting
 *   manifest loads from 4 sequential R2 ops (head+get pointer + head+get manifest) down to 1 single GET.
 * - **100% generic & schema-driven**: sections are addressed by string name (`col_s.<field>`, `ord.<key>`, etc.); no
 *   corpus-specific field names appear anywhere in the format.
 *
 * @module
 */
import type { SortKey } from '@edge-search/core';
import { ByteReader, ByteWriter, fromUtf8, utf8 } from '../bytes.js';

/** Storage format version for v2 segments. */
export const FORMAT_V2 = 2;

/** 8-byte file magic for `.eseg` index bundles (`"ESEG2\0\0\0"`). */
export const ESEG_MAGIC = new Uint8Array([0x45, 0x53, 0x45, 0x47, 0x32, 0x00, 0x00, 0x00]);

/** 8-byte file magic for standalone `.docs` document block files (`"EDOC2\0\0\0"`). */
export const EDOC_MAGIC = new Uint8Array([0x45, 0x44, 0x4f, 0x43, 0x32, 0x00, 0x00, 0x00]);

/** Fixed header size at offset 0 of every `.eseg` file. */
export const ESEG_HEADER_SIZE = 64;

/** Fixed header size at offset 0 of every standalone `.docs` file. */
export const EDOC_HEADER_SIZE = 32;

/** Documents per BP128 posting block. */
export const BLOCK_V2 = 128;

/** Posting blocks per L0 superblock (64 × 128 = 8,192 docs). */
export const SUPER_V2 = 64;

/** Documents per compressed stored-document block. */
export const STORED_BLOCK_V2 = 32;

/** Documents per min/max zone map entry. */
export const ZONE_V2 = 4096;

/** Target uncompressed size (bytes) of a front-coded dictionary leaf block. */
export const DICT_LEAF_TARGET = 4096;

/** Upper bound of BM25 saturated term frequency `tf*(k1+1)/(tf + k1*(1-b+b*dl/avgdl))` for k1=1.2. */
export const TFN_MAX_V2 = 2.2;

/** Maximum byte size for inline tombstones inside `CURRENT` before spilling to a separate `.del` object. */
export const INLINE_TOMBSTONE_MAX_BYTES = 16384;

/** Default doc threshold below which a delta segment embeds stored docs inside `.eseg` (2 R2 PUTs total). */
export const INLINE_DOCS_MAX_DOCS = 2048;

/** Bit flags in the `.eseg` header. */
export const ESEG_FLAG_INLINE_DOCS = 1 << 0;
export const ESEG_FLAG_HAS_GEO = 1 << 1;
export const ESEG_FLAG_HAS_TYPO = 1 << 2;
export const ESEG_FLAG_TYPO_IN_HOT = 1 << 3;

/** Standard section names inside `.eseg`. Dynamic sections use `col_f.<field>`, `col_s.<field>`, `ord.<key>`, `sv.<field>`. */
export const SEC_META = 'meta';
export const SEC_DICT_IDX = 'dict_idx';
export const SEC_ZONES = 'zones';
export const SEC_FV = 'fv';
export const SEC_TYPO = 'typo';
export const SEC_DICT_LEAVES = 'dict_leaves';
export const SEC_POST = 'post';
export const SEC_COL_FACETS = 'col_facets';
export const SEC_COL_GEO = 'col_geo';
export const SEC_COL_STAMP = 'col_stamp';
export const SEC_IDS = 'ids';
export const SEC_IDS_IDX = 'ids_idx';
/** Versioned per-segment ID membership filter (see `idfilter.ts`); absent in segments written before it existed. */
export const SEC_IDS_FILTER = 'ids_filter';
export const SEC_DOCS = 'docs';
export const SEC_DOCX = 'docx';

export const secColFacet = (field: string): string => `col_f.${field}`;
export const secColFacetMulti = (field: string): string => `col_fm.${field}`;
export const secColSort = (field: string): string => `col_s.${field}`;
export const secSortStrings = (field: string): string => `sv.${field}`;
export const secOrder = (orderKey: string): string => `ord.${orderKey}`;

/** Canonical key for a composite sort order (e.g. `[{field:'nst',dir:'desc'},{field:'posted',dir:'desc'}]` → `'nst:desc,posted:desc'`). */
export const sortOrderKey = (sort: readonly SortKey[]): string => sort.map((k) => `${k.field}:${k.dir}`).join(',');

/** Keyword (filter) term encoding: `\u0001<field>\u0001<value>`. Text terms never start with code unit ≤ 3. */
export const kwTermV2 = (field: string, value: string): string => `\u0001${field}\u0001${value}`;

/** Geohash cell term encoding: `\u0002<cell>`. */
export const geoTermV2 = (cell: string): string => `\u0002${cell}`;

/** True when a dictionary term is a full-text term (not a keyword filter or geohash cell). */
export const isTextTermV2 = (term: string): boolean => term.length > 0 && term.charCodeAt(0) > 3;

/** Posting list encoding kind stored per term in the dictionary. */
export const enum TermKind {
  /** BP128 doc deltas + field masks + u8 quantized BM25 tfn + L0/L1 block-max skip tables. */
  Bp128Text = 0,
  /** BP128 doc-only postings (sparse keyword/geohash filter). */
  Bp128Keyword = 1,
  /** Roaring container bitmap/array/run (dense or medium keyword/geohash filter). */
  RoaringKeyword = 2,
}

/** One named byte range inside an `.eseg` file. */
export interface SectionEntry {
  name: string;
  offset: number;
  length: number;
}

/** Parsed 64-byte `.eseg` file header. */
export interface EsegHeader {
  version: number;
  flags: number;
  docs: number;
  /** Byte length from offset 0 through the end of the Hot Header (fetch `[0, hotHeaderLen)` in 1 GET). */
  hotHeaderLen: number;
  dirOffset: number;
  dirLength: number;
  sectionCount: number;
  fileSize: number;
  stampMin: number;
  stampMax: number;
}

/** Bitfield lane specification for an auto-packed low-cardinality facet field inside `col_facets`. */
export interface PackedFacetLane {
  field: string;
  /** Byte offset within one doc's packed facet record (`0 .. recordBytes - 1`). */
  byteOffset: number;
  /** Bit shift within the byte/u16 (`0..7` for bitfields; `0` for full u8/u16 lanes). */
  bitShift: number;
  /** Bit width (`1..8` for bitfield/u8; `16` for u16). */
  bitWidth: number;
  /** True when value `0` means missing/null and ordinals are stored as `ord + 1`; false when `ord` is stored directly. */
  hasNull: boolean;
  /** Distinct values in `fv` for this field. */
  cardinality: number;
}

/** Encoding kind for an auto-narrowed sortable column. */
export const enum SortColKind {
  U16 = 0,
  U32 = 1,
  I32 = 2,
  F64 = 3,
  Str = 4,
  Mixed = 5,
}

/** Metadata of one sortable column inside `.eseg`. */
export interface SortColMeta {
  field: string;
  kind: SortColKind;
  /** Bytes per document (2, 4, or 8). */
  width: 2 | 4 | 8;
  /** True when an `sv.<field>` string table section exists. */
  hasStrings: boolean;
}

/** Metadata of one wide or multi-valued facet column stored outside `col_facets`. */
export interface WideFacetMeta {
  field: string;
  width: 2 | 4;
  multiValued: boolean;
  cardinality: number;
}

/** Compact JSON metadata stored in the `meta` section of the `.eseg` Hot Header. */
export interface SegmentMetaV2 {
  format: typeof FORMAT_V2;
  id: string;
  docs: number;
  stampMin: number;
  stampMax: number;
  /** True when `stamp(docId) = stampMin + (docs - 1 - docId)` (no custom stamps, no `col_stamp` section). */
  dense: boolean;
  /** Primary sort order in which `docId = 0 .. docs - 1` are laid out (empty = newest-first insertion order). */
  primarySort: SortKey[];
  /** Secondary sort orders that have precomputed `ord.<key>` `Uint32Array(docs)` permutation sections. */
  secondaryOrders: string[];
  /** Schema text field names in mask-bit order. */
  textFields: string[];
  /** Average token length per text field (for BM25). */
  avgLen: number[];
  /** Build-time field weights used to compute tight `maxImpact` skip bounds. */
  weights: number[];
  /** Auto-packed low-cardinality facet layout (`col_facets`). */
  packedFacets: {
    recordBytes: number;
    lanes: PackedFacetLane[];
  };
  /** Wide (>65k) or multi-valued facet columns stored in separate `col_f.<field>` sections. */
  wideFacets: WideFacetMeta[];
  /** Auto-narrowed sortable columns (`col_s.<field>`). */
  sortCols: SortColMeta[];
  /** Numeric fields present in the `zones` section (each entry = `[min f64, max f64]` per 4,096 docs). */
  zoneFields: string[];
  /** True when `col_geo` (`f32` lat/lng pairs) exists. */
  hasGeo: boolean;
  /** Schema keys stripped from `.docs` blocks (positional array encoding). */
  docSchemaKeys: string[];
  /** Number of 32-doc stored blocks. */
  docBlockCount: number;
  /** True when `docs` + `docx` sections are embedded inside `.eseg`. */
  inlineDocs: boolean;
  /** Dictionary term count and leaf count. */
  dictTerms: number;
  dictLeaves: number;
  /** Typo vocabulary term count (0 if none). */
  typoTerms: number;
}

/** One segment entry inside `InlineManifestV2` (stored in `<prefix>/CURRENT`). */
export interface SegmentManifestEntryV2 {
  id: string;
  docs: number;
  deleted: number;
  esegSize: number;
  /** Size of standalone `seg/<id>.docs`, or 0 when `inlineDocs: true`. */
  docsSize: number;
  inlineDocs: boolean;
  /** Byte length of `.eseg` Hot Header (`[0, hotHeaderLen)`), enabling a single cold range GET without HEAD. */
  hotHeaderLen: number;
  stampMin: number;
  stampMax: number;
  dense: boolean;
  primarySort: SortKey[];
  secondaryOrders: string[];
  /** Inline sorted deleted local docIDs (for small tombstone counts < `INLINE_TOMBSTONE_MAX_BYTES`). */
  inlineDeletes?: number[];
  /** External tombstone object key suffix (`del.<gen>-<nonce>`) when tombstones exceed inline cap. */
  deletesKey?: string;
  deletesSize?: number;
  /** Creation timestamp (ms since epoch). */
  created: number;
}

/**
 * Inline manifest stored directly in `<prefix>/CURRENT` (swapped atomically via conditional `etagMatches` PUT).
 * Keeps manifest refresh to 1 single R2 GET instead of 4 sequential ops.
 */
export interface InlineManifestV2 {
  format: typeof FORMAT_V2;
  name: string;
  fingerprint: string;
  generation: number;
  nextStamp: number;
  nextSegment: number;
  /** Total live (non-deleted) documents across all segments. */
  docs: number;
  /** Segments, newest first. */
  segments: SegmentManifestEntryV2[];
  updated: number;
}

/** Object storage key helpers for Format v2. */
export const currentKeyV2 = (prefix: string): string => `${prefix}/CURRENT`;
export const manifestArchiveKeyV2 = (prefix: string, gen: number, nonce: string): string =>
  `${prefix}/manifest/${String(gen).padStart(10, '0')}-${nonce}.json`;
export const esegKeyV2 = (prefix: string, segId: string): string => `${prefix}/seg/${segId}.eseg`;
export const docsKeyV2 = (prefix: string, segId: string): string => `${prefix}/seg/${segId}.docs`;
export const delKeyV2 = (prefix: string, segId: string, suffix: string): string => `${prefix}/seg/${segId}.${suffix}`;
export const segNameV2 = (n: number): string => `s${String(n).padStart(8, '0')}`;

export const emptyManifestV2 = (name: string, fingerprint: string): InlineManifestV2 => ({
  format: FORMAT_V2,
  name,
  fingerprint,
  generation: 0,
  nextStamp: 0,
  nextSegment: 1,
  docs: 0,
  segments: [],
  updated: Date.now(),
});

/** Aligns an offset up to the nearest multiple of `align` (power of 2). */
export const alignUp = (n: number, align: number): number => (n + (align - 1)) & ~(align - 1);

/** Encodes the fixed 64-byte `.eseg` header. */
export function encodeEsegHeader(h: EsegHeader): Uint8Array {
  const buf = new Uint8Array(ESEG_HEADER_SIZE);
  const dv = new DataView(buf.buffer);
  buf.set(ESEG_MAGIC, 0);
  dv.setUint16(8, h.version, true);
  dv.setUint16(10, h.flags, true);
  dv.setUint32(12, h.docs >>> 0, true);
  dv.setFloat64(16, h.hotHeaderLen, true);
  dv.setFloat64(24, h.dirOffset, true);
  dv.setUint32(32, h.dirLength >>> 0, true);
  dv.setUint32(36, h.sectionCount >>> 0, true);
  dv.setFloat64(40, h.fileSize, true);
  dv.setFloat64(48, h.stampMin, true);
  dv.setFloat64(56, h.stampMax, true);
  return buf;
}

/** Decodes and validates the 64-byte `.eseg` header. */
export function decodeEsegHeader(buf: Uint8Array, offset = 0): EsegHeader {
  if (buf.length - offset < ESEG_HEADER_SIZE) throw new Error('eseg header truncated');
  for (let i = 0; i < 8; i++) {
    if (buf[offset + i] !== ESEG_MAGIC[i]) throw new Error('invalid ESEG2 magic');
  }
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, ESEG_HEADER_SIZE);
  const version = dv.getUint16(8, true);
  if (version !== FORMAT_V2) throw new Error(`unsupported ESEG version ${version}`);
  return {
    version,
    flags: dv.getUint16(10, true),
    docs: dv.getUint32(12, true),
    hotHeaderLen: dv.getFloat64(16, true),
    dirOffset: dv.getFloat64(24, true),
    dirLength: dv.getUint32(32, true),
    sectionCount: dv.getUint32(36, true),
    fileSize: dv.getFloat64(40, true),
    stampMin: dv.getFloat64(48, true),
    stampMax: dv.getFloat64(56, true),
  };
}

/** Encodes the named section directory (`[u32 count][per section: str name, f64 offset, f64 length]`). */
export function encodeSectionDir(sections: readonly SectionEntry[]): Uint8Array {
  const w = new ByteWriter(sections.length * 32 + 16);
  w.u32(sections.length);
  for (const s of sections) {
    w.str(s.name);
    w.f64(s.offset);
    w.f64(s.length);
  }
  return w.finish();
}

/** Decodes the section directory into a Map for O(1) lookup by section name. */
export function decodeSectionDir(buf: Uint8Array, offset = 0, length = buf.length - offset): Map<string, SectionEntry> {
  const r = new ByteReader(buf.subarray(offset, offset + length));
  const count = r.u32();
  const out = new Map<string, SectionEntry>();
  for (let i = 0; i < count; i++) {
    const name = r.str();
    const off = r.f64();
    const len = r.f64();
    out.set(name, { name, offset: off, length: len });
  }
  return out;
}

/** Unpacked view of the Hot Header bytes `[0, hotHeaderLen)` — zero copies for embedded hot sections. */
export interface UnpackedHotHeader {
  header: EsegHeader;
  sections: Map<string, SectionEntry>;
  meta: SegmentMetaV2;
  /** Returns a zero-copy subarray if the named section lies completely within the Hot Header buffer, else null. */
  hotSlice(name: string): Uint8Array | null;
}

/**
 * Parses an `.eseg` Hot Header buffer `[0, hotHeaderLen)` in one shot (zero copies for embedded hot sections).
 */
export function unpackHotHeader(buf: Uint8Array): UnpackedHotHeader {
  const header = decodeEsegHeader(buf, 0);
  const sections = decodeSectionDir(buf, header.dirOffset, header.dirLength);
  const metaSec = sections.get(SEC_META);
  if (!metaSec) throw new Error('ESEG2 missing meta section');
  if (metaSec.offset + metaSec.length > buf.length) throw new Error('ESEG2 meta section outside hot header');
  const meta = JSON.parse(fromUtf8(buf.subarray(metaSec.offset, metaSec.offset + metaSec.length))) as SegmentMetaV2;
  return {
    header,
    sections,
    meta,
    hotSlice(name: string): Uint8Array | null {
      const s = sections.get(name);
      if (!s || s.offset + s.length > buf.length) return null;
      return buf.subarray(s.offset, s.offset + s.length);
    },
  };
}

/**
 * Assembles a complete `.eseg` buffer from hot sections (placed contiguously right after header + directory so
 * `[0, hotHeaderLen)` covers all of them) and cold sections (placed after `hotHeaderLen`, aligned to `align`).
 *
 * Returns the assembled bytes and the computed `EsegHeader` + section entries.
 */
export function assembleEseg(opts: {
  meta: SegmentMetaV2;
  hotSections: Array<{ name: string; data: Uint8Array }>;
  coldSections: Array<{ name: string; data: Uint8Array }>;
  align?: number;
}): { bytes: Uint8Array; header: EsegHeader; sections: SectionEntry[] } {
  const align = opts.align ?? 8;
  const metaBytes = utf8(JSON.stringify(opts.meta));
  const allHot = [{ name: SEC_META, data: metaBytes }, ...opts.hotSections];
  const allNames = [...allHot.map((s) => s.name), ...opts.coldSections.map((s) => s.name)];
  // Compute exact directory length first (offsets/lengths are fixed f64, so dir length depends only on section names).
  const dummyDir = encodeSectionDir(allNames.map((name) => ({ name, offset: 0, length: 0 })));
  const dirOffset = ESEG_HEADER_SIZE;
  const dirLength = dummyDir.length;

  let pos = alignUp(dirOffset + dirLength, align);
  const sections: SectionEntry[] = [];
  for (const s of allHot) {
    pos = alignUp(pos, align);
    sections.push({ name: s.name, offset: pos, length: s.data.length });
    pos += s.data.length;
  }
  const hotHeaderLen = alignUp(pos, align);
  pos = hotHeaderLen;
  for (const s of opts.coldSections) {
    pos = alignUp(pos, align);
    sections.push({ name: s.name, offset: pos, length: s.data.length });
    pos += s.data.length;
  }
  const fileSize = pos;

  let flags = 0;
  if (opts.meta.inlineDocs) flags |= ESEG_FLAG_INLINE_DOCS;
  if (opts.meta.hasGeo) flags |= ESEG_FLAG_HAS_GEO;
  if (opts.meta.typoTerms > 0) {
    flags |= ESEG_FLAG_HAS_TYPO;
    if (opts.hotSections.some((s) => s.name === SEC_TYPO)) flags |= ESEG_FLAG_TYPO_IN_HOT;
  }

  const header: EsegHeader = {
    version: FORMAT_V2,
    flags,
    docs: opts.meta.docs,
    hotHeaderLen,
    dirOffset,
    dirLength,
    sectionCount: sections.length,
    fileSize,
    stampMin: opts.meta.stampMin,
    stampMax: opts.meta.stampMax,
  };

  const out = new Uint8Array(fileSize);
  out.set(encodeEsegHeader(header), 0);
  out.set(encodeSectionDir(sections), dirOffset);
  let idx = 0;
  for (const s of allHot) out.set(s.data, sections[idx++]!.offset);
  for (const s of opts.coldSections) out.set(s.data, sections[idx++]!.offset);
  return { bytes: out, header, sections };
}
