/**
 * Read access to one segment through a {@link PageReader}: dictionary lookups, posting cursors with block-max skip
 * data, rows, zones, stored documents, the id table, tombstones, facet and string value tables, typo candidates.
 * Nothing here reads a whole large object: every access is a ranged read of the pages it needs.
 *
 * @module
 */
import { hash53, type Doc } from '@edge-search/core';
import { fromUtf8, readF64, readU32, ByteReader } from './bytes.js';
import { inflateRaw } from './deflate.js';
import { DictReader, type DictEntry } from './dict.js';
import { BLOCK, isTextTerm, segKey, STORED_BLOCK, SUPER, ZONE, type SegmentMeta } from './format.js';
import type { PageReader } from './pages.js';
import { BITMAP, decodeBlock, entrySize, readEntry, TFN_STEP, type DecodedBlock, type SkipEntry } from './postings.js';
import { MULTI } from './builder.js';

const PAGE_IDS = Math.floor((64 << 10) / 20);
const DEL_PER_PAGE = (64 << 10) / 4;

export class SegmentReader {
  readonly n: number;
  readonly dict: DictReader;
  private typoIndex: Promise<Record<string, [number, number]>> | null = null;
  /** Lowest offset read ahead per column in this query (columns are walked towards offset 0). */
  private readonly colLow = new Map<string, number>();

  constructor(
    readonly meta: SegmentMeta,
    readonly prefix: string,
    readonly pages: PageReader,
  ) {
    this.n = meta.docs;
    this.dict = new DictReader(pages, this.key('dict'), meta.dict.root, meta.sizes.dict ?? 0);
  }

  key(obj: string): string {
    return segKey(this.prefix, this.meta.id, obj);
  }

  /** Insertion index of a local doc and back. */
  iOf(local: number): number {
    return this.n - 1 - local;
  }

  // ---- postings -----------------------------------------------------------------------------------------------

  /**
   * A cursor over a term's postings. `mul` = idf × term weight (0 for keyword terms); field weights are applied per
   * field. `sameWeights`: the query's field weights equal the build-time weights (tighter block bounds).
   */
  cursor(e: DictEntry, mul: number, weights: readonly number[], text: boolean): TermCursor {
    // Only keyword terms can be bitmaps; a text term's maxImpact may legitimately be 0xffff.
    if (!isTextTerm(e.term) && e.maxImpact === BITMAP) return new BitmapCursor(this, e, 0, weights, false);
    return new TermCursor(this, e, text ? mul : 0, weights, text);
  }

  // ---- rows ---------------------------------------------------------------------------------------------------

  /**
   * Doc values of insertion indexes `is` (ascending) for `fields` (default: all columns). Each column is a narrow
   * object, so sparse candidates touch few pages; when they touch a large share of a column's pages in a stretch, the
   * stretch is read in coalesced ranges.
   */
  async rows(is: readonly number[], fields?: readonly string[]): Promise<RowView> {
    const want = fields ? this.meta.rows.fields.filter((f) => fields.includes(f.name)) : this.meta.rows.fields;
    const out = new Map<string, Map<number, number | { ord: number } | { multi: number } | null>>();
    const P = this.pages.pageSize;
    await Promise.all(
      want.map(async (f) => {
        const key = this.key(f.obj);
        const w = f.width;
        const vals = new Map<number, number | { ord: number } | { multi: number } | null>();
        out.set(f.name, vals);
        if (!is.length) return;
        // Dense enough → prefetch the whole stretch (coalesced GETs); else read row by row through the page cache.
        const a = is[0]! * w;
        const b = (is[is.length - 1]! + 1) * w;
        const pagesSpanned = Math.floor((b - 1) / P) - Math.floor(a / P) + 1;
        const touched = new Set(is.map((i) => Math.floor((i * w) / P))).size;
        // Walks go newest first = decreasing offsets: read ahead backwards (only missing pages are fetched).
        const ra = this.pages.readahead;
        const low = this.colLow.get(f.obj) ?? Infinity;
        if (ra > P && touched * 2 >= pagesSpanned && (a < low || b > low + ra * 2)) {
          // fetch [a − ra, b] once; later walks inside it hit held pages
          const from = Math.max(0, a - ra);
          this.colLow.set(f.obj, from);
          await this.pages.prefetch(key, from, b);
        } else if (touched * 2 >= pagesSpanned) await this.pages.prefetch(key, a, b);
        else
          await Promise.all(
            [...new Set(is.map((i) => Math.floor((i * w) / P)))].map((p) =>
              this.pages.prefetch(key, p * P, Math.min(this.meta.sizes[f.obj] ?? 0, (p + 1) * P)),
            ),
          );
        await Promise.all(
          is.map(async (i) => {
            const bytes = await this.pages.read(key, i * w, i * w + w);
            vals.set(i, decodeSlot(f.kind, w, bytes));
          }),
        );
      }),
    );
    return new RowView(out);
  }

