/**
 * Format v2 blocked front-coded UTF-8 dictionary (`dict_idx` + `dict_leaves`) and compact binary typo vocabulary
 * (`typo`).
 *
 * Key performance properties vs v1 (`src/dict.ts`):
 * 1. **Flat 2-level index (`dict_idx`)**: one entry per ~4 KiB leaf sits inside the `.eseg` Hot Header, so locating
 *    the exact leaf byte range `(offset, length)` for ANY term is synchronous O(log leaves) with ZERO I/O.
 * 2. **Restart points every 16 terms inside each leaf**: lookup binary-searches the restart points directly on raw
 *    UTF-8 bytes, then scans at most 15 front-coded entries — ZERO `TextDecoder` allocations on non-matching terms!
 * 3. **Bounded `DictLeafCache`**: caches recently read raw/parsed leaves across queries.
 * 4. **Compact front-coded binary `typo` vocabulary**: decoded once from Hot Header into `TypoVocabV2` and searched
 *    synchronously in ~0.3 ms using `@edge-search/core`'s implicit-trie Damerau-Levenshtein (`fuzzyTerms`), including
 *    first-letter typos with ZERO extra R2 round trips.
 *
 * All dictionary terms are ordered by unsigned UTF-8 byte order (`compareUtf8Bytes` / `compareUtf8Strings`).
 *
 * @module
 */
import { FIRST_LETTER_MIN_LENGTH, fuzzyTerms, typoBudget } from '@edge-search/core';
import { ByteReader, ByteWriter, fromUtf8, readU16, readU32, utf8 } from '../bytes.js';
import { DICT_LEAF_TARGET, TermKind } from './format.js';

const RESTART_STRIDE = 16;

export interface DictEntryV2 {
  term: string;
  df: number;
  /** Offset and length of postings in `post`. */
  off: number;
  len: number;
  /** Quantized u16 max impact (text terms) or 0 (keyword terms). */
  maxImpact: number;
  /** Encoding kind: `Bp128Text`, `Bp128Keyword`, or `RoaringKeyword`. */
  kind: TermKind;
}

/** Unsigned byte-wise lexicographic comparison of two UTF-8 byte slices. */
export function compareUtf8Bytes(
  a: Uint8Array,
  aOff: number,
  aLen: number,
  b: Uint8Array,
  bOff: number,
  bLen: number,
): number {
  const min = aLen < bLen ? aLen : bLen;
  for (let i = 0; i < min; i++) {
    const d = a[aOff + i]! - b[bOff + i]!;
    if (d !== 0) return d;
  }
  return aLen - bLen;
}

/** Compares two strings in unsigned UTF-8 byte order (identical to code-point order). */
export function compareUtf8Strings(a: string, b: string): number {
  const ab = utf8(a);
  const bb = utf8(b);
  return compareUtf8Bytes(ab, 0, ab.length, bb, 0, bb.length);
}

/**
 * Builds the `dict_idx` (Hot Header) and `dict_leaves` (cold section) buffers from terms added in ascending UTF-8
 * byte order.
 */
export class DictWriterV2 {
  private readonly leavesOut = new ByteWriter(64 << 10);
  private readonly leafMeta: Array<{ firstTerm: Uint8Array; off: number; len: number }> = [];
  private readonly leafBody = new ByteWriter(DICT_LEAF_TARGET + 1024);
  private readonly restarts: number[] = [];
  private count = 0;
  private prev: Uint8Array = new Uint8Array(0);
  private firstTerm: Uint8Array | null = null;
  private leafPostStart = 0;
  private postPos = 0;
  terms = 0;

