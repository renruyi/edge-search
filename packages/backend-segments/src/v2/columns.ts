/**
 * Format v2 columnar doc-values, auto-packed facets, auto-narrowed sortables, `f32` geo, zone maps, sorted order
 * permutations, schema-key-stripped 32-doc `.docs` blocks, and sorted ID hash tables.
 *
 * 100% generic & schema-driven — zero hardcoded corpus field names.
 * All hot views create at most ONE `DataView` per buffer slice (eliminating v1's per-read `new DataView` GC churn).
 *
 * @module
 */
import { hash53, type Doc } from '@edge-search/core';
import { ByteReader, ByteWriter, fromUtf8, utf8 } from '../bytes.js';
import { deflateRaw, type Compressor } from '../deflate.js';
import { inflateRawSync } from './inflate.js';
import {
  EDOC_HEADER_SIZE,
  EDOC_MAGIC,
  FORMAT_V2,
  SortColKind,
  STORED_BLOCK_V2,
  ZONE_V2,
  type PackedFacetLane,
  type SortColMeta,
  type WideFacetMeta,
} from './format.js';
import { CONTAINER_ARRAY, CONTAINER_BITMAP, CONTAINER_RUN, ctz32, type RoaringBitmap } from './roaring.js';

/** High bit marking a multi-valued facet offset in a wide u32 facet column. */
export const FACET_MULTI_BIT = 0x80000000;

const NULL_U16 = 0xffff;
const NULL_U32 = 0xffffffff;
const NULL_I32 = -0x80000000;
const MIXED_NULL_HI = 0x7ff80000;
const MIXED_STR_HI = 0x7ff90000;
const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG_EQUATOR = 111.32;

// ---- 1. Auto-Packed Facet Columns & Value Tables -----------------------------------------------------------------

export interface FacetFieldInput {
  field: string;
  /** Per-doc values: `null` (missing), single `string`, or `string[]` (empty array = missing). */
  values: ReadonlyArray<string | readonly string[] | null | undefined>;
}

export interface FacetValueTable {
  field: string;
  /** Value strings in ordinal order (`0 .. cardinality - 1`). */
  values: string[];
  /** Whole-segment exact document count per ordinal. */
  counts: Uint32Array;
}

export interface EncodedFacets {
  packedMeta: { recordBytes: number; lanes: PackedFacetLane[] };
  packedBytes: Uint8Array;
  wideMeta: WideFacetMeta[];
  /** Wide column raw bytes keyed by field name. */
  wideCols: Map<string, Uint8Array>;
  /** Multi-valued overflow varint buffers keyed by field name (present only for multi-valued fields). */
  wideMulti: Map<string, Uint8Array>;
  /** Serialized `fv` Hot Header section (all facet value tables + whole-segment counts). */
  fvBytes: Uint8Array;
  /** Decoded value tables for immediate use. */
  tables: FacetValueTable[];
}

/**
 * Automatically plans bit-packing for low-cardinality single-value facets and encodes all facet columns + value tables.
 *
 * - Single-value fields needing 1..7 bits (`ceil(log2(distinct + (hasNull ? 1 : 0)))`) are bin-packed into shared `u8`
 *   bytes (e.g. 2b + 2b + 1b + 3b = 1 byte!).
 * - Single-value fields needing 8 bits get 1 byte; 9..16 bits get 2 bytes (`u16`).
 * - Multi-valued or >65,535-cardinality fields use a separate 4-byte `u32` column (+ `col_fm.<field>` overflow list).
 */