  /** Zone entries (min, max per zone field) of zones [z0, z1]. */
  async zones(z0: number, z1: number): Promise<Float64Array> {
    const width = this.meta.zones.length * 16;
    const b = await this.pages.read(this.key('zones'), z0 * width, (z1 + 1) * width);
    const out = new Float64Array((z1 - z0 + 1) * this.meta.zones.length * 2);
    for (let k = 0; k < out.length; k++) out[k] = readF64(b, k * 8);
    return out;
  }

  get zoneCount(): number {
    return Math.ceil(this.n / ZONE);
  }

  // ---- stamps -------------------------------------------------------------------------------------------------

  /** Stamp of insertion index i (row read unless the segment is dense). */
  async stamp(i: number): Promise<number> {
    if (this.meta.dense) return this.meta.stampMin + i;
    const r = await this.rows([i], ['_stamp']);
    return this.meta.stampMin + r.stamp(i);
  }

  /** Largest insertion index whose stamp ≤ st (−1 when none). */
  async indexAtOrBefore(st: number): Promise<number> {
    if (st < this.meta.stampMin) return -1;
    if (st >= this.meta.stampMax) return this.n - 1;
    if (this.meta.dense) return Math.min(this.n - 1, st - this.meta.stampMin);
    // Zones carry stamp min/max (zone field 0): find the zone, then binary-search its rows.
    let lo = 0;
    let hi = this.zoneCount - 1;
    const zw = this.meta.zones.length * 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const z = await this.zones(mid, mid);
      if (z[0]! <= st) lo = mid;
      else hi = mid - 1;
      void zw;
    }
    let a = lo * ZONE;
    let b = Math.min(this.n - 1, a + ZONE - 1);
    while (a < b) {
      const mid = (a + b + 1) >> 1;
      if ((await this.stamp(mid)) <= st) a = mid;
      else b = mid - 1;
    }
    return (await this.stamp(a)) <= st ? a : a - 1;
  }

  // ---- stored documents ---------------------------------------------------------------------------------------

  /** Stored documents of insertion indexes `is`. */
  async docs(is: readonly number[]): Promise<Map<number, Doc>> {
    const blocks = [...new Set(is.map((i) => Math.floor(i / STORED_BLOCK)))].sort((a, b) => a - b);
    const out = new Map<number, Doc>();
    await Promise.all(
      blocks.map(async (blk) => {
        const ox = await this.pages.read(this.key('docx'), blk * 8, blk * 8 + 16);
        const a = readF64(ox, 0);
        const b = readF64(ox, 8);
        const raw = await this.pages.readExact(this.key('docs'), a, b);
        const arr = JSON.parse(fromUtf8(await inflateRaw(raw))) as Doc[];
        for (const i of is) if (Math.floor(i / STORED_BLOCK) === blk) out.set(i, arr[i - blk * STORED_BLOCK]!);
      }),
    );
    return out;
  }

  // ---- ids ----------------------------------------------------------------------------------------------------

  /** Insertion indexes of documents with these ids (by two 53-bit hashes), including deleted ones. */
  async find(ids: readonly string[]): Promise<Map<string, number>> {
    const want = ids.map((id) => ({ id, h1: hash53(id), h2: hash53(id, 0x5bd1e995) }));
    const out = new Map<string, number>();
    if (!this.n || !want.length) return out;
    const idxSize = this.meta.sizes.idsx ?? 0;
    const idx = await this.pages.read(this.key('idsx'), 0, idxSize);
    const firsts: number[] = [];
    for (let k = 0; k < idxSize; k += 8) firsts.push(readF64(idx, k));
    const byPage = new Map<number, typeof want>();
    for (const w of want) {
      let lo = 0;
      let hi = firsts.length - 1;
      let p = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (firsts[mid]! <= w.h1) {
          p = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      // Equal hashes may straddle a page boundary: also check the previous page.
      for (const q of p > 0 && firsts[p] === w.h1 ? [p - 1, p] : [p]) {
        let l = byPage.get(q);
        if (!l) byPage.set(q, (l = []));
        l.push(w);
      }
    }
    const total = this.meta.sizes.ids ?? 0;
    await Promise.all(
      [...byPage].map(async ([p, ws]) => {
        const a = p * PAGE_IDS * 20;
        const b = Math.min(total, a + PAGE_IDS * 20);
        const buf = await this.pages.read(this.key('ids'), a, b);
        const m = buf.length / 20;
        for (const w of ws) {
          let lo = 0;
          let hi = m - 1;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const x1 = readF64(buf, mid * 20);
            const x2 = readF64(buf, mid * 20 + 8);
            if (x1 < w.h1 || (x1 === w.h1 && x2 < w.h2)) lo = mid + 1;
            else hi = mid - 1;
          }
          // lo = first entry ≥ (h1, h2); the newest duplicate (largest i) is the live one.
          for (let k = lo; k < m; k++) {
            if (readF64(buf, k * 20) !== w.h1 || readF64(buf, k * 20 + 8) !== w.h2) break;
            const i = readU32(buf, k * 20 + 16);
            if (!out.has(w.id) || out.get(w.id)! < i) out.set(w.id, i);
          }
        }
      }),
    );
    return out;
  }

  // ---- tombstones ---------------------------------------------------------------------------------------------

  /** Tombstone cursor (null when the segment has none). */
  deletes(): DeleteCursor | null {
    const d = this.meta.deletes;
    return d && d.count ? new DeleteCursor(this, d) : null;
  }

  /** All tombstones (writes and merges only — bounded by the merge policy's delete ratio). */
  async allDeletes(): Promise<number[]> {
    const d = this.meta.deletes;
    if (!d || !d.count) return [];
    const out: number[] = [];
    const key = this.key(d.key);
    const size = d.count * 4;
    const step = Math.floor(this.pages.budget / 4 / 4) * 4;
    for (let a = 0; a < size; a += step) {
      const b = await this.pages.read(key, a, Math.min(size, a + step));
      for (let k = 0; k < b.length; k += 4) out.push(readU32(b, k));
    }
    return out;
  }

  // ---- value tables -------------------------------------------------------------------------------------------

  /** Strings of ordinals (0-based) from a value table (`fv.<k>` facets, `sv.<k>` sortable strings). */
  async values(table: string, ords: readonly number[]): Promise<Map<number, string>> {
    const key = this.key(table);
    const head = await this.pages.read(key, 0, 8);
    const n = readU32(head, 0);
    const out = new Map<number, string>();
    const sorted = [...new Set(ords)].filter((o) => o >= 0 && o < n).sort((a, b) => a - b);
    const blob = 8 + (n + 1) * 4 + n * 4 + (table.startsWith('fv.') ? readU32(head, 4) * 4 : 0);
    await Promise.all(
      sorted.map(async (o) => {
        const off = await this.pages.read(key, 8 + o * 4, 8 + o * 4 + 8);
        const a = readU32(off, 0);
        const b = readU32(off, 4);
        out.set(o, fromUtf8(await this.pages.read(key, blob + a, blob + b)));
      }),
    );
    return out;
  }

  /** Sort rank of string ordinals (sv tables). */
  async ranks(table: string, ords: readonly number[]): Promise<Map<number, number>> {
    const key = this.key(table);
    const head = await this.pages.read(key, 0, 8);
    const n = readU32(head, 0);
    const base = 8 + (n + 1) * 4;
    const out = new Map<number, number>();
    await Promise.all(
      [...new Set(ords)].map(async (o) =>
        out.set(o, readU32(await this.pages.read(key, base + o * 4, base + o * 4 + 4), 0)),
      ),
    );
    return out;
  }

  /** The most frequent values of facet k with their whole-segment counts (complete when values ≤ 1000). */
  async facetTop(k: number): Promise<Array<[string, number]>> {
    const key = this.key(`fv.${k}`);
    const head = await this.pages.read(key, 0, 8);
    const n = readU32(head, 0);
    const nTop = readU32(head, 4);
    const countsAt = 8 + (n + 1) * 4;
    const topAt = countsAt + n * 4;
    const top = await this.pages.read(key, topAt, topAt + nTop * 4);
    const ords: number[] = [];
    for (let j = 0; j < nTop; j++) ords.push(readU32(top, j * 4));
    const names = await this.values(`fv.${k}`, ords);
    const out: Array<[string, number]> = [];
    for (const o of ords) {
      const c = readU32(await this.pages.read(key, countsAt + o * 4, countsAt + o * 4 + 4), 0);
      out.push([names.get(o)!, c]);
    }
    return out;
  }

  /** Ordinals of multi-valued facet entries (offsets into fm.<k>). */
  async multiOrds(k: number, offsets: readonly number[]): Promise<Map<number, number[]>> {
    const key = this.key(`fm.${k}`);
    const size = this.meta.sizes[`fm.${k}`] ?? 0;
    const out = new Map<number, number[]>();
    await Promise.all(
      [...new Set(offsets)].map(async (off) => {
        const b = await this.pages.read(key, off, Math.min(size, off + 64));
        const r = new ByteReader(b);
        const c = r.varint();
        const ords: number[] = [];
        for (let j = 0; j < c && r.pos < b.length; j++) ords.push(r.varint() - 1);
        out.set(off, ords);
      }),
    );
    return out;
  }

  // ---- typo candidates ----------------------------------------------------------------------------------------

  /** Typo candidates by (first letter, length), or with `second` by (second letter, length). */
  async typoGroup(letter: string, len: number, second = false): Promise<Array<[string, number]>> {
    const key = this.key('typo');
    this.typoIndex ??= (async () => {
      const h = await this.pages.read(key, 0, 4);
      const il = readU32(h, 0);
      return JSON.parse(fromUtf8(await this.pages.read(key, 4, 4 + il))) as Record<string, [number, number]>;
    })();
    const index = await this.typoIndex;
    const g = index[`${second ? '~' : ''}${letter}${len}`];
    if (!g) return [];
    const il = readU32(await this.pages.read(key, 0, 4), 0);
    const at = 4 + il + g[0];
    return JSON.parse(fromUtf8(await this.pages.read(key, at, at + g[1]))) as Array<[string, number]>;
  }
}