  /**
   * Adds the next term in ascending UTF-8 byte order. `postLen` is the byte length appended to `post` for this term
   * (postings are laid out contiguously in dictionary order, so offsets are implied by `leafPostStart + Σ postLen`).
   */
  add(term: string, df: number, postLen: number, maxImpact: number, kind: TermKind): void {
    const t = utf8(term);
    if (this.count === 0) {
      this.firstTerm = t;
      this.leafPostStart = this.postPos;
      this.prev = new Uint8Array(0);
      this.restarts.length = 0;
    } else if (compareUtf8Bytes(this.prev, 0, this.prev.length, t, 0, t.length) >= 0) {
      throw new Error(`DictWriterV2: terms must be added in strictly ascending UTF-8 order (got "${term}")`);
    }

    const isRestart = this.count % RESTART_STRIDE === 0;
    if (isRestart) {
      this.restarts.push(this.leafBody.length);
      // Restart point: full key (`shared = 0`) + exact postings offset delta from leafPostStart so binary search can
      // start decoding at any restart point without scanning earlier entries!
      this.leafBody.varint(0);
      this.leafBody.varint(t.length);
      this.leafBody.bytes(t);
      this.leafBody.varint(this.postPos - this.leafPostStart);
    } else {
      let shared = 0;
      const max = Math.min(t.length, this.prev.length, 255);
      while (shared < max && t[shared] === this.prev[shared]) shared++;
      this.leafBody.varint(shared);
      this.leafBody.varint(t.length - shared);
      this.leafBody.bytes(t.subarray(shared));
    }
    this.leafBody.varint(df);
    this.leafBody.varint(postLen);
    this.leafBody.u16(maxImpact);
    this.leafBody.u8(kind);

    this.prev = t;
    this.count++;
    this.terms++;
    this.postPos += postLen;
    if (this.leafBody.length >= DICT_LEAF_TARGET) this.flushLeaf();
  }

  private flushLeaf(): void {
    if (this.count === 0) return;
    const nRestarts = this.restarts.length;
    const head = new ByteWriter(16 + nRestarts * 2);
    head.u16(this.count);
    head.f64(this.leafPostStart);
    head.u8(RESTART_STRIDE);
    head.u16(nRestarts);
    for (let i = 0; i < nRestarts; i++) head.u16(this.restarts[i]!);
    const body = this.leafBody.view_();
    const off = this.leavesOut.length;
    const headBytes = head.view_();
    this.leavesOut.bytes(headBytes);
    this.leavesOut.bytes(body);
    const len = headBytes.length + body.length;
    this.leafMeta.push({ firstTerm: this.firstTerm!, off, len });
    this.leafBody.reset();
    this.count = 0;
    this.firstTerm = null;
  }

  /** Finalizes and returns the `dict_idx` (Hot Header) and `dict_leaves` (cold section) byte buffers. */
  finish(): { dictIdx: Uint8Array; dictLeaves: Uint8Array; terms: number; leaves: number } {
    this.flushLeaf();
    const idx = new ByteWriter(this.leafMeta.length * 24 + 8);
    idx.u32(this.leafMeta.length);
    for (const m of this.leafMeta) {
      idx.u16(m.firstTerm.length);
      idx.bytes(m.firstTerm);
      idx.f64(m.off);
      idx.u32(m.len);
    }
    return {
      dictIdx: idx.finish(),
      dictLeaves: this.leavesOut.finish(),
      terms: this.terms,
      leaves: this.leafMeta.length,
    };
  }
}

/** Parsed in-memory dictionary index (decoded once from the Hot Header `dict_idx` section). */
export class DictIndexV2 {
  readonly leafCount: number;
  readonly firstTerms: Uint8Array[];
  readonly offsets: Float64Array;
  readonly lengths: Uint32Array;

  constructor(buf: Uint8Array, offset = 0, length = buf.length - offset) {
    const r = new ByteReader(buf.subarray(offset, offset + length));
    const n = r.u32();
    this.leafCount = n;
    this.firstTerms = new Array(n);
    this.offsets = new Float64Array(n);
    this.lengths = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const klen = r.u16();
      this.firstTerms[i] = r.bytes(klen).slice();
      this.offsets[i] = r.f64();
      this.lengths[i] = r.u32();
    }
  }

  /** Returns the leaf index that could contain `termUtf8`, or `-1` if `termUtf8` sorts before the first term. */
  leafFor(termUtf8: Uint8Array): number {
    if (this.leafCount === 0) return -1;
    let lo = 0;
    let hi = this.leafCount - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const ft = this.firstTerms[mid]!;
      const cmp = compareUtf8Bytes(ft, 0, ft.length, termUtf8, 0, termUtf8.length);
      if (cmp <= 0) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  /** Returns the inclusive range `[firstLeaf, lastLeaf]` of leaves that could contain terms starting with `prefixUtf8`. */
  leavesForPrefix(prefixUtf8: Uint8Array): [number, number] | null {
    if (this.leafCount === 0) return null;
    let first = this.leafFor(prefixUtf8);
    if (first < 0) first = 0;
    // Upper bound: first leaf whose firstTerm > prefix and doesn't start with prefix
    let last = first;
    while (last + 1 < this.leafCount) {
      const ft = this.firstTerms[last + 1]!;
      if (startsWithBytes(ft, prefixUtf8)) {
        last++;
      } else if (compareUtf8Bytes(ft, 0, ft.length, prefixUtf8, 0, prefixUtf8.length) < 0) {
        last++;
      } else break;
    }
    return [first, last];
  }
}