export function encodeFacetColumns(nDocs: number, inputs: readonly FacetFieldInput[]): EncodedFacets {
  const tables: FacetValueTable[] = [];
  interface Analyzed {
    field: string;
    multiValued: boolean;
    hasNull: boolean;
    cardinality: number;
    singleOrds: Int32Array | null; // -1 = null
    multiOrds: number[][] | null;
  }
  const analyzed: Analyzed[] = [];

  for (const inp of inputs) {
    const valToOrd = new Map<string, number>();
    const vals: string[] = [];
    const cnts: number[] = [];
    let multiValued = false;
    let hasNull = false;

    // First pass: collect distinct values & detect multi-value / null presence
    for (let i = 0; i < nDocs; i++) {
      const raw = inp.values[i];
      if (raw == null) {
        hasNull = true;
        continue;
      }
      if (typeof raw === 'string') {
        let ord = valToOrd.get(raw);
        if (ord === undefined) {
          ord = vals.length;
          valToOrd.set(raw, ord);
          vals.push(raw);
          cnts.push(0);
        }
        cnts[ord]!++;
      } else {
        if (raw.length === 0) {
          hasNull = true;
          continue;
        }
        if (raw.length > 1) multiValued = true;
        // Deduplicate within one doc
        if (raw.length === 1) {
          const v = raw[0]!;
          let ord = valToOrd.get(v);
          if (ord === undefined) {
            ord = vals.length;
            valToOrd.set(v, ord);
            vals.push(v);
            cnts.push(0);
          }
          cnts[ord]!++;
        } else {
          const seen = new Set<string>();
          for (let k = 0; k < raw.length; k++) {
            const v = raw[k]!;
            if (seen.has(v)) continue;
            seen.add(v);
            let ord = valToOrd.get(v);
            if (ord === undefined) {
              ord = vals.length;
              valToOrd.set(v, ord);
              vals.push(v);
              cnts.push(0);
            }
            cnts[ord]!++;
          }
        }
      }
    }

    tables.push({ field: inp.field, values: vals, counts: Uint32Array.from(cnts) });

    if (!multiValued && vals.length + (hasNull ? 1 : 0) <= 65536) {
      const singleOrds = new Int32Array(nDocs).fill(-1);
      for (let i = 0; i < nDocs; i++) {
        const raw = inp.values[i];
        if (raw == null) continue;
        if (typeof raw === 'string') singleOrds[i] = valToOrd.get(raw)!;
        else if (raw.length === 1) singleOrds[i] = valToOrd.get(raw[0]!)!;
      }
      analyzed.push({
        field: inp.field,
        multiValued: false,
        hasNull,
        cardinality: vals.length,
        singleOrds,
        multiOrds: null,
      });
    } else {
      const multiOrds: number[][] = new Array(nDocs);
      for (let i = 0; i < nDocs; i++) {
        const raw = inp.values[i];
        if (raw == null) {
          multiOrds[i] = [];
        } else if (typeof raw === 'string') {
          multiOrds[i] = [valToOrd.get(raw)!];
        } else {
          const seen = new Set<number>();
          const arr: number[] = [];
          for (let k = 0; k < raw.length; k++) {
            const o = valToOrd.get(raw[k]!)!;
            if (!seen.has(o)) {
              seen.add(o);
              arr.push(o);
            }
          }
          multiOrds[i] = arr;
        }
      }
      analyzed.push({ field: inp.field, multiValued, hasNull, cardinality: vals.length, singleOrds: null, multiOrds });
    }
  }

  // Greedy bit-packing into shared u8 lanes for fields needing <= 7 bits, then u8 (8 bits), then u16 (9..16 bits).
  const subByte: Array<{ a: Analyzed; bits: number }> = [];
  const fullByte: Analyzed[] = [];
  const twoByte: Analyzed[] = [];
  const wideList: Analyzed[] = [];

  for (const a of analyzed) {
    if (!a.singleOrds) {
      wideList.push(a);
      continue;
    }
    const states = Math.max(1, a.cardinality + (a.hasNull ? 1 : 0));
    const bits = states <= 1 ? 1 : 32 - Math.clz32(states - 1);
    if (bits <= 7) subByte.push({ a, bits });
    else if (bits === 8) fullByte.push(a);
    else twoByte.push(a);
  }

  // Sort sub-byte fields descending by bit width for First-Fit Decreasing bin packing into bytes.
  subByte.sort((x, y) => y.bits - x.bits);
  const byteUsed: number[] = []; // bits used in each shared u8 byte
  const lanes: PackedFacetLane[] = [];
  const laneSources: Array<{ lane: PackedFacetLane; ords: Int32Array }> = [];

  for (const { a, bits } of subByte) {
    let slot = -1;
    for (let bi = 0; bi < byteUsed.length; bi++) {
      if (byteUsed[bi]! + bits <= 8) {
        slot = bi;
        break;
      }
    }
    if (slot < 0) {
      slot = byteUsed.length;
      byteUsed.push(0);
    }
    const bitShift = byteUsed[slot]!;
    byteUsed[slot] = bitShift + bits;
    const lane: PackedFacetLane = {
      field: a.field,
      byteOffset: slot,
      bitShift,
      bitWidth: bits,
      hasNull: a.hasNull,
      cardinality: a.cardinality,
    };
    lanes.push(lane);
    laneSources.push({ lane, ords: a.singleOrds! });
  }

  let recordBytes = byteUsed.length;
  for (const a of fullByte) {
    const lane: PackedFacetLane = {
      field: a.field,
      byteOffset: recordBytes,
      bitShift: 0,
      bitWidth: 8,
      hasNull: a.hasNull,
      cardinality: a.cardinality,
    };
    recordBytes += 1;
    lanes.push(lane);
    laneSources.push({ lane, ords: a.singleOrds! });
  }
  for (const a of twoByte) {
    const lane: PackedFacetLane = {
      field: a.field,
      byteOffset: recordBytes,
      bitShift: 0,
      bitWidth: 16,
      hasNull: a.hasNull,
      cardinality: a.cardinality,
    };
    recordBytes += 2;
    lanes.push(lane);
    laneSources.push({ lane, ords: a.singleOrds! });
  }

  // Write interleaved packed facet record array (`recordBytes` bytes per doc)
  const packedBytes = new Uint8Array(nDocs * recordBytes);
  for (const { lane, ords } of laneSources) {
    const off = lane.byteOffset;
    const shift = lane.bitShift;
    const add = lane.hasNull ? 1 : 0;
    if (lane.bitWidth === 16) {
      for (let i = 0; i < nDocs; i++) {
        const o = ords[i]!;
        const v = o < 0 ? 0 : o + add;
        const p = i * recordBytes + off;
        packedBytes[p] = v & 0xff;
        packedBytes[p + 1] = (v >>> 8) & 0xff;
      }
    } else if (lane.bitWidth === 8) {
      for (let i = 0; i < nDocs; i++) {
        const o = ords[i]!;
        packedBytes[i * recordBytes + off] = o < 0 ? 0 : o + add;
      }
    } else {
      for (let i = 0; i < nDocs; i++) {
        const o = ords[i]!;
        const v = o < 0 ? 0 : o + add;
        const p = i * recordBytes + off;
        packedBytes[p] = packedBytes[p]! | (v << shift);
      }
    }
  }

  // Encode wide / multi-valued facet columns
  const wideMeta: WideFacetMeta[] = [];
  const wideCols = new Map<string, Uint8Array>();
  const wideMulti = new Map<string, Uint8Array>();
  for (const a of wideList) {
    const col = new Uint8Array(nDocs * 4);
    const dv = new DataView(col.buffer);
    const fm = a.multiValued ? new ByteWriter(1024) : null;
    const mo = a.multiOrds!;
    for (let i = 0; i < nDocs; i++) {
      const list = mo[i]!;
      if (list.length === 0) {
        dv.setUint32(i * 4, 0, true);
      } else if (list.length === 1) {
        dv.setUint32(i * 4, (list[0]! + 1) >>> 0, true);
      } else {
        const off = fm!.length;
        fm!.varint(list.length);
        for (let k = 0; k < list.length; k++) fm!.varint(list[k]! + 1);
        dv.setUint32(i * 4, (FACET_MULTI_BIT | off) >>> 0, true);
      }
    }
    wideMeta.push({ field: a.field, width: 4, multiValued: a.multiValued, cardinality: a.cardinality });
    wideCols.set(a.field, col);
    if (fm) wideMulti.set(a.field, fm.finish());
  }

  return {
    packedMeta: { recordBytes, lanes },
    packedBytes,
    wideMeta,
    wideCols,
    wideMulti,
    fvBytes: encodeFacetValueTables(tables),
    tables,
  };
}

/** Encodes all facet value tables + exact whole-segment counts into one compact Hot Header `fv` buffer. */
export function encodeFacetValueTables(tables: readonly FacetValueTable[]): Uint8Array {
  const w = new ByteWriter(4096);
  w.u16(tables.length);
  for (const t of tables) {
    w.str(t.field);
    w.u32(t.values.length);
    for (let i = 0; i < t.values.length; i++) {
      w.str(t.values[i]!);
      w.varint(t.counts[i]!);
    }
  }
  return w.finish();
}

/** Decodes one field's facet value table starting at `startPos` (right at its `u32 m` count). */
function decodeSingleFacetTable(buf: Uint8Array, field: string, startPos: number): FacetValueTable {
  const r = new ByteReader(buf, startPos);
  const m = r.u32();
  const values = new Array<string>(m);
  const counts = new Uint32Array(m);
  for (let j = 0; j < m; j++) {
    values[j] = r.str();
    counts[j] = r.varint();
  }
  return { field, values, counts };
}

/**
 * Lazily-decoded `Map<string, FacetValueTable>` over an immutable `fv` Hot Header buffer.
 *
 * Scanning field headers & varint byte lengths takes <0.1 ms with ZERO `TextDecoder` or string allocations,
 * so high-cardinality unrequested facets (e.g. 10K+ cities across 13 segments) cost 0 ms and 0 RAM on cold isolates.
 */
export class LazyFacetValueMap extends Map<string, FacetValueTable> {
  private readonly raw: Uint8Array;
  private readonly offsets = new Map<string, number>();
  private materializedAll = false;

  constructor(buf: Uint8Array) {
    super();
    this.raw = buf;
    if (buf.byteLength < 2) {
      this.materializedAll = true;
      return;
    }
    const r = new ByteReader(buf, 0);
    const n = r.u16();
    for (let i = 0; i < n; i++) {
      const field = r.str();
      this.offsets.set(field, r.pos);
      const m = r.u32();
      // Skip `m` `(varint len + bytes + varint count)` entries with zero allocations.
      let pos = r.pos;
      for (let j = 0; j < m; j++) {
        // skip string length varint + bytes
        let slen = 0;
        let shift = 0;
        for (;;) {
          const b = buf[pos++]!;
          slen |= (b & 0x7f) << shift;
          if (b < 0x80) break;
          shift += 7;
        }
        pos += slen;
        // skip count varint
        while (buf[pos++]! >= 0x80) {
          /* advance */
        }
      }
      r.pos = pos;
    }
  }