function decodeSlot(kind: string, w: number, b: Uint8Array): number | { ord: number } | { multi: number } | null {
  if (kind === 'stamp') return readU32(b, 0);
  if (kind === 'num') {
    const hi = readU32(b, 4);
    if (hi === 0x7ff90000) return { ord: readU32(b, 0) };
    if (hi === 0x7ff80000 && readU32(b, 0) === 0) return null;
    const v = readF64(b, 0);
    return Number.isNaN(v) ? null : v;
  }
  const v = w === 1 ? b[0]! : w === 2 ? b[0]! | (b[1]! << 8) : readU32(b, 0);
  if (v === 0) return null;
  if (w === 4 && v >= MULTI) return { multi: v - MULTI };
  return v - 1;
}

/** Decoded doc values of loaded documents. */
export class RowView {
  constructor(private readonly cols: Map<string, Map<number, number | { ord: number } | { multi: number } | null>>) {}

  has(i: number): boolean {
    for (const c of this.cols.values()) return c.has(i);
    return false;
  }

  stamp(i: number): number {
    return this.cols.get('_stamp')!.get(i) as number;
  }

  /** A sort / geo value: number, `{ord}` for a string ordinal (1-based), or null. */
  num(i: number, field: string): number | { ord: number } | null {
    return (this.cols.get(field)?.get(i) ?? null) as number | { ord: number } | null;
  }