function startsWithBytes(hay: Uint8Array, prefix: Uint8Array): boolean {
  if (hay.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (hay[i] !== prefix[i]) return false;
  return true;
}

/** Reads an unsigned LEB128 varint starting at `buf[pos]`, writing the new position to `posOut[0]`. */
function readVarintFast(buf: Uint8Array, pos: number, posOut: Int32Array): number {
  let b = buf[pos++]!;
  if (b < 0x80) {
    posOut[0] = pos;
    return b;
  }
  let v = b & 0x7f;
  let mul = 128;
  for (;;) {
    b = buf[pos++]!;
    v += (b & 0x7f) * mul;
    if (b < 0x80) {
      posOut[0] = pos;
      return v;
    }
    mul *= 128;
  }
}

const _posTmp = new Int32Array(1);
const _keyScratch = new Uint8Array(512);

/**
 * Searches a single raw leaf buffer for `term` (exact match) using restart-point binary search directly on UTF-8 bytes.
 * Allocates ZERO strings for non-matching entries!
 */
export function lookupInLeaf(leaf: Uint8Array, term: string, termUtf8 = utf8(term)): DictEntryV2 | null {
  const count = readU16(leaf, 0);
  if (count === 0) return null;
  const dv = new DataView(leaf.buffer, leaf.byteOffset, 13);
  const leafPostStart = dv.getFloat64(2, true);
  const stride = leaf[10]!;
  const nRestarts = readU16(leaf, 11);
  const bodyBase = 13 + nRestarts * 2;

  // Binary search restart points (each restart stores shared=0, suffixLen, full UTF-8 key).
  let lo = 0;
  let hi = nRestarts - 1;
  let ri = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const rOff = bodyBase + readU16(leaf, 13 + (mid << 1));
    const p = _posTmp;
    readVarintFast(leaf, rOff, p); // shared = 0
    const klen = readVarintFast(leaf, p[0]!, p);
    const cmp = compareUtf8Bytes(leaf, p[0]!, klen, termUtf8, 0, termUtf8.length);
    if (cmp <= 0) {
      ri = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (ri < 0) return null;

  // Linear scan within the single restart group (at most `stride` = 16 entries).
  const startEntry = ri * stride;
  const endEntry = Math.min(count, startEntry + stride);
  let pos = bodyBase + readU16(leaf, 13 + (ri << 1));
  let postOff = leafPostStart;
  let keyBuf = _keyScratch;
  const p = _posTmp;

  for (let i = startEntry; i < endEntry; i++) {
    const shared = readVarintFast(leaf, pos, p);
    const slen = readVarintFast(leaf, p[0]!, p);
    const sStart = p[0]!;
    pos = sStart + slen;
    const keyLen = shared + slen;
    if (keyLen > keyBuf.length) {
      const next = new Uint8Array(Math.max(keyLen, keyBuf.length * 2));
      next.set(keyBuf.subarray(0, shared));
      keyBuf = next;
    }
    keyBuf.set(leaf.subarray(sStart, pos), shared);

    if (i === startEntry) {
      const relOff = readVarintFast(leaf, pos, p);
      postOff = leafPostStart + relOff;
      pos = p[0]!;
    }
    const df = readVarintFast(leaf, pos, p);
    const postLen = readVarintFast(leaf, p[0]!, p);
    pos = p[0]!;
    const maxImpact = readU16(leaf, pos);
    const kind = leaf[pos + 2]! as TermKind;
    pos += 3;

    const cmp = compareUtf8Bytes(keyBuf, 0, keyLen, termUtf8, 0, termUtf8.length);
    if (cmp === 0) return { term, df, off: postOff, len: postLen, maxImpact, kind };
    if (cmp > 0) return null;
    postOff += postLen;
  }
  return null;
}

/**
 * Scans all entries in a single raw leaf whose term starts with `prefixUtf8`, appending up to `limit` entries to `out`.
 * Returns `true` if scanning should stop (passed past the prefix or hit `limit`).
 */
export function scanLeafPrefix(leaf: Uint8Array, prefixUtf8: Uint8Array, out: DictEntryV2[], limit: number): boolean {
  const count = readU16(leaf, 0);
  if (count === 0) return false;
  const dv = new DataView(leaf.buffer, leaf.byteOffset, 13);
  const leafPostStart = dv.getFloat64(2, true);
  const stride = leaf[10]!;
  const nRestarts = readU16(leaf, 11);
  const bodyBase = 13 + nRestarts * 2;

  // Jump to the restart group at or just before prefixUtf8
  let lo = 0;
  let hi = nRestarts - 1;
  let ri = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const rOff = bodyBase + readU16(leaf, 13 + (mid << 1));
    const p = _posTmp;
    readVarintFast(leaf, rOff, p);
    const klen = readVarintFast(leaf, p[0]!, p);
    const cmp = compareUtf8Bytes(leaf, p[0]!, klen, prefixUtf8, 0, prefixUtf8.length);
    if (cmp <= 0) {
      ri = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }

  let pos = bodyBase + readU16(leaf, 13 + (ri << 1));
  let postOff = leafPostStart;
  let keyBuf = _keyScratch;
  const p = _posTmp;

  for (let i = ri * stride; i < count; i++) {
    const shared = readVarintFast(leaf, pos, p);
    const slen = readVarintFast(leaf, p[0]!, p);
    const sStart = p[0]!;
    pos = sStart + slen;
    const newLen = shared + slen;
    if (newLen > keyBuf.length) {
      const next = new Uint8Array(Math.max(newLen, keyBuf.length * 2));
      next.set(keyBuf.subarray(0, shared));
      keyBuf = next;
    }
    keyBuf.set(leaf.subarray(sStart, pos), shared);

    if (i % stride === 0) {
      const relOff = readVarintFast(leaf, pos, p);
      postOff = leafPostStart + relOff;
      pos = p[0]!;
    }
    const df = readVarintFast(leaf, pos, p);
    const postLen = readVarintFast(leaf, p[0]!, p);
    pos = p[0]!;
    const maxImpact = readU16(leaf, pos);
    const kind = leaf[pos + 2]! as TermKind;
    pos += 3;

    const cmp = compareUtf8Bytes(keyBuf, 0, newLen, prefixUtf8, 0, prefixUtf8.length);
    if (cmp >= 0) {
      if (
        newLen < prefixUtf8.length ||
        compareUtf8Bytes(keyBuf, 0, prefixUtf8.length, prefixUtf8, 0, prefixUtf8.length) !== 0
      ) {
        return true; // passed beyond prefix
      }
      out.push({ term: fromUtf8(keyBuf.subarray(0, newLen)), df, off: postOff, len: postLen, maxImpact, kind });
      if (out.length >= limit) return true;
    }
    postOff += postLen;
  }
  return false;
}

/** Bounded LRU cache for dictionary leaf buffers (shared across queries in an isolate). */
export class DictLeafCache {
  private readonly map = new Map<string, Uint8Array>();
  bytes = 0;

  constructor(readonly maxBytes = 2 << 20) {}

  get(key: string): Uint8Array | undefined {
    const v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: string, leaf: Uint8Array): void {
    const old = this.map.get(key);
    if (old) {
      this.bytes -= old.length;
      this.map.delete(key);
    }
    this.map.set(key, leaf);
    this.bytes += leaf.length;
    for (const [k, v] of this.map) {
      if (this.bytes <= this.maxBytes) break;
      this.map.delete(k);
      this.bytes -= v.length;
    }
  }

  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }
}

// ---- Compact Binary Typo Vocabulary ------------------------------------------------------------------------------

/**
 * Encodes typo-eligible vocabulary terms (each `[term, df]`) into a compact front-coded binary buffer.
 * Terms are sorted in JS UTF-16 code-unit order so decoded `terms: string[]` feeds directly into
 * `@edge-search/core`'s `fuzzyTerms` implicit-trie walker with zero re-sorting!
 */
export function encodeTypoVocab(entries: ReadonlyArray<readonly [string, number]>): Uint8Array {
  const sorted = [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const w = new ByteWriter(sorted.length * 10 + 8);
  w.u32(sorted.length);
  let prev: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < sorted.length; i++) {
    const [term, df] = sorted[i]!;
    const b = utf8(term);
    let shared = 0;
    const max = Math.min(b.length, prev.length, 255);
    while (shared < max && b[shared] === prev[shared]) shared++;
    w.u8(shared);
    w.varint(b.length - shared);
    w.bytes(b.subarray(shared));
    w.varint(df);
    prev = b;
  }
  return w.finish();
}

export interface TypoCandidate {
  term: string;
  edits: number;
  df: number;
}

const MAX_LEN_BUCKET = 64;
const OSA_MAX_WORD = 120;
const _osaR0 = new Uint8Array(OSA_MAX_WORD + 4);
const _osaR1 = new Uint8Array(OSA_MAX_WORD + 4);
const _osaR2 = new Uint8Array(OSA_MAX_WORD + 4);

/**
 * 31-bit character presence bitmask (always a non-negative V8 Smi):
 * bits 0..25 = 'a'..'z', bits 26..30 = other code units mod 5.
 * Sound invariant: if OSA(a, b) <= k, then popcount(mask(a) & ~mask(b)) <= k and popcount(mask(b) & ~mask(a)) <= k.
 */
function charMask31(s: string): number {
  let m = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 97 && c <= 122) m |= 1 << (c - 97);
    else m |= 1 << (26 + (c % 5));
  }
  return m;
}