  private materializeAll(): void {
    if (this.materializedAll) return;
    for (const [field, off] of this.offsets) {
      if (!super.has(field)) {
        super.set(field, decodeSingleFacetTable(this.raw, field, off));
      }
    }
    this.materializedAll = true;
  }

  override get size(): number {
    return this.offsets.size;
  }

  override has(key: string): boolean {
    return this.offsets.has(key) || super.has(key);
  }

  override get(key: string): FacetValueTable | undefined {
    const cached = super.get(key);
    if (cached !== undefined) return cached;
    const off = this.offsets.get(key);
    if (off === undefined) return undefined;
    const table = decodeSingleFacetTable(this.raw, key, off);
    super.set(key, table);
    return table;
  }

  override set(key: string, value: FacetValueTable): this {
    this.offsets.set(key, -1);
    return super.set(key, value);
  }

  override delete(key: string): boolean {
    const had = this.offsets.delete(key);
    return super.delete(key) || had;
  }

  override clear(): void {
    this.offsets.clear();
    this.materializedAll = true;
    super.clear();
  }

  override keys(): MapIterator<string> {
    return this.offsets.keys();
  }

  override values(): MapIterator<FacetValueTable> {
    this.materializeAll();
    return super.values();
  }

  override entries(): MapIterator<[string, FacetValueTable]> {
    this.materializeAll();
    return super.entries();
  }

  override [Symbol.iterator](): MapIterator<[string, FacetValueTable]> {
    this.materializeAll();
    return super[Symbol.iterator]();
  }

  override forEach(
    callbackfn: (value: FacetValueTable, key: string, map: Map<string, FacetValueTable>) => void,
    thisArg?: unknown,
  ): void {
    this.materializeAll();
    super.forEach(callbackfn, thisArg);
  }
}

/** Decodes the `fv` Hot Header buffer lazily per field (copies the small `fv` slice so the parent Hot Header can GC). */
export function decodeFacetValueTablesLazy(
  buf: Uint8Array,
  offset = 0,
  length = buf.length - offset,
): Map<string, FacetValueTable> {
  const copy = buf.slice(offset, offset + length);
  return new LazyFacetValueMap(copy);
}

/** Decodes the `fv` Hot Header buffer into a Map keyed by field name. */
export function decodeFacetValueTables(
  buf: Uint8Array,
  offset = 0,
  length = buf.length - offset,
): Map<string, FacetValueTable> {
  const r = new ByteReader(buf.subarray(offset, offset + length));
  const n = r.u16();
  const out = new Map<string, FacetValueTable>();
  for (let i = 0; i < n; i++) {
    const field = r.str();
    const m = r.u32();
    const values = new Array<string>(m);
    const counts = new Uint32Array(m);
    for (let j = 0; j < m; j++) {
      values[j] = r.str();
      counts[j] = r.varint();
    }
    out.set(field, { field, values, counts });
  }
  return out;
}

/** Reads one doc's ordinal (`-1` if null, else `0`-based ordinal) from a packed facet lane. */
export function readPackedFacetOrd(
  packedBytes: Uint8Array,
  recordBytes: number,
  lane: PackedFacetLane,
  docId: number,
): number {
  const p = docId * recordBytes + lane.byteOffset;
  let raw: number;
  if (lane.bitWidth === 16) raw = packedBytes[p]! | (packedBytes[p + 1]! << 8);
  else if (lane.bitWidth === 8) raw = packedBytes[p]!;
  else raw = (packedBytes[p]! >>> lane.bitShift) & ((1 << lane.bitWidth) - 1);
  if (lane.hasNull) return raw === 0 ? -1 : raw - 1;
  return raw;
}

/**
 * Counts histograms for `lanes` across a list of `docIds` in ONE tight pass with ZERO heap allocations.
 * `outCounts[li]` must have length `>= lanes[li].cardinality`.
 */
export function countPackedFacetsArray(
  packedBytes: Uint8Array,
  recordBytes: number,
  lanes: readonly PackedFacetLane[],
  docIds: ArrayLike<number>,
  count: number,
  outCounts: readonly Uint32Array[],
): void {
  const nLanes = lanes.length;
  if (nLanes === 0 || count === 0) return;
  if (nLanes === 1) {
    const lane = lanes[0]!;
    const hist = outCounts[0]!;
    const off = lane.byteOffset;
    const bw = lane.bitWidth;
    const hasNull = lane.hasNull;
    if (bw === 8) {
      if (hasNull) {
        for (let k = 0; k < count; k++) {
          const v = packedBytes[docIds[k]! * recordBytes + off]!;
          if (v !== 0) hist[v - 1]!++;
        }
      } else {
        for (let k = 0; k < count; k++) hist[packedBytes[docIds[k]! * recordBytes + off]!]!++;
      }
      return;
    }
    if (bw === 16) {
      if (hasNull) {
        for (let k = 0; k < count; k++) {
          const p = docIds[k]! * recordBytes + off;
          const v = packedBytes[p]! | (packedBytes[p + 1]! << 8);
          if (v !== 0) hist[v - 1]!++;
        }
      } else {
        for (let k = 0; k < count; k++) {
          const p = docIds[k]! * recordBytes + off;
          hist[packedBytes[p]! | (packedBytes[p + 1]! << 8)]!++;
        }
      }
      return;
    }
    const shift = lane.bitShift;
    const mask = (1 << bw) - 1;
    if (hasNull) {
      for (let k = 0; k < count; k++) {
        const v = (packedBytes[docIds[k]! * recordBytes + off]! >>> shift) & mask;
        if (v !== 0) hist[v - 1]!++;
      }
    } else {
      for (let k = 0; k < count; k++) hist[(packedBytes[docIds[k]! * recordBytes + off]! >>> shift) & mask]!++;
    }
    return;
  }

  for (let li = 0; li < nLanes; li++) {
    const lane = lanes[li]!;
    const hist = outCounts[li]!;
    const off = lane.byteOffset;
    const bw = lane.bitWidth;
    const hasNull = lane.hasNull;
    if (bw === 8) {
      if (hasNull) {
        for (let k = 0; k < count; k++) {
          const v = packedBytes[docIds[k]! * recordBytes + off]!;
          if (v !== 0) hist[v - 1]!++;
        }
      } else {
        for (let k = 0; k < count; k++) hist[packedBytes[docIds[k]! * recordBytes + off]!]!++;
      }
    } else if (bw === 16) {
      if (hasNull) {
        for (let k = 0; k < count; k++) {
          const p = docIds[k]! * recordBytes + off;
          const v = packedBytes[p]! | (packedBytes[p + 1]! << 8);
          if (v !== 0) hist[v - 1]!++;
        }
      } else {
        for (let k = 0; k < count; k++) {
          const p = docIds[k]! * recordBytes + off;
          hist[packedBytes[p]! | (packedBytes[p + 1]! << 8)]!++;
        }
      }
    } else {
      const shift = lane.bitShift;
      const mask = (1 << bw) - 1;
      if (hasNull) {
        for (let k = 0; k < count; k++) {
          const v = (packedBytes[docIds[k]! * recordBytes + off]! >>> shift) & mask;
          if (v !== 0) hist[v - 1]!++;
        }
      } else {
        for (let k = 0; k < count; k++) hist[(packedBytes[docIds[k]! * recordBytes + off]! >>> shift) & mask]!++;
      }
    }
  }
}

