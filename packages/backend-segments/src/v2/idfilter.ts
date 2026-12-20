/**
 * Per-segment document-ID membership filter (`ids_filter` section, Format v2).
 *
 * A Bloom filter over the segment's `(h1, h2)` ID hashes (the same hashes as the `ids` table) that answers
 * "is this ID possibly in the segment?". ID lookups (`locateIdsV2`, delta tombstoning) consult it before reading
 * `ids` pages, so a batch of new IDs reads only the filters instead of every page of every segment.
 *
 * Layout (little-endian), versioned so readers can skip encodings they do not know:
 *
 * ```
 * [u8 version = 1][u8 k][u16 reserved = 0][u32 mBits][mBits / 8 bytes of bit array]
 * ```
 *
 * Version 1: `mBits` is a multiple of 64 (>= 64); probe `i` (0 <= i < k) sets bit `(a + i * b) mod mBits` with
 * `a = h1 mod 2^32`, `b = (h2 mod 2^32) | 1` (Kirsch–Mitzenmacher double hashing). The default of 18 bits per ID
 * and k = 12 gives a false-positive rate of about 0.02 % (2.25 bytes per document); `bitsPerId` / `k` are
 * parameters (10 / 7 ≈ 0.8 %, 1.25 B). There are no false negatives.
 */

/** Current `ids_filter` encoding version written by the builder. */
export const ID_FILTER_VERSION = 1;
/**
 * Default bits per ID: 18 with k = 12, about 0.02 % false positives (2.25 bytes per document). Sized for batch
 * lookups: a false positive costs one `ids` page read, and at 1 % a 1,000-ID batch would hit ~10 pages of every
 * segment, i.e. most pages of a typical segment, which saves almost nothing.
 */
export const ID_FILTER_DEFAULT_BITS_PER_ID = 18;
export const ID_FILTER_DEFAULT_K = 12;
const HEADER_BYTES = 8;

/** Number of probes minimizing false positives for `bitsPerId` (ln 2 · bits, clamped to 1..16). */
export function optimalIdFilterK(bitsPerId: number): number {
  return Math.max(1, Math.min(16, Math.round(bitsPerId * Math.LN2)));
}

/** Builds an `ids_filter` section for the given `(h1, h2)` ID hashes. */
export function encodeIdFilter(
  hashes: ReadonlyArray<readonly [number, number]>,
  bitsPerId = ID_FILTER_DEFAULT_BITS_PER_ID,
  k = optimalIdFilterK(bitsPerId),
): Uint8Array {
  if (!(bitsPerId > 0) || !Number.isInteger(k) || k < 1 || k > 255)
    throw new RangeError('invalid ID filter parameters');
  const mBits = Math.max(64, Math.ceil((hashes.length * bitsPerId) / 64) * 64);
  const out = new Uint8Array(HEADER_BYTES + mBits / 8);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, ID_FILTER_VERSION);
  dv.setUint8(1, k);
  dv.setUint16(2, 0, true);
  dv.setUint32(4, mBits, true);
  const bits = out.subarray(HEADER_BYTES);
  for (const [h1, h2] of hashes) {
    const a = h1 >>> 0;
    const b = (h2 >>> 0) | 1;
    for (let i = 0; i < k; i++) {
      const bit = (a + Math.imul(i, b)) >>> 0;
      const pos = bit % mBits;
      bits[pos >>> 3]! |= 1 << (pos & 7);
    }
  }
  return out;
}

/** Read-only view over an `ids_filter` section. */
export class IdFilterView {
  private readonly k: number;
  private readonly mBits: number;
  private readonly bits: Uint8Array;

  private constructor(buf: Uint8Array, k: number, mBits: number) {
    this.k = k;
    this.mBits = mBits;
    this.bits = buf.subarray(HEADER_BYTES, HEADER_BYTES + mBits / 8);
  }

  /**
   * Parses a section, or returns `null` when it uses an unknown version or is malformed (callers then fall back
   * to reading the `ids` table, as for segments written before filters existed).
   */
  static open(buf: Uint8Array): IdFilterView | null {
    if (buf.byteLength < HEADER_BYTES) return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (dv.getUint8(0) !== ID_FILTER_VERSION) return null;
    const k = dv.getUint8(1);
    const mBits = dv.getUint32(4, true);
    if (k < 1 || mBits < 64 || mBits % 64 !== 0 || buf.byteLength < HEADER_BYTES + mBits / 8) return null;
    return new IdFilterView(buf, k, mBits);
  }

  /** `false` = the ID is definitely not in the segment; `true` = it may be. */
  mayContain(h1: number, h2: number): boolean {
    const a = h1 >>> 0;
    const b = (h2 >>> 0) | 1;
    const m = this.mBits;
    for (let i = 0; i < this.k; i++) {
      const pos = ((a + Math.imul(i, b)) >>> 0) % m;
      if ((this.bits[pos >>> 3]! & (1 << (pos & 7))) === 0) return false;
    }
    return true;
  }
}