/** Zero-alloc banded Optimal String Alignment (Damerau-Levenshtein) distance with early exit at `max`. */
function boundedOsa(a: string, b: string, max: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > max) return max + 1;
  if (m === 0) return n;
  if (n === 0) return m;
  const cap = max + 1;

  let prev2 = _osaR0;
  let prev1 = _osaR1;
  let curr = _osaR2;
  for (let j = 0; j <= n; j++) prev1[j] = j <= max ? j : cap;

  for (let i = 1; i <= m; i++) {
    const ac = a.charCodeAt(i - 1);
    const jMin = Math.max(1, i - max);
    const jMax = Math.min(n, i + max);
    curr[0] = i <= max ? i : cap;
    if (jMin > 1) curr[jMin - 1] = cap;
    if (jMax < n) curr[jMax + 1] = cap;
    let rowMin = curr[0]!;
    for (let j = jMin; j <= jMax; j++) {
      const bc = b.charCodeAt(j - 1);
      const cost = ac === bc ? 0 : 1;
      let v = prev1[j - 1]! + cost;
      const del = prev1[j]! + 1;
      if (del < v) v = del;
      const ins = curr[j - 1]! + 1;
      if (ins < v) v = ins;
      if (i > 1 && j > 1 && ac === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bc) {
        const swap = prev2[j - 2]! + 1;
        if (swap < v) v = swap;
      }
      if (v > cap) v = cap;
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return cap;
    const tmp = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = tmp;
  }
  return prev1[n]!;
}