/**
 * Counts histograms for `lanes` across every set docID in a {@link RoaringBitmap} in ONE tight zero-closure pass.
 * Walks Roaring containers (Array / Bitmap / Run) directly without per-doc JS callbacks.
 */
export function countPackedFacetsRoaring(
  packedBytes: Uint8Array,
  recordBytes: number,
  lanes: readonly PackedFacetLane[],
  bitmap: RoaringBitmap,
  outCounts: readonly Uint32Array[],
): void {
  const nLanes = lanes.length;
  if (nLanes === 0 || bitmap.isEmpty) return;

  const byteOff = new Int32Array(nLanes);
  const shift = new Int32Array(nLanes);
  const mask = new Int32Array(nLanes);
  const is16 = new Uint8Array(nLanes);
  const hasNull = new Uint8Array(nLanes);
  for (let li = 0; li < nLanes; li++) {
    const lane = lanes[li]!;
    byteOff[li] = lane.byteOffset;
    shift[li] = lane.bitShift;
    mask[li] = (1 << lane.bitWidth) - 1;
    is16[li] = lane.bitWidth === 16 ? 1 : 0;
    hasNull[li] = lane.hasNull ? 1 : 0;
  }

  const chunks = bitmap.chunks;
  for (let ci = 0; ci < chunks.length; ci++) {
    const ch = chunks[ci]!;
    const hi = ch.key << 16;
    const c = ch.container;
    if (c.type === CONTAINER_ARRAY) {
      const vals = c.data;
      const len = c.card;
      for (let i = 0; i < len; i++) {
        const base = (hi | vals[i]!) * recordBytes;
        for (let li = 0; li < nLanes; li++) {
          const p = base + byteOff[li]!;
          const raw = is16[li]
            ? packedBytes[p]! | (packedBytes[p + 1]! << 8)
            : (packedBytes[p]! >>> shift[li]!) & mask[li]!;
          if (hasNull[li]) {
            if (raw !== 0) outCounts[li]![raw - 1]!++;
          } else {
            outCounts[li]![raw]!++;
          }
        }
      }
    } else if (c.type === CONTAINER_BITMAP) {
      const words = c.data;
      for (let wi = 0; wi < 2048; wi++) {
        let w = words[wi]!;
        if (w === 0) continue;
        const wordBase = hi | (wi << 5);
        while (w !== 0) {
          const tz = ctz32(w);
          const base = (wordBase | tz) * recordBytes;
          for (let li = 0; li < nLanes; li++) {
            const p = base + byteOff[li]!;
            const raw = is16[li]
              ? packedBytes[p]! | (packedBytes[p + 1]! << 8)
              : (packedBytes[p]! >>> shift[li]!) & mask[li]!;
            if (hasNull[li]) {
              if (raw !== 0) outCounts[li]![raw - 1]!++;
            } else {
              outCounts[li]![raw]!++;
            }
          }
          w &= w - 1;
        }
      }
    } else if (c.type === CONTAINER_RUN) {
      const runs = c.data;
      const rLen = runs.length;
      for (let i = 0; i < rLen; i += 2) {
        let base = (hi | runs[i]!) * recordBytes;
        const endBase = (hi | (runs[i]! + runs[i + 1]!)) * recordBytes;
        for (; base <= endBase; base += recordBytes) {
          for (let li = 0; li < nLanes; li++) {
            const p = base + byteOff[li]!;
            const raw = is16[li]
              ? packedBytes[p]! | (packedBytes[p + 1]! << 8)
              : (packedBytes[p]! >>> shift[li]!) & mask[li]!;
            if (hasNull[li]) {
              if (raw !== 0) outCounts[li]![raw - 1]!++;
            } else {
              outCounts[li]![raw]!++;
            }
          }
        }
      }
    }
  }
}

/** Reads multi-valued ordinals for one doc from a wide u32 facet column (`col_f` + `col_fm`), calling `onOrd`. */
export function readWideFacetDoc(
  colView: DataView,
  multiBuf: Uint8Array | null,
  docId: number,
  onOrd: (ord: number) => void,
): void {
  const v = colView.getUint32(docId * 4, true);
  if (v === 0) return;
  if ((v & FACET_MULTI_BIT) === 0) {
    onOrd(v - 1);
    return;
  }
  if (!multiBuf) return;
  const r = new ByteReader(multiBuf, v & ~FACET_MULTI_BIT);
  const c = r.varint();
  for (let i = 0; i < c; i++) onOrd(r.varint() - 1);
}

// ---- 2. Auto-Narrowing Sortable Columns & String Tables ----------------------------------------------------------

export interface EncodedSortCol {
  meta: SortColMeta;
  bytes: Uint8Array;
  /** Present when `meta.hasStrings` is true (`sv.<field>` section). */
  stringTable?: Uint8Array;
}

/** Encodes a string table (`sv.<field>`) as `[u32 count][str 0][str 1]...`. */
export function encodeStringTable(strings: readonly string[]): Uint8Array {
  const w = new ByteWriter(strings.length * 16 + 8);
  w.u32(strings.length);
  for (let i = 0; i < strings.length; i++) w.str(strings[i]!);
  return w.finish();
}

/** Decodes a string table (`sv.<field>`). */
export function decodeStringTable(buf: Uint8Array, offset = 0, length = buf.length - offset): string[] {
  const r = new ByteReader(buf.subarray(offset, offset + length));
  const n = r.u32();
  const out = new Array<string>(n);
  for (let i = 0; i < n; i++) out[i] = r.str();
  return out;
}

/**
 * Inspects all values of a sortable field and encodes using the narrowest lossless width:
 * - `U16` (2 B/doc): integers in `[0, 65534]`
 * - `U32` (4 B/doc): integers in `[0, 4294967294]`
 * - `I32` (4 B/doc): signed integers in `[-2147483647, 2147483647]`
 * - `F64` (8 B/doc): floats / large integers
 * - `Str` (4 B/doc): strings stored as 1-based lexicographic sort rank (`0 = null`) + sorted `sv` table
 * - `Mixed` (8 B/doc): mixed numbers + strings (tagged-NaN f64 + `sv` table)
 */