  /** A facet slot: value ordinal (0-based), `{multi: offset}`, or null. */
  facet(i: number, field: string): number | { multi: number } | null {
    return (this.cols.get(field)?.get(i) ?? null) as number | { multi: number } | null;
  }
}

/**
 * Cursor over one term's postings in one segment. Skip data (L0) is read once; L1 groups and blocks are read on
 * demand through the page reader and decoded into small typed arrays (a few blocks kept).
 */
export class TermCursor {
  readonly df: number;
  private readonly nBlocks: number;
  private readonly nf: number;
  private readonly es: number;
  private l0: SkipEntry[] | null = null;
  private readonly groups = new Map<number, SkipEntry[]>();
  private readonly blocks = new Map<number, DecodedBlock>();
  private readonly fieldMul: Float64Array | null;
  /** Upper bound of this term's score in any document of the segment. */
  readonly max: number;
  private readonly combinedMul: number;
  private readonly sameWeights: boolean;
  private single: DecodedBlock | null = null;
  private seq = 0;
  private lastEnd = -1;
  private aheadTo = 0;

  constructor(
    readonly seg: SegmentReader,
    readonly e: DictEntry,
    readonly mul: number,
    weights: readonly number[],
    readonly text: boolean,
  ) {
    this.df = e.df;
    this.nBlocks = Math.ceil(e.df / BLOCK);
    // The on-disk layout (per-field tfn lanes, skip entry size) follows the term kind, not whether the caller scores
    // it: exclusion / phrase-exclusion cursors over text terms (text = false) must still read the text layout.
    this.nf = isTextTerm(e.term) ? seg.meta.weights.length : 0;
    this.es = entrySize(this.nf);
    const bw = seg.meta.weights;
    this.sameWeights = bw.length === weights.length && bw.every((w, k) => w === weights[k]);
    this.fieldMul = text ? Float64Array.from(weights, (w) => mul * w * TFN_STEP) : null;
    const wsum = bw.reduce((a, b) => a + b, 0);
    this.combinedMul = mul * TFN_STEP * 255 * wsum;
    const anyField = text ? Math.max(...weights) * weights.length * mul * TFN_STEP * 255 : 0;
    this.max = text ? (this.sameWeights ? this.combinedMul * ((e.maxImpact + 1) / 65535) : anyField) * (1 + 1e-9) : 0;
  }