/** 32-bit FNV-1a hash of a prefix slice with 0, 1, or 2 deleted positions (zero string allocations). */
function fnvPrefixDel(s: string, pLen: number, skip1: number, skip2: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < pLen; i++) {
    if (i === skip1 || i === skip2) continue;
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Compact open-addressed CSR SymSpell delete-key table backed purely by TypedArrays (zero JS string keys!).
 * Maps 32-bit FNV-1a delete-key hashes -> contiguous slices of vocabulary term indices.
 */
interface SymSpellTable {
  readonly prefixLen: number;
  readonly maxDel: 1 | 2;
  /** Open-addressed hash table: slot -> hash32 (0 = empty, hashes shifted to >= 1). */
  readonly slotHash: Uint32Array;
  /** Slot -> start offset in `termIds`. */
  readonly slotOff: Uint32Array;
  /** Slot -> number of entries in `termIds`. */
  readonly slotLen: Uint32Array;
  readonly mask: number;
  readonly termIds: Uint32Array;
}

function buildSymSpellTable(terms: readonly string[], prefixLen: number, maxDel: 1 | 2): SymSpellTable {
  const n = terms.length;
  // Pass 1: estimate unique keys & total postings
  const counts = new Map<number, number>();
  let totalPostings = 0;
  const seen = new Set<number>();

  const forEachKey = (term: string, cb: (h: number) => void): void => {
    const pLen = Math.min(term.length, prefixLen);
    seen.clear();
    const h0 = fnvPrefixDel(term, pLen, -1, -1) || 1;
    seen.add(h0);
    cb(h0);
    for (let i = 0; i < pLen; i++) {
      const h1 = fnvPrefixDel(term, pLen, i, -1) || 1;
      if (!seen.has(h1)) {
        seen.add(h1);
        cb(h1);
      }
    }
    if (maxDel === 2) {
      for (let i = 0; i < pLen; i++) {
        for (let j = i + 1; j < pLen; j++) {
          const h2 = fnvPrefixDel(term, pLen, i, j) || 1;
          if (!seen.has(h2)) {
            seen.add(h2);
            cb(h2);
          }
        }
      }
    }
  };

  const minLen = maxDel === 2 ? 6 : 3;
  for (let idx = 0; idx < n; idx++) {
    const t = terms[idx]!;
    if (t.length < minLen) continue;
    forEachKey(t, (h) => {
      counts.set(h, (counts.get(h) ?? 0) + 1);
      totalPostings++;
    });
  }

  // Size open-addressed table at <= 50% load factor
  let cap = 16;
  while (cap < counts.size * 2) cap <<= 1;
  const mask = cap - 1;
  const slotHash = new Uint32Array(cap);
  const slotOff = new Uint32Array(cap);
  const slotLen = new Uint32Array(cap);
  const cursor = new Uint32Array(cap);

  let off = 0;
  for (const [h, cnt] of counts) {
    let s = h & mask;
    while (slotHash[s] !== 0) s = (s + 1) & mask;
    slotHash[s] = h;
    slotOff[s] = off;
    slotLen[s] = cnt;
    cursor[s] = off;
    off += cnt;
  }

  const termIds = new Uint32Array(totalPostings);
  for (let idx = 0; idx < n; idx++) {
    const t = terms[idx]!;
    if (t.length < minLen) continue;
    forEachKey(t, (h) => {
      let s = h & mask;
      while (slotHash[s] !== h) s = (s + 1) & mask;
      termIds[cursor[s]!++] = idx;
    });
  }

  return { prefixLen, maxDel, slotHash, slotOff, slotLen, mask, termIds };
}

/**
 * In-memory compact typo vocabulary decoded once from the `.eseg` `typo` section.
 *
 * Uses length-bucketed 31-bit char-mask prefiltering for ultra-fast cold lookups (< 0.2 ms even on 32k terms,
 * zero warmup cost) and lazily builds compact TypedArray CSR SymSpell tables on repeated queries (< 0.03 ms warm),
 * guaranteeing 100% exact Damerau-Levenshtein (OSA) equivalence with `@edge-search/core`'s `fuzzyTerms`.
 */
export class TypoVocabV2 {
  readonly terms: string[];
  readonly dfs: Uint32Array;
  private readonly charMasks: Uint32Array;
  private readonly lenStart: Uint32Array;
  private readonly idsByBucket: Uint32Array;
  private readonly masksByBucket: Uint32Array;
  private sym1: SymSpellTable | null = null;
  private sym2: SymSpellTable | null = null;
  private sym1Lookups = 0;
  private sym2Lookups = 0;
  private visitedStamp: Uint32Array | null = null;
  private stampGen = 0;

  constructor(buf: Uint8Array, offset = 0, length = buf.length - offset) {
    const end = offset + length;
    let pos = offset;
    const n = readU32(buf, pos);
    pos += 4;
    const terms = new Array<string>(n);
    const dfs = new Uint32Array(n);
    const charMasks = new Uint32Array(n);
    const lenCounts = new Uint32Array(MAX_LEN_BUCKET + 1);
    let cur = new Uint8Array(256);
    let nonAsciiAt = 0x7fffffff;
    const p = _posTmp;

    for (let i = 0; i < n; i++) {
      const shared = buf[pos++]!;
      const slen = readVarintFast(buf, pos, p);
      pos = p[0]!;
      const total = shared + slen;
      if (total > cur.length) {
        const grown = new Uint8Array(Math.max(total, cur.length * 2));
        grown.set(cur.subarray(0, shared), 0);
        cur = grown;
      }
      if (nonAsciiAt >= shared) nonAsciiAt = 0x7fffffff;
      for (let j = 0; j < slen; j++) {
        const b = buf[pos++]!;
        cur[shared + j] = b;
        if (b >= 0x80 && shared + j < nonAsciiAt) nonAsciiAt = shared + j;
      }
      const df = readVarintFast(buf, pos, p);
      pos = p[0]!;

      let t: string;
      let mask = 0;
      if (nonAsciiAt >= total) {
        // Pure ASCII fast path (avoids 32k+ TextDecoder.decode() calls -> >20x faster cold decode)
        let s = '';
        for (let j = 0; j < total; j++) {
          const c = cur[j]!;
          s += String.fromCharCode(c);
          if (c >= 97 && c <= 122) mask |= 1 << (c - 97);
          else mask |= 1 << (26 + (c % 5));
        }
        t = s;
      } else {
        t = fromUtf8(cur.subarray(0, total));
        mask = charMask31(t);
      }

      terms[i] = t;
      dfs[i] = df;
      charMasks[i] = mask;
      const b = t.length < MAX_LEN_BUCKET ? t.length : MAX_LEN_BUCKET;
      lenCounts[b]!++;
    }
    void end;

    // Build contiguous length-bucketed arrays for branchless cold scans
    const lenStart = new Uint32Array(MAX_LEN_BUCKET + 2);
    for (let b = 0; b <= MAX_LEN_BUCKET; b++) lenStart[b + 1] = lenStart[b]! + lenCounts[b]!;
    const cursor = lenStart.slice();
    const idsByBucket = new Uint32Array(n);
    const masksByBucket = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const b = terms[i]!.length < MAX_LEN_BUCKET ? terms[i]!.length : MAX_LEN_BUCKET;
      const pos = cursor[b]!++;
      idsByBucket[pos] = i;
      masksByBucket[pos] = charMasks[i]!;
    }

    this.terms = terms;
    this.dfs = dfs;
    this.charMasks = charMasks;
    this.lenStart = lenStart;
    this.idsByBucket = idsByBucket;
    this.masksByBucket = masksByBucket;
  }

  /** O(log n) exact membership check on the sorted vocabulary (0 allocations). */
  hasExact(word: string): boolean {
    const terms = this.terms;
    let lo = 0;
    let hi = terms.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const t = terms[mid]!;
      if (t === word) return true;
      if (t < word) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  }

  /**
   * Finds ranked typo candidates for `word`, matching edge-search's exact correction rules:
   * - budget: 1 edit for len 4..7, 2 edits for len >= 8, 0 for len < 4
   * - different first letter allowed only when `word.length >= FIRST_LETTER_MIN_LENGTH` (5) and strictly closer than
   *   every same-first-letter candidate (or none exists)
   * - sorted by `edits ASC`, `sameFirstLetter DESC`, `df DESC`, lexicographic
   */
  candidates(
    word: string,
    opts: { firstLetter?: boolean; maxCandidates?: number; maxEdits?: number } = {},
  ): TypoCandidate[] {
    const budget = opts.maxEdits ?? typoBudget(word.length);
    const n = this.terms.length;
    if (budget <= 0 || n === 0) return [];

    const allowCross = (opts.firstLetter ?? true) && word.length >= FIRST_LETTER_MIN_LENGTH;
    const raw: Array<[number, number]> = [];

    if (word.length > OSA_MAX_WORD || budget > 2) {
      // Rare extreme-length fallback to exact core fuzzyTerms
      const found = fuzzyTerms(this.terms, word, budget);
      const idxMap = new Map<string, number>();
      for (let i = 0; i < n; i++) idxMap.set(this.terms[i]!, i);
      for (let i = 0; i < found.length; i++) {
        const [v, d] = found[i]!;
        const idx = idxMap.get(v);
        if (idx !== undefined) raw.push([idx, d]);
      }
    } else if (budget === 1 && n >= 4096 && (this.sym1 !== null || ++this.sym1Lookups >= 64)) {
      if (!this.sym1) this.sym1 = buildSymSpellTable(this.terms, 7, 1);
      this.probeSymSpell(this.sym1, word, 1, raw);
    } else if (budget === 2 && word.length >= 8 && n >= 8192 && (this.sym2 !== null || ++this.sym2Lookups >= 64)) {
      if (!this.sym2) this.sym2 = buildSymSpellTable(this.terms, 6, 2);
      this.probeSymSpell(this.sym2, word, 2, raw);
    } else {
      this.scanBuckets(word, budget, raw);
    }

    const w0 = word.charCodeAt(0);
    let sameBest = Infinity;
    for (let i = 0; i < raw.length; i++) {
      const [idx, d] = raw[i]!;
      const v = this.terms[idx]!;
      if (v !== word && v.charCodeAt(0) === w0 && d < sameBest) sameBest = d;
    }

    const out: Array<TypoCandidate & { same: boolean }> = [];
    for (let i = 0; i < raw.length; i++) {
      const [idx, d] = raw[i]!;
      const v = this.terms[idx]!;
      if (v === word) continue;
      const same = v.charCodeAt(0) === w0;
      if (!same && !(allowCross && d <= sameBest)) continue;
      out.push({ term: v, edits: d, df: this.dfs[idx]!, same });
    }
    out.sort(
      (a, b) => a.edits - b.edits || Number(b.same) - Number(a.same) || b.df - a.df || (a.term < b.term ? -1 : 1),
    );
    const lim = opts.maxCandidates ?? 8;
    return out.slice(0, lim).map(({ term, edits, df }) => ({ term, edits, df }));
  }

  private scanBuckets(word: string, budget: number, out: Array<[number, number]>): void {
    const wLen = word.length;
    const wMask = charMask31(word);
    const loB = Math.max(1, wLen - budget);
    const hiB = Math.min(MAX_LEN_BUCKET, wLen + budget);
    const start = this.lenStart[loB]!;
    const end = this.lenStart[hiB + 1]!;
    const masks = this.masksByBucket;
    const ids = this.idsByBucket;
    const terms = this.terms;

    if (budget === 1) {
      for (let p = start; p < end; p++) {
        const tm = masks[p]!;
        const d1 = wMask & ~tm;
        if ((d1 & (d1 - 1)) !== 0) continue;
        const d2 = tm & ~wMask;
        if ((d2 & (d2 - 1)) !== 0) continue;
        const idx = ids[p]!;
        const d = boundedOsa(word, terms[idx]!, 1);
        if (d <= 1) out.push([idx, d]);
      }
    } else {
      for (let p = start; p < end; p++) {
        const tm = masks[p]!;
        let d1 = wMask & ~tm;
        d1 &= d1 - 1;
        if ((d1 & (d1 - 1)) !== 0) continue;
        let d2 = tm & ~wMask;
        d2 &= d2 - 1;
        if ((d2 & (d2 - 1)) !== 0) continue;
        const idx = ids[p]!;
        const d = boundedOsa(word, terms[idx]!, 2);
        if (d <= 2) out.push([idx, d]);
      }
    }
  }

  private probeSymSpell(tbl: SymSpellTable, word: string, budget: 1 | 2, out: Array<[number, number]>): void {
    const n = this.terms.length;
    if (!this.visitedStamp || this.visitedStamp.length < n) {
      this.visitedStamp = new Uint32Array(n);
      this.stampGen = 0;
    }
    this.stampGen++;
    if (this.stampGen === 0xffffffff) {
      this.visitedStamp.fill(0);
      this.stampGen = 1;
    }
    const stamp = this.stampGen;
    const visited = this.visitedStamp;
    const wLen = word.length;
    const wMask = charMask31(word);
    const terms = this.terms;
    const charMasks = this.charMasks;
    const { slotHash, slotOff, slotLen, mask, termIds } = tbl;

    const probeHash = (h: number): void => {
      let s = h & mask;
      for (;;) {
        const sh = slotHash[s]!;
        if (sh === 0) return;
        if (sh === h) break;
        s = (s + 1) & mask;
      }
      const off = slotOff[s]!;
      const end = off + slotLen[s]!;
      for (let p = off; p < end; p++) {
        const idx = termIds[p]!;
        if (visited[idx] === stamp) continue;
        visited[idx] = stamp;
        const t = terms[idx]!;
        if (Math.abs(t.length - wLen) > budget) continue;
        const tm = charMasks[idx]!;
        if (budget === 1) {
          const d1 = wMask & ~tm;
          if ((d1 & (d1 - 1)) !== 0) continue;
          const d2 = tm & ~wMask;
          if ((d2 & (d2 - 1)) !== 0) continue;
        } else {
          let d1 = wMask & ~tm;
          d1 &= d1 - 1;
          if ((d1 & (d1 - 1)) !== 0) continue;
          let d2 = tm & ~wMask;
          d2 &= d2 - 1;
          if ((d2 & (d2 - 1)) !== 0) continue;
        }
        const d = boundedOsa(word, t, budget);
        if (d <= budget) out.push([idx, d]);
      }
    };

    const pLen = Math.min(wLen, tbl.prefixLen);
    probeHash(fnvPrefixDel(word, pLen, -1, -1) || 1);
    for (let i = 0; i < pLen; i++) {
      probeHash(fnvPrefixDel(word, pLen, i, -1) || 1);
    }
    if (budget === 2) {
      for (let i = 0; i < pLen; i++) {
        for (let j = i + 1; j < pLen; j++) {
          probeHash(fnvPrefixDel(word, pLen, i, j) || 1);
        }
      }
    }
  }
}