export function encodeSortColumn(
  field: string,
  values: ReadonlyArray<number | string | null | undefined>,
): EncodedSortCol {
  const n = values.length;
  let hasNum = false;
  let hasStr = false;
  let allInt = true;
  let minNum = Infinity;
  let maxNum = -Infinity;

  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v))) continue;
    if (typeof v === 'number') {
      hasNum = true;
      if (!Number.isInteger(v)) allInt = false;
      if (v < minNum) minNum = v;
      if (v > maxNum) maxNum = v;
    } else {
      hasStr = true;
    }
  }

  // String-only column: store 1-based lexicographic sort rank so sort comparisons need ZERO string lookups!
  if (hasStr && !hasNum) {
    const unique = new Set<string>();
    for (let i = 0; i < n; i++) {
      const v = values[i];
      if (typeof v === 'string') unique.add(v);
    }
    const sorted = [...unique].sort(); // JS code-unit order matches compareValues
    const rankOf = new Map<string, number>();
    for (let i = 0; i < sorted.length; i++) rankOf.set(sorted[i]!, i + 1);
    const bytes = new Uint8Array(n * 4);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < n; i++) {
      const v = values[i];
      dv.setUint32(i * 4, typeof v === 'string' ? rankOf.get(v)! : 0, true);
    }
    return {
      meta: { field, kind: SortColKind.Str, width: 4, hasStrings: true },
      bytes,
      stringTable: encodeStringTable(sorted),
    };
  }

  // Mixed numbers + strings
  if (hasStr && hasNum) {
    const strs: string[] = [];
    const ordOf = new Map<string, number>();
    const bytes = new Uint8Array(n * 8);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < n; i++) {
      const v = values[i];
      const p = i * 8;
      if (v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v))) {
        dv.setUint32(p, 0, true);
        dv.setUint32(p + 4, MIXED_NULL_HI, true);
      } else if (typeof v === 'number') {
        dv.setFloat64(p, v, true);
      } else {
        let ord = ordOf.get(v);
        if (ord === undefined) {
          ord = strs.length;
          ordOf.set(v, ord);
          strs.push(v);
        }
        dv.setUint32(p, ord + 1, true);
        dv.setUint32(p + 4, MIXED_STR_HI, true);
      }
    }
    return {
      meta: { field, kind: SortColKind.Mixed, width: 8, hasStrings: true },
      bytes,
      stringTable: encodeStringTable(strs),
    };
  }

  // Numeric-only (or all-null → U16)
  if (!hasNum || (allInt && minNum >= 0 && maxNum <= 65534)) {
    const bytes = new Uint8Array(n * 2);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < n; i++) {
      const v = values[i];
      dv.setUint16(i * 2, typeof v === 'number' && !Number.isNaN(v) ? v : NULL_U16, true);
    }
    return { meta: { field, kind: SortColKind.U16, width: 2, hasStrings: false }, bytes };
  }
  if (allInt && minNum >= 0 && maxNum <= 0xfffffffe) {
    const bytes = new Uint8Array(n * 4);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < n; i++) {
      const v = values[i];
      dv.setUint32(i * 4, typeof v === 'number' && !Number.isNaN(v) ? v >>> 0 : NULL_U32, true);
    }
    return { meta: { field, kind: SortColKind.U32, width: 4, hasStrings: false }, bytes };
  }
  if (allInt && minNum >= -2147483647 && maxNum <= 2147483647) {
    const bytes = new Uint8Array(n * 4);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < n; i++) {
      const v = values[i];
      dv.setInt32(i * 4, typeof v === 'number' && !Number.isNaN(v) ? v | 0 : NULL_I32, true);
    }
    return { meta: { field, kind: SortColKind.I32, width: 4, hasStrings: false }, bytes };
  }
  const bytes = new Uint8Array(n * 8);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < n; i++) {
    const v = values[i];
    dv.setFloat64(i * 8, typeof v === 'number' ? v : Number.NaN, true);
  }
  return { meta: { field, kind: SortColKind.F64, width: 8, hasStrings: false }, bytes };
}

/**
 * Zero-allocation view over a sortable column slice (holds ONE `DataView` for its lifetime).
 */
export class SortColumnView {
  private readonly dv: DataView;
  readonly kind: SortColKind;
  readonly width: 2 | 4 | 8;

  constructor(
    readonly meta: SortColMeta,
    readonly buf: Uint8Array,
    readonly strings: readonly string[] | null = null,
  ) {
    this.kind = meta.kind;
    this.width = meta.width;
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  /** Fast numeric read (`NaN` when null or non-numeric). Zero allocations! */
  getNumber(docId: number): number {
    switch (this.kind) {
      case SortColKind.U16: {
        const v = this.dv.getUint16(docId << 1, true);
        return v === NULL_U16 ? Number.NaN : v;
      }
      case SortColKind.U32: {
        const v = this.dv.getUint32(docId << 2, true);
        return v === NULL_U32 ? Number.NaN : v;
      }
      case SortColKind.I32: {
        const v = this.dv.getInt32(docId << 2, true);
        return v === NULL_I32 ? Number.NaN : v;
      }
      case SortColKind.F64:
        return this.dv.getFloat64(docId << 3, true);
      case SortColKind.Mixed: {
        const p = docId << 3;
        const hi = this.dv.getUint32(p + 4, true);
        if (hi === MIXED_NULL_HI || hi === MIXED_STR_HI) return Number.NaN;
        return this.dv.getFloat64(p, true);
      }
      default:
        return Number.NaN;
    }
  }

  /** Fast string sort-rank read (`0` when null, `1..M` in ascending code-unit order) for `SortColKind.Str`. */
  getStringRank(docId: number): number {
    return this.dv.getUint32(docId << 2, true);
  }

  /** General value read (`number | string | null`). */
  getValue(docId: number): number | string | null {
    switch (this.kind) {
      case SortColKind.U16: {
        const v = this.dv.getUint16(docId << 1, true);
        return v === NULL_U16 ? null : v;
      }
      case SortColKind.U32: {
        const v = this.dv.getUint32(docId << 2, true);
        return v === NULL_U32 ? null : v;
      }
      case SortColKind.I32: {
        const v = this.dv.getInt32(docId << 2, true);
        return v === NULL_I32 ? null : v;
      }
      case SortColKind.F64: {
        const v = this.dv.getFloat64(docId << 3, true);
        return Number.isNaN(v) ? null : v;
      }
      case SortColKind.Str: {
        const rank = this.dv.getUint32(docId << 2, true);
        return rank === 0 ? null : (this.strings?.[rank - 1] ?? null);
      }
      case SortColKind.Mixed: {
        const p = docId << 3;
        const hi = this.dv.getUint32(p + 4, true);
        if (hi === MIXED_STR_HI) {
          const ord = this.dv.getUint32(p, true);
          return this.strings?.[ord - 1] ?? null;
        }
        if (hi === MIXED_NULL_HI && this.dv.getUint32(p, true) === 0) return null;
        const v = this.dv.getFloat64(p, true);
        return Number.isNaN(v) ? null : v;
      }
    }
  }
}

// ---- 3. Geo Column (`f32` lat/lng pairs = 8 B/doc) ---------------------------------------------------------------

/** Encodes `lat`/`lng` arrays into interleaved `f32` pairs (8 B/doc; `NaN` for missing coordinates). */
export function encodeGeoColumn(
  lats: ReadonlyArray<number | null | undefined>,
  lngs: ReadonlyArray<number | null | undefined>,
): Uint8Array {
  const n = lats.length;
  const out = new Uint8Array(n * 8);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < n; i++) {
    const la = lats[i];
    const ln = lngs[i];
    if (typeof la === 'number' && typeof ln === 'number' && !Number.isNaN(la) && !Number.isNaN(ln)) {
      dv.setFloat32(i * 8, la, true);
      dv.setFloat32(i * 8 + 4, ln, true);
    } else {
      dv.setFloat32(i * 8, Number.NaN, true);
      dv.setFloat32(i * 8 + 4, Number.NaN, true);
    }
  }
  return out;
}

/** Zero-allocation view over `col_geo` (`f32` `[lat, lng]` pairs). */
export class GeoColumnView {
  private readonly dv: DataView;