  private get key(): string {
    return this.seg.key('post');
  }

  /** Upper bound of the score from a skip entry. */
  bound(x: SkipEntry): number {
    if (!this.text) return 0;
    let fb = 0;
    for (let f = 0; f < this.nf; f++) fb += this.fieldMul![f]! * x.fmax[f]!;
    if (this.sameWeights) fb = Math.min(fb, this.combinedMul * ((x.maxImpact + 1) / 65535));
    return fb * (1 + 1e-9);
  }

  private initP: Promise<void> | null = null;

  /** Reads the skip data (and prefetches the first data pages) — one round trip, shared by concurrent callers. */
  init(): Promise<void> {
    return (this.initP ??= this.load());
  }

  private async load(): Promise<void> {
    if (this.nBlocks === 1) {
      const b = await this.seg.pages.read(this.key, this.e.off, this.e.off + this.e.len);
      this.single = decodeBlock(b, this.df, -1, this.fieldMul);
      this.seg.pages.track(this.single.docs.length * 12);
      return;
    }
    const nSuper = Math.ceil(this.nBlocks / SUPER);
    const pages = this.seg.pages;
    if (this.e.len <= pages.budget / 16) await pages.prefetch(this.key, this.e.off, this.e.off + this.e.len);
    else {
      // L0 + the first L1 group, and the first data pages, in parallel.
      const dataBase = this.e.off + nSuper * this.es + this.nBlocks * this.es;
      await Promise.all([
        pages.prefetch(this.key, this.e.off, this.e.off + (nSuper + Math.min(SUPER, this.nBlocks)) * this.es),
        pages.prefetch(this.key, dataBase, Math.min(this.e.off + this.e.len, dataBase + pages.pageSize)),
      ]);
    }
    const b = await pages.read(this.key, this.e.off, this.e.off + nSuper * this.es);
    this.l0 = [];
    for (let s = 0; s < nSuper; s++) this.l0.push(readEntry(b, s * this.es, this.nf));
    this.seg.pages.track(nSuper * (32 + this.nf));
  }