  constructor(readonly buf: Uint8Array) {
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  getLat(docId: number): number {
    return this.dv.getFloat32(docId << 3, true);
  }

  getLng(docId: number): number {
    return this.dv.getFloat32((docId << 3) + 4, true);
  }

  /**
   * Squared equirectangular distance in km² from `(lat0, lng0)` with precomputed `kmLng = kmPerDegLng(lat0)`.
   * Returns `NaN` when the document has no coordinates. Matches `@edge-search/core`'s `distanceKm`.
   */
  distance2Km(
    docId: number,
    lat0: number,
    lng0: number,
    kmLng = KM_PER_DEG_LNG_EQUATOR * Math.cos((lat0 * Math.PI) / 180),
  ): number {
    const p = docId << 3;
    const lat = this.dv.getFloat32(p, true);
    if (Number.isNaN(lat)) return Number.NaN;
    const lng = this.dv.getFloat32(p + 4, true);
    const dy = (lat - lat0) * KM_PER_DEG_LAT;
    const dx = (lng - lng0) * kmLng;
    return dx * dx + dy * dy;
  }
}

// ---- 4. Zone Maps (4,096-doc min/max) ----------------------------------------------------------------------------

/**
 * Encodes 4,096-doc zone min/max pairs (`f64`) for `fields` (order = `SegmentMetaV2.zoneFields`).
 * Zones with no finite numeric values store `[NaN, NaN]`.
 */
export function encodeZoneMap(
  nDocs: number,
  fields: ReadonlyArray<ReadonlyArray<number | string | null | undefined>>,
): Uint8Array {
  const nZones = Math.ceil(nDocs / ZONE_V2);
  const nf = fields.length;
  const out = new Uint8Array(nZones * nf * 16);
  const dv = new DataView(out.buffer);
  for (let z = 0; z < nZones; z++) {
    const start = z * ZONE_V2;
    const end = Math.min(nDocs, start + ZONE_V2);
    for (let fi = 0; fi < nf; fi++) {
      const col = fields[fi]!;
      let min = Infinity;
      let max = -Infinity;
      for (let i = start; i < end; i++) {
        const v = col[i];
        if (typeof v === 'number' && !Number.isNaN(v)) {
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }
      const p = (z * nf + fi) * 16;
      if (min === Infinity) {
        dv.setFloat64(p, Number.NaN, true);
        dv.setFloat64(p + 8, Number.NaN, true);
      } else {
        dv.setFloat64(p, min, true);
        dv.setFloat64(p + 8, max, true);
      }
    }
  }
  return out;
}

/** Zero-allocation view over the `zones` Hot Header section. */
export class ZoneMapView {
  private readonly dv: DataView;
  readonly zoneCount: number;

  constructor(
    readonly fields: readonly string[],
    readonly buf: Uint8Array,
  ) {
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.zoneCount = fields.length > 0 ? Math.floor(buf.byteLength / (fields.length * 16)) : 0;
  }

  min(zone: number, fieldIdx: number): number {
    return this.dv.getFloat64((zone * this.fields.length + fieldIdx) * 16, true);
  }

  max(zone: number, fieldIdx: number): number {
    return this.dv.getFloat64((zone * this.fields.length + fieldIdx) * 16 + 8, true);
  }

  /** True if zone `z` could hold a value satisfying numeric range `r`. */
  mayMatch(
    zone: number,
    fieldIdx: number,
    r: { gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string },
  ): boolean {
    const mn = this.min(zone, fieldIdx);
    if (Number.isNaN(mn)) return true;
    const mx = this.max(zone, fieldIdx);
    if (typeof r.gt === 'number' && !(mx > r.gt)) return false;
    if (typeof r.gte === 'number' && !(mx >= r.gte)) return false;
    if (typeof r.lt === 'number' && !(mn < r.lt)) return false;
    if (typeof r.lte === 'number' && !(mn <= r.lte)) return false;
    return true;
  }
}

// ---- 5. Precomputed Secondary Sort Order Permutation (`ord.<key>`) -----------------------------------------------

/** Encodes a `docIds` permutation as little-endian `u32[]`. */
export function encodeOrderTable(docIds: ArrayLike<number>): Uint8Array {
  const n = docIds.length;
  const out = new Uint8Array(n * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < n; i++) dv.setUint32(i * 4, docIds[i]! >>> 0, true);
  return out;
}

/** Decodes a little-endian `u32[]` order table (alignment-safe, zero-copy when 4-byte aligned). */
export function decodeOrderTable(buf: Uint8Array, offset = 0, length = buf.length - offset): Uint32Array {
  const count = length >>> 2;
  const absOff = buf.byteOffset + offset;
  if ((absOff & 3) === 0) return new Uint32Array(buf.buffer, absOff, count);
  const copy = new Uint8Array(length);
  copy.set(buf.subarray(offset, offset + length));
  return new Uint32Array(copy.buffer, 0, count);
}

// ---- 6. Schema-Key-Stripped 32-Doc Stored Blocks (`.docs` / `docx`) ----------------------------------------------

const DOC_HAS_EXTRA_BIT = 0x40000000;
const MASK_BITS_PER_WORD = 30;

/**
 * Collects up to `maxKeys` most frequent top-level property keys across `docs` for positional key-stripping.
 * Works with any arbitrary JSON document schema.
 */
export function collectDocSchemaKeys(docs: readonly Doc[], maxKeys = 60): string[] {
  const freq = new Map<string, number>();
  const sampleStep = Math.max(1, Math.floor(docs.length / 4096));
  for (let i = 0; i < docs.length; i += sampleStep) {
    const d = docs[i]!;
    for (const k of Object.keys(d)) freq.set(k, (freq.get(k) ?? 0) + 1);
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, maxKeys)
    .map(([k]) => k);
}

const DOC_BLOCK_FRAMED_U16 = 0x02;
const DOC_BLOCK_FRAMED_U32 = 0x03;

/**
 * Encodes a block of up to 32 documents by stripping repeated `schemaKeys` into bitmask-indexed positional arrays,
 * framing each document with a compact `[magic, count, offsets...]` header so individual documents can be lazily
 * `JSON.parse`d on demand without parsing the other 31 docs, while compressing all 32 docs together in ONE
 * `deflate-raw` block for full cross-document LZ77 compression.
 */
export async function encodeDocBlock(
  docs: readonly Doc[],
  schemaKeys: readonly string[],
  compress: Compressor = deflateRaw,
): Promise<Uint8Array> {
  const keyIndex = new Map<string, number>();
  for (let i = 0; i < schemaKeys.length; i++) keyIndex.set(schemaKeys[i]!, i);
  const nMaskWords = Math.max(1, Math.ceil(schemaKeys.length / MASK_BITS_PER_WORD));
  const n = docs.length;
  const parts: Uint8Array[] = new Array(n);
  let payloadBytes = 0;

  for (let di = 0; di < n; di++) {
    const d = docs[di]!;
    const masks = new Array<number>(nMaskWords).fill(0);
    const vals: unknown[] = [];
    let extra: Record<string, unknown> | null = null;

    for (let ki = 0; ki < schemaKeys.length; ki++) {
      const k = schemaKeys[ki]!;
      if (Object.prototype.hasOwnProperty.call(d, k) && d[k] !== undefined) {
        const w = Math.floor(ki / MASK_BITS_PER_WORD);
        masks[w] = masks[w]! | (1 << (ki % MASK_BITS_PER_WORD));
        vals.push(d[k]);
      }
    }
    for (const k of Object.keys(d)) {
      if (!keyIndex.has(k) && d[k] !== undefined) {
        extra ??= {};
        extra[k] = d[k];
      }
    }
    if (extra) masks[0] = masks[0]! | DOC_HAS_EXTRA_BIT;
    const row: unknown[] = nMaskWords === 1 ? [masks[0], ...vals] : [...masks, ...vals];
    if (extra) row.push(extra);
    const enc = utf8(JSON.stringify(row));
    parts[di] = enc;
    payloadBytes += enc.byteLength;
  }

  const hdrU16 = 2 + (n + 1) * 2;
  const useU16 = hdrU16 + payloadBytes <= 0xffff;
  const hdrLen = useU16 ? hdrU16 : 2 + (n + 1) * 4;
  const raw = new Uint8Array(hdrLen + payloadBytes);
  raw[0] = useU16 ? DOC_BLOCK_FRAMED_U16 : DOC_BLOCK_FRAMED_U32;
  raw[1] = n;
  const dv = new DataView(raw.buffer, raw.byteOffset, hdrLen);
  let pos = hdrLen;
  for (let di = 0; di < n; di++) {
    if (useU16) dv.setUint16(2 + di * 2, pos, true);
    else dv.setUint32(2 + di * 4, pos, true);
    const part = parts[di]!;
    raw.set(part, pos);
    pos += part.byteLength;
  }
  if (useU16) dv.setUint16(2 + n * 2, pos, true);
  else dv.setUint32(2 + n * 4, pos, true);

  return compress(raw);
}

function hydrateDocRow(row: unknown[], schemaKeys: readonly string[], nMaskWords: number): Doc {
  const mask0 = row[0] as number;
  const hasExtra = (mask0 & DOC_HAS_EXTRA_BIT) !== 0;
  const doc: Doc = {};
  let vp = nMaskWords;
  for (let ki = 0; ki < schemaKeys.length; ki++) {
    const w = Math.floor(ki / MASK_BITS_PER_WORD);
    const m = (row[w] as number) & ~DOC_HAS_EXTRA_BIT;
    if ((m & (1 << (ki % MASK_BITS_PER_WORD))) !== 0) {
      doc[schemaKeys[ki]!] = row[vp++];
    }
  }
  if (hasExtra) {
    const extra = row[vp] as Record<string, unknown>;
    for (const k of Object.keys(extra)) doc[k] = extra[k];
  }
  return doc;
}

/**
 * Inflated 32-doc block view that parses ONLY the requested slot(s) on demand (eliminating up to 31 wasted
 * `JSON.parse` calls per scattered cold block) and caches hydrated slots inside `SharedPageCacheV2`.
 * Automatically supports both per-doc framed (`0x02`/`0x03`) and legacy JSON-array (`[`) blocks.
 */
export class LazyDocBlock {
  readonly count: number;
  readonly byteSize: number;
  private readonly nMaskWords: number;
  private readonly docs: Array<Doc | undefined>;
  private readonly framedKind: 0 | 2 | 3;
  private readonly dv: DataView | null;
  private readonly legacyRows: unknown[][] | null;

  constructor(
    readonly raw: Uint8Array,
    private readonly schemaKeys: readonly string[],
  ) {
    this.nMaskWords = Math.max(1, Math.ceil(schemaKeys.length / MASK_BITS_PER_WORD));
    const b0 = raw.byteLength > 0 ? raw[0]! : 0;
    if (b0 === DOC_BLOCK_FRAMED_U16 || b0 === DOC_BLOCK_FRAMED_U32) {
      this.framedKind = b0;
      this.count = raw[1]!;
      this.dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      this.legacyRows = null;
      this.docs = new Array(this.count);
      this.byteSize = raw.byteLength + 256;
    } else {
      this.framedKind = 0;
      this.dv = null;
      this.legacyRows = JSON.parse(fromUtf8(raw)) as unknown[][];
      this.count = this.legacyRows.length;
      this.docs = new Array(this.count);
      this.byteSize = Math.max(1024, raw.byteLength * 2);
    }
  }

  /** Lazily parses and caches ONLY document slot `slot` (`0 .. count - 1`). */
  getDoc(slot: number): Doc | undefined {
    if (slot < 0 || slot >= this.count) return undefined;
    const cached = this.docs[slot];
    if (cached) return cached;
    let row: unknown[];
    if (this.framedKind === DOC_BLOCK_FRAMED_U16) {
      const start = this.dv!.getUint16(2 + slot * 2, true);
      const end = this.dv!.getUint16(2 + (slot + 1) * 2, true);
      row = JSON.parse(fromUtf8(this.raw.subarray(start, end))) as unknown[];
    } else if (this.framedKind === DOC_BLOCK_FRAMED_U32) {
      const start = this.dv!.getUint32(2 + slot * 4, true);
      const end = this.dv!.getUint32(2 + (slot + 1) * 4, true);
      row = JSON.parse(fromUtf8(this.raw.subarray(start, end))) as unknown[];
    } else {
      row = this.legacyRows![slot]!;
    }
    const doc = hydrateDocRow(row, this.schemaKeys, this.nMaskWords);
    this.docs[slot] = doc;
    return doc;
  }

  /** Materializes all documents in the block (for full-block scans/compaction). */
  allDocs(): Doc[] {
    const out: Doc[] = new Array(this.count);
    for (let i = 0; i < this.count; i++) out[i] = this.getDoc(i)!;
    return out;
  }
}

/**
 * Synchronously inflates a compressed 32-doc block into a {@link LazyDocBlock} using pure-JS RFC 1951
 * `inflateRawSync` — zero `JSON.parse` work until `getDoc(slot)` is called for specific hit slots!
 */
export function decodeLazyDocBlockSync(compressed: Uint8Array, schemaKeys: readonly string[]): LazyDocBlock {
  const raw = inflateRawSync(compressed, compressed.byteLength * 4);
  return new LazyDocBlock(raw, schemaKeys);
}

/**
 * Synchronously decodes all documents of a compressed 32-doc block back into full `Doc[]` objects (100% lossless).
 */
export function decodeDocBlockSync(
  compressed: Uint8Array,
  schemaKeys: readonly string[],
): { docs: Doc[]; rawBytes: number } {
  const blk = decodeLazyDocBlockSync(compressed, schemaKeys);
  return { docs: blk.allDocs(), rawBytes: blk.raw.byteLength };
}

/** Decodes a compressed 32-doc block back into full `Doc[]` objects (100% lossless). */
export async function decodeDocBlock(
  compressed: Uint8Array,
  schemaKeys: readonly string[],
  decompress?: (b: Uint8Array) => Promise<Uint8Array>,
): Promise<Doc[]> {
  const raw = decompress ? await decompress(compressed) : inflateRawSync(compressed, compressed.byteLength * 4);
  return new LazyDocBlock(raw, schemaKeys).allDocs();
}

/** Encodes a `docx` block-offset table (`Float64Array(nBlocks + 1)`). */
export function encodeDocxOffsets(offsets: readonly number[]): Uint8Array {
  const out = new Uint8Array(offsets.length * 8);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < offsets.length; i++) dv.setFloat64(i * 8, offsets[i]!, true);
  return out;
}

/** Reads `[startOffset, endOffset]` of stored block `blockIdx` from a `docx` buffer. */
export function readDocxRange(docx: Uint8Array, blockIdx: number): [number, number] {
  const dv = new DataView(docx.buffer, docx.byteOffset + blockIdx * 8, 16);
  return [dv.getFloat64(0, true), dv.getFloat64(8, true)];
}

/** Encodes a complete standalone `.docs` file (`EDOC2` header + compressed blocks + `docx` offset table). */
export async function encodeStandaloneDocs(
  docs: readonly Doc[],
  schemaKeys: readonly string[],
  compress: Compressor = deflateRaw,
): Promise<{ bytes: Uint8Array; docxOffset: number; docxLength: number; blockCount: number }> {
  const blockCount = Math.ceil(docs.length / STORED_BLOCK_V2);
  const blocks: Uint8Array[] = new Array(blockCount);
  const offsets: number[] = new Array(blockCount + 1);
  let pos = EDOC_HEADER_SIZE;
  for (let b = 0; b < blockCount; b++) {
    offsets[b] = pos;
    const chunk = docs.slice(b * STORED_BLOCK_V2, Math.min(docs.length, (b + 1) * STORED_BLOCK_V2));
    const enc = await encodeDocBlock(chunk, schemaKeys, compress);
    blocks[b] = enc;
    pos += enc.length;
  }
  offsets[blockCount] = pos;
  const docxOffset = pos;
  const docxBytes = encodeDocxOffsets(offsets);
  const totalSize = docxOffset + docxBytes.length;

  const out = new Uint8Array(totalSize);
  out.set(EDOC_MAGIC, 0);
  const dv = new DataView(out.buffer, 0, EDOC_HEADER_SIZE);
  dv.setUint16(8, FORMAT_V2, true);
  dv.setUint16(10, 0, true);
  dv.setUint32(12, docs.length >>> 0, true);
  dv.setFloat64(16, docxOffset, true);
  dv.setUint32(24, blockCount >>> 0, true);
  dv.setUint32(28, docxBytes.length >>> 0, true);

  for (let b = 0; b < blockCount; b++) out.set(blocks[b]!, offsets[b]!);
  out.set(docxBytes, docxOffset);
  return { bytes: out, docxOffset, docxLength: docxBytes.length, blockCount };
}

/** Parsed 32-byte header of a standalone `.docs` file. */
export interface EdocHeader {
  version: number;
  docs: number;
  docxOffset: number;
  blockCount: number;
  docxLength: number;
}

/** Decodes and validates the 32-byte `EDOC2` header of a standalone `.docs` file. */
export function decodeEdocHeader(buf: Uint8Array, offset = 0): EdocHeader {
  if (buf.length - offset < EDOC_HEADER_SIZE) throw new Error('edoc header truncated');
  for (let i = 0; i < 8; i++) {
    if (buf[offset + i] !== EDOC_MAGIC[i]) throw new Error('invalid EDOC2 magic');
  }
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, EDOC_HEADER_SIZE);
  const version = dv.getUint16(8, true);
  if (version !== FORMAT_V2) throw new Error(`unsupported EDOC version ${version}`);
  return {
    version,
    docs: dv.getUint32(12, true),
    docxOffset: dv.getFloat64(16, true),
    blockCount: dv.getUint32(24, true),
    docxLength: dv.getUint32(28, true),
  };
}

// ---- 7. Sorted ID Hash Table (`ids` + `ids_idx`) -----------------------------------------------------------------

export const ID_ENTRY_BYTES = 20;
export const ID_PAGE_ENTRIES = Math.floor((64 << 10) / ID_ENTRY_BYTES); // 3,276 entries per 64 KiB page
export const ID_PAGE_BYTES = ID_PAGE_ENTRIES * ID_ENTRY_BYTES;

/** Computes the dual 53-bit hashes `(h1, h2)` of a document ID. */
export const idHashes = (id: string): [number, number] => [hash53(id), hash53(id, 0x5bd1e995)];

/**
 * Encodes document IDs (in local `docId` order `0 .. n-1`) into sorted `(h1: f64, h2: f64, docId: u32)` entries +
 * `ids_idx` (`f64` first `h1` per 64 KiB page).
 */
export function encodeIdTable(ids: readonly string[]): { idsBytes: Uint8Array; idxBytes: Uint8Array } {
  const n = ids.length;
  const entries: Array<{ h1: number; h2: number; docId: number }> = new Array(n);
  for (let i = 0; i < n; i++) {
    const [h1, h2] = idHashes(ids[i]!);
    entries[i] = { h1, h2, docId: i };
  }
  entries.sort((a, b) => a.h1 - b.h1 || a.h2 - b.h2 || a.docId - b.docId);

  const idsBytes = new Uint8Array(n * ID_ENTRY_BYTES);
  const dv = new DataView(idsBytes.buffer);
  const nPages = Math.ceil(n / ID_PAGE_ENTRIES);
  const idxBytes = new Uint8Array(nPages * 8);
  const idv = new DataView(idxBytes.buffer);

  for (let i = 0; i < n; i++) {
    const e = entries[i]!;
    const p = i * ID_ENTRY_BYTES;
    dv.setFloat64(p, e.h1, true);
    dv.setFloat64(p + 8, e.h2, true);
    dv.setUint32(p + 16, e.docId >>> 0, true);
    if (i % ID_PAGE_ENTRIES === 0) idv.setFloat64((i / ID_PAGE_ENTRIES) * 8, e.h1, true);
  }
  return { idsBytes, idxBytes };
}