  private async group(s: number): Promise<SkipEntry[]> {
    let g = this.groups.get(s);
    if (g) return g;
    const nSuper = this.l0!.length;
    const from = s * SUPER;
    const to = Math.min(this.nBlocks, from + SUPER);
    const base = this.e.off + nSuper * this.es;
    const b = await this.seg.pages.read(this.key, base + from * this.es, base + to * this.es);
    g = [];
    for (let k = 0; k < to - from; k++) g.push(readEntry(b, k * this.es, this.nf));
    if (this.groups.size >= 8) this.groups.delete(this.groups.keys().next().value!);
    this.groups.set(s, g);
    return g;
  }

  /** The superblock containing the first doc ≥ `doc`, or −1. Sync after init. */
  private superFor(doc: number): number {
    const l0 = this.l0!;
    let lo = 0;
    let hi = l0.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (l0[mid]!.last >= doc) {
        ans = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    return ans;
  }

  /**
   * Where the first doc ≥ `doc` may be: the block covering it, as [firstPossibleDoc, lastDoc, bound], or null when
   * the list is exhausted.
   */
  async blockAt(doc: number): Promise<{ b: number; first: number; last: number; ub: number } | null> {
    await this.init();
    if (this.single) {
      if (this.single.last < doc) return null;
      return { b: 0, first: this.single.docs[0]!, last: this.single.last, ub: this.max };
    }
    const s = this.superFor(doc);
    if (s < 0) return null;
    const g = await this.group(s);
    let lo = 0;
    let hi = g.length - 1;
    let k = g.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (g[mid]!.last >= doc) {
        k = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    const b = s * SUPER + k;
    const prevLast = k > 0 ? g[k - 1]!.last : s > 0 ? this.l0![s - 1]!.last : -1;
    return { b, first: prevLast + 1, last: g[k]!.last, ub: this.bound(g[k]!) };
  }

  /** Superblock-level view: [first, last, bound] of the superblock containing the first doc ≥ doc. */
  async superAt(doc: number): Promise<{ first: number; last: number; ub: number } | null> {
    await this.init();
    return this.superAtSync(doc);
  }

  /** {@link superAt} after `init()` resolved. */
  superAtSync(doc: number): { first: number; last: number; ub: number } | null {
    if (this.single) return this.single.last < doc ? null : { first: 0, last: this.single.last, ub: this.max };
    const s = this.superFor(doc);
    if (s < 0) return null;
    return { first: s > 0 ? this.l0![s - 1]!.last + 1 : 0, last: this.l0![s]!.last, ub: this.bound(this.l0![s]!) };
  }

  /** Upper bound for docs in [lo, hi] from superblock maxima (no block reads). */
  async boundIn(lo: number, hi: number): Promise<number> {
    await this.init();
    return this.boundInSync(lo, hi);
  }

  /** {@link boundIn} after `init()` resolved. */
  boundInSync(lo: number, hi: number): number {
    if (this.single) return this.single.last < lo ? 0 : this.max;
    let s = this.superFor(lo);
    if (s < 0) return 0;
    let ub = 0;
    const l0 = this.l0!;
    for (; s < l0.length; s++) {
      ub = Math.max(ub, this.bound(l0[s]!));
      if (l0[s]!.last >= hi) break;
    }
    return ub;
  }

  /** Decoded block b. */
  async block(b: number): Promise<DecodedBlock> {
    await this.init();
    if (this.single) return this.single;
    const hit = this.blocks.get(b);
    if (hit) return hit;
    const s = Math.floor(b / SUPER);
    const g = await this.group(s);
    const k = b - s * SUPER;
    const nSuper = this.l0!.length;
    const dataBase = this.e.off + nSuper * this.es + this.nBlocks * this.es;
    const end = g[k]!.pos;
    const start = k > 0 ? g[k - 1]!.pos : this.l0![s]!.pos;
    const prevLast = k > 0 ? g[k - 1]!.last : s > 0 ? this.l0![s - 1]!.last : -1;
    const count = b === this.nBlocks - 1 ? this.df - b * BLOCK : BLOCK;
    // Sequential walks of text terms read ahead (the reader's per-query readahead), so a long list costs a few large
    // GETs instead of one GET per page. Keyword / trie lists are mostly probed sparsely and do not read ahead.
    const pages = this.seg.pages;
    this.seq = start >= this.lastEnd && this.lastEnd >= 0 ? this.seq + 1 : 0;
    this.lastEnd = end;
    if (this.text && this.seq >= 2 && pages.readahead > pages.pageSize) {
      const dataEnd = this.e.off + this.e.len;
      const from = dataBase + start;
      if (from >= this.aheadTo - pages.pageSize) {
        this.aheadTo = Math.min(dataEnd, from + pages.readahead);
        await pages.prefetch(this.key, from, this.aheadTo);
      }
    }
    const bytes = await pages.read(this.key, dataBase + start, dataBase + end);
    const d = decodeBlock(bytes, count, prevLast, this.fieldMul);
    if (this.blocks.size >= 4) {
      const old = this.blocks.keys().next().value!;
      this.blocks.delete(old);
      this.seg.pages.track(-count * 12);
    }
    this.blocks.set(b, d);
    this.seg.pages.track(count * 12);
    return d;
  }

  /** Docs (and scores) of this term within [lo, hi]. */
  async docsIn(lo: number, hi: number): Promise<{ docs: number[]; scores: number[] }> {
    const docs: number[] = [];
    const scores: number[] = [];
    let at = await this.blockAt(lo);
    while (at && at.first <= hi) {
      const d = await this.block(at.b);
      for (let k = 0; k < d.docs.length; k++) {
        const x = d.docs[k]!;
        if (x < lo) continue;
        if (x > hi) break;
        docs.push(x);
        scores.push(d.scores ? d.scores[k]! : 0);
      }
      if (at.last >= hi) break;
      at = await this.blockAt(at.last + 1);
    }
    return { docs, scores };
  }

  /**
   * For ascending candidate docs: adds this term's score to `score` and sets `hit[k]` for candidates containing the
   * term. Only the blocks holding candidates are read.
   */
  async probe(cands: Int32Array | number[], hit: Uint8Array, score: Float64Array | null): Promise<void> {
    let k = 0;
    const n = cands.length;
    while (k < n) {
      const at = await this.blockAt(cands[k]!);
      if (!at) return;
      // skip candidates before the block's first possible doc
      while (k < n && cands[k]! < at.first) k++;
      if (k >= n || cands[k]! > at.last) continue;
      const d = await this.block(at.b);
      let p = 0;
      while (k < n && cands[k]! <= at.last) {
        const c = cands[k]!;
        while (p < d.docs.length && d.docs[p]! < c) p++;
        if (p < d.docs.length && d.docs[p] === c) {
          hit[k] = 1;
          if (score && d.scores) score[k]! += d.scores[p]!;
        }
        k++;
      }
    }
  }
}

/** Cursor over a segment's tombstones (sorted u32 local docs, read by 64 KiB pages). */
export class DeleteCursor {
  constructor(
    private readonly seg: SegmentReader,
    private readonly d: NonNullable<SegmentMeta['deletes']>,
  ) {}

  /** Sets `gone[k]` for deleted candidates (ascending). */
  async mark(cands: Int32Array | number[], gone: Uint8Array): Promise<void> {
    const pages = this.d.pages;
    const key = this.seg.key(this.d.key);
    let k = 0;
    while (k < cands.length) {
      const c = cands[k]!;
      // page whose first value ≤ c
      let lo = 0;
      let hi = pages.length - 1;
      let p = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (pages[mid]! <= c) {
          p = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      if (p < 0) {
        k++;
        continue;
      }
      const from = p * DEL_PER_PAGE;
      const to = Math.min(this.d.count, from + DEL_PER_PAGE);
      const b = await this.seg.pages.read(key, from * 4, to * 4);
      const nextFirst = p + 1 < pages.length ? pages[p + 1]! : Infinity;
      let q = 0;
      const m = b.length / 4;
      while (k < cands.length && cands[k]! < nextFirst) {
        const x = cands[k]!;
        while (q < m && readU32(b, q * 4) < x) q++;
        if (q < m && readU32(b, q * 4) === x) gone[k] = 1;
        k++;
      }
    }
  }
}

/** A dense keyword term stored as a bitmap (see `BITMAP`): virtual blocks of 4,096 docs, probes read single bytes. */
export class BitmapCursor extends TermCursor {
  private static readonly SPAN = 4096;
  override max = 0;

  override init(): Promise<void> {
    // Small bitmaps are fetched whole in one ranged read; large ones page by page.
    const pages = this.seg.pages;
    return this.e.len <= pages.budget / 16
      ? pages.prefetch(this.seg.key('post'), this.e.off, this.e.off + this.e.len)
      : Promise.resolve();
  }

  private range(b: number) {
    const S = BitmapCursor.SPAN;
    return { b, first: b * S, last: Math.min(this.seg.n - 1, (b + 1) * S - 1), ub: 0 };
  }

  override async blockAt(doc: number) {
    if (doc >= this.seg.n) return null;
    return this.range(Math.floor(Math.max(0, doc) / BitmapCursor.SPAN));
  }

  override async superAt(doc: number) {
    if (doc >= this.seg.n) return null;
    const S = BitmapCursor.SPAN * 64;
    const s = Math.floor(Math.max(0, doc) / S);
    return { first: s * S, last: Math.min(this.seg.n - 1, (s + 1) * S - 1), ub: 0 };
  }

  override async boundIn(): Promise<number> {
    return 0;
  }

  override boundInSync(): number {
    return 0;
  }

  override superAtSync(doc: number) {
    if (doc >= this.seg.n) return null;
    const S = BitmapCursor.SPAN * 64;
    const s = Math.floor(Math.max(0, doc) / S);
    return { first: s * S, last: Math.min(this.seg.n - 1, (s + 1) * S - 1), ub: 0 };
  }

  override async docsIn(lo: number, hi: number): Promise<{ docs: number[]; scores: number[] }> {
    hi = Math.min(hi, this.seg.n - 1);
    const docs: number[] = [];
    if (hi < lo) return { docs, scores: [] };
    const bytes = await this.seg.pages.read(this.seg.key('post'), this.e.off + (lo >> 3), this.e.off + (hi >> 3) + 1);
    for (let d = lo; d <= hi; d++) if (bytes[(d >> 3) - (lo >> 3)]! & (1 << (d & 7))) docs.push(d);
    return { docs, scores: docs.map(() => 0) };
  }

  override async probe(cands: Int32Array | number[], hit: Uint8Array): Promise<void> {
    if (!cands.length) return;
    const key = this.seg.key('post');
    const P = this.seg.pages.pageSize;
    // one read per page touched
    let k = 0;
    while (k < cands.length) {
      const byte0 = cands[k]! >> 3;
      const pageEnd = (Math.floor((this.e.off + byte0) / P) + 1) * P - this.e.off;
      let j = k;
      while (j + 1 < cands.length && cands[j + 1]! >> 3 < pageEnd) j++;
      const lastByte = Math.min(cands[j]! >> 3, this.e.len - 1);
      const bytes = await this.seg.pages.read(key, this.e.off + byte0, this.e.off + lastByte + 1);
      for (let x = k; x <= j; x++) {
        const d = cands[x]!;
        if (d >> 3 <= lastByte && bytes[(d >> 3) - byte0]! & (1 << (d & 7))) hit[x] = 1;
      }
      k = j + 1;
    }
  }
}