/** Zero-allocation binary search over `ids_idx` (returns page index(es) that could contain `h1`). */
export class IdIndexView {
  readonly pageCount: number;
  private readonly dv: DataView;

  constructor(readonly buf: Uint8Array) {
    this.pageCount = buf.byteLength >>> 3;
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  /** Returns the page index(es) to read for `h1` (2 pages only when equal `h1` straddles a page boundary). */
  pagesFor(h1: number): number[] {
    if (this.pageCount === 0) return [];
    let lo = 0;
    let hi = this.pageCount - 1;
    let p = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.dv.getFloat64(mid << 3, true) <= h1) {
        p = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return p > 0 && this.dv.getFloat64(p << 3, true) === h1 ? [p - 1, p] : [p];
  }
}

/**
 * Binary-searches one decoded `ids` page buffer for `(h1, h2)` using ONE `DataView`.
 * Returns the matching local `docId` (smallest docId if duplicates exist, i.e. newest in primary order), or `-1`.
 */
export function searchIdPage(pageBuf: Uint8Array, h1: number, h2: number): number {
  const m = Math.floor(pageBuf.byteLength / ID_ENTRY_BYTES);
  if (m === 0) return -1;
  const dv = new DataView(pageBuf.buffer, pageBuf.byteOffset, pageBuf.byteLength);
  let lo = 0;
  let hi = m - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const p = mid * ID_ENTRY_BYTES;
    const x1 = dv.getFloat64(p, true);
    const x2 = dv.getFloat64(p + 8, true);
    if (x1 < h1 || (x1 === h1 && x2 < h2)) lo = mid + 1;
    else hi = mid - 1;
  }
  if (lo < m) {
    const p = lo * ID_ENTRY_BYTES;
    if (dv.getFloat64(p, true) === h1 && dv.getFloat64(p + 8, true) === h2) {
      return dv.getUint32(p + 16, true);
    }
  }
  return -1;
}
