/**
 * Generic content-addressed compressed block-pack store (`EBPK1`) over {@link SegmentStoreV2}.
 *
 * Packs batches of variable-size auxiliary blobs (e.g. HTML descriptions, full documents, attachments) into
 * 32–128-item `deflate-raw` compressed blocks inside ONE immutable object per batch — slashing R2 Class A
 * write ops by 50×–100×+ vs 1-PUT-per-object while enabling single-blob reads in 1 coalesced Range GET
 * through {@link PageReaderV2} (isolate LRU + Cache API + CDN `immutable`).
 *
 * Binary layout (little-endian):
 * ```
 * [Header: 32 B]
 *   0..7   magic       "EBPK1\0\0\0"
 *   8..9   version     u16 (1)
 *   10..11 flags       u16 (0)
 *   12..13 blockSize   u16 (items per compressed block)
 *   14..15 reserved    u16 (0)
 *   16..19 itemCount   u32
 *   20..23 blockCount  u32
 *   24..27 indexOff    u32 (byte offset of directory)
 *   28..31 indexLen    u32 (byte length of directory)
 * [Compressed Blocks: offset 32 .. indexOff)
 *   Each block is `deflate-raw` of:
 *     [count: u16]
 *     [count × (keyLen: u16, valLen: u32)]
 *     [item 0 keyUtf8 + valBytes] ... [item (count-1) keyUtf8 + valBytes]
 * [Directory: offset indexOff .. indexOff + indexLen)
 *   - Block offset table: `(blockCount + 1)` × `u32` (absolute byte offsets of each block + end)
 *   - Sorted hash table: `itemCount` × 12 B (`[h1: u32][h2: u32][slot: u32]`) sorted by `(h1, h2, slot)`
 * [Trailer: 16 B]
 *   0..3   indexOff    u32
 *   4..7   indexLen    u32
 *   8..15  magic       "EBPK1\0\0\0"
 * ```
 *
 * Supports two zero-wasted-RTT read modes:
 * 1. **Direct pointer (`getByPointer` / `getManyByPointer`)**: 1 single `readExact(packKey, blockOff, blockLen)`
 *    with ZERO header/directory reads!
 * 2. **Key lookup (`get` / `getText`)**: loads & pins the pack's directory once per pack, then 1 `readExact`
 *    for the target block (verifying the full key to handle any hash collision safely).
 *
 * @module
 */
import { SearchError } from '@edge-search/core';
import { ByteWriter, fromUtf8, utf8 } from '../bytes.js';
import { deflateRaw, inflateRaw, type Compressor } from '../deflate.js';
import { PageReaderV2, type SegmentStoreV2 } from './store.js';

export const BLOB_PACK_MAGIC = new Uint8Array([0x45, 0x42, 0x50, 0x4b, 0x31, 0x00, 0x00, 0x00]); // "EBPK1\0\0\0"
export const BLOB_PACK_VERSION = 1;
export const BLOB_PACK_HEADER_SIZE = 32;
export const BLOB_PACK_TRAILER_SIZE = 16;
export const DEFAULT_BLOB_BLOCK_SIZE = 64;

const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

// ---- Dual 32-bit FNV-1a Hashing (zero runtime deps; identical in Node, Workers, Browsers) --------------------------

function fnv1a32(bytes: Uint8Array, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function keyHashes(key: string): [number, number] {
  const b = utf8(key);
  return [fnv1a32(b, 0x811c9dc5), fnv1a32(b, 0x9e3779b9)];
}

function contentIdHex(bytes: Uint8Array): string {
  // 128-bit content hash from 4 independent FNV-1a seeds over bytes + length
  const s = [
    fnv1a32(bytes, 0x811c9dc5),
    fnv1a32(bytes, 0x9e3779b9),
    fnv1a32(bytes, 0x85ebca6b),
    fnv1a32(bytes, 0xc2b2ae35 ^ bytes.byteLength),
  ];
  return s.map((x) => x.toString(16).padStart(8, '0')).join('');
}

function magicEquals(buf: Uint8Array, offset: number): boolean {
  if (offset < 0 || offset + 8 > buf.byteLength) return false;
  for (let i = 0; i < 8; i++) {
    if (buf[offset + i] !== BLOB_PACK_MAGIC[i]) return false;
  }
  return true;
}

// ---- Pointer Encoding ----------------------------------------------------------------------------------------------

/** Direct address of a single blob inside an immutable pack (enables 1-GET reads with 0 index RTTs). */
export interface BlobPointer {
  readonly packKey: string;
  readonly blockOff: number;
  readonly blockLen: number;
  readonly itemIdx: number;
  /** Optional key for defensive verification on read. */
  readonly key?: string;
}

/** Encodes a {@link BlobPointer} into a compact ASCII string (`<packKey>#<blockOff>:<blockLen>:<itemIdx>`). */
export function encodeBlobPointer(ptr: BlobPointer): string {
  return `${ptr.packKey}#${ptr.blockOff}:${ptr.blockLen}:${ptr.itemIdx}`;
}

/** Decodes a string produced by {@link encodeBlobPointer}, or returns `null` if malformed. */
export function decodeBlobPointer(encoded: string): BlobPointer | null {
  const hashIdx = encoded.lastIndexOf('#');
  if (hashIdx <= 0) return null;
  const packKey = encoded.slice(0, hashIdx);
  const parts = encoded.slice(hashIdx + 1).split(':');
  // Plain decimal integers only (`Number()` would also accept '', '0x20', '1e1', ' 32').
  if (parts.length !== 3 || !parts.every((x) => /^\d+$/.test(x))) return null;
  const blockOff = Number(parts[0]);
  const blockLen = Number(parts[1]);
  const itemIdx = Number(parts[2]);
  if (
    !Number.isInteger(blockOff) ||
    blockOff < BLOB_PACK_HEADER_SIZE ||
    !Number.isInteger(blockLen) ||
    blockLen <= 0 ||
    !Number.isInteger(itemIdx) ||
    itemIdx < 0
  ) {
    return null;
  }
  return { packKey, blockOff, blockLen, itemIdx };
}

// ---- Block Encoding / Decoding -------------------------------------------------------------------------------------

interface PendingBlob {
  key: string;
  keyBytes: Uint8Array;
  valBytes: Uint8Array;
}

async function encodeBlock(items: readonly PendingBlob[], compress: Compressor): Promise<Uint8Array> {
  const count = items.length;
  let totalSize = 2 + count * 6;
  for (let i = 0; i < count; i++) {
    const it = items[i]!;
    if (it.keyBytes.byteLength > 0xffff) {
      throw new SearchError('invalid_request', `blob key exceeds 65535 bytes: ${it.key.slice(0, 40)}`);
    }
    totalSize += it.keyBytes.byteLength + it.valBytes.byteLength;
  }
  const raw = new Uint8Array(totalSize);
  const dv = new DataView(raw.buffer);
  dv.setUint16(0, count, true);
  let hdrPos = 2;
  let payPos = 2 + count * 6;
  for (let i = 0; i < count; i++) {
    const it = items[i]!;
    dv.setUint16(hdrPos, it.keyBytes.byteLength, true);
    dv.setUint32(hdrPos + 2, it.valBytes.byteLength, true);
    hdrPos += 6;
    raw.set(it.keyBytes, payPos);
    payPos += it.keyBytes.byteLength;
    raw.set(it.valBytes, payPos);
    payPos += it.valBytes.byteLength;
  }
  return await compress(raw);
}

interface DecodedBlockItem {
  key: string;
  bytes: Uint8Array;
}

function extractItemFromRawBlock(raw: Uint8Array, itemIdx: number): DecodedBlockItem {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const count = dv.getUint16(0, true);
  if (itemIdx < 0 || itemIdx >= count) {
    throw new SearchError('backend_error', `blob itemIdx ${itemIdx} out of range (${count})`);
  }
  let payPos = 2 + count * 6;
  for (let i = 0; i < itemIdx; i++) {
    const kLen = dv.getUint16(2 + i * 6, true);
    const vLen = dv.getUint32(4 + i * 6, true);
    payPos += kLen + vLen;
  }
  const kLen = dv.getUint16(2 + itemIdx * 6, true);
  const vLen = dv.getUint32(4 + itemIdx * 6, true);
  const key = fromUtf8(raw.subarray(payPos, payPos + kLen));
  const bytes = raw.subarray(payPos + kLen, payPos + kLen + vLen);
  return { key, bytes };
}

// ---- BlobPackWriter ------------------------------------------------------------------------------------------------

export interface BlobPackWriterOptions {
  /** Key prefix for emitted packs (e.g. `'blobs/'`). Default: `'blobs/'`. */
  readonly prefix?: string;
  /** Items per compressed block (`1..1024`, recommended `32..128`). Default: `64`. */
  readonly blockSize?: number;
  /** Custom compressor (defaults to web-standard `deflate-raw`). */
  readonly compress?: Compressor;
  /** Explicit pack key override (otherwise content-addressed `<prefix><hash>.bpk`). */
  readonly packKey?: string;
}

export interface BlobPackCommitResult {
  readonly packKey: string;
  readonly itemCount: number;
  readonly blockCount: number;
  readonly rawBytes: number;
  readonly packedBytes: number;
  readonly compressionRatio: number;
  /** Direct pointer per input key (in insertion order). */
  readonly pointers: Map<string, BlobPointer>;
  /** Exact encoded pack bytes (also written to `store` in 1 single `put`). */
  readonly bytes: Uint8Array;
}

/**
 * Buffers a batch of variable-size blobs, compresses them into `blockSize`-item `deflate-raw` blocks,
 * and writes ONE immutable content-addressed `.bpk` object to {@link SegmentStoreV2}.
 */
export class BlobPackWriter {
  private readonly prefix: string;
  private readonly blockSize: number;
  private readonly compress: Compressor;
  private readonly explicitKey?: string;
  private readonly items: PendingBlob[] = [];
  private rawBytesTotal = 0;

  constructor(
    private readonly store: SegmentStoreV2,
    opts: BlobPackWriterOptions = {},
  ) {
    this.prefix = opts.prefix ?? 'blobs/';
    this.blockSize = Math.max(1, Math.min(1024, opts.blockSize ?? DEFAULT_BLOB_BLOCK_SIZE));
    this.compress = opts.compress ?? deflateRaw;
    this.explicitKey = opts.packKey;
  }

  /** Number of blobs currently buffered. */
  get size(): number {
    return this.items.length;
  }

  /** Adds a binary or UTF-8 string blob to the batch. */
  add(key: string, data: Uint8Array | string): void {
    const keyBytes = utf8(key);
    const valBytes = typeof data === 'string' ? utf8(data) : data;
    this.items.push({ key, keyBytes, valBytes });
    this.rawBytesTotal += valBytes.byteLength;
  }

  /**
   * Compresses all buffered blobs, writes ONE immutable pack object to `store`, and returns
   * exact direct pointers + compression statistics.
   */
  async commit(): Promise<BlobPackCommitResult> {
    const itemCount = this.items.length;
    if (itemCount === 0) {
      throw new SearchError('invalid_request', 'cannot commit an empty BlobPackWriter');
    }

    const blockCount = Math.ceil(itemCount / this.blockSize);
    const compressedBlocks: Uint8Array[] = new Array(blockCount);
    const blockOffsets = new Uint32Array(blockCount + 1);

    // Compress blocks in parallel (bounded by blockCount in a batch)
    const tasks: Promise<void>[] = [];
    for (let b = 0; b < blockCount; b++) {
      const start = b * this.blockSize;
      const slice = this.items.slice(start, Math.min(itemCount, start + this.blockSize));
      tasks.push(
        encodeBlock(slice, this.compress).then((buf) => {
          compressedBlocks[b] = buf;
        }),
      );
    }
    await Promise.all(tasks);

    // Compute exact block offsets starting right after the 32-byte header
    let off = BLOB_PACK_HEADER_SIZE;
    for (let b = 0; b < blockCount; b++) {
      blockOffsets[b] = off;
      off += compressedBlocks[b]!.byteLength;
    }
    blockOffsets[blockCount] = off;

    const indexOff = off;

    // Build sorted hash-lookup entries: [h1: u32][h2: u32][slot: u32]
    const hashEntries: { h1: number; h2: number; slot: number }[] = new Array(itemCount);
    for (let slot = 0; slot < itemCount; slot++) {
      const [h1, h2] = keyHashes(this.items[slot]!.key);
      hashEntries[slot] = { h1, h2, slot };
    }
    hashEntries.sort((a, b) => a.h1 - b.h1 || a.h2 - b.h2 || a.slot - b.slot);

    const indexLen = (blockCount + 1) * 4 + itemCount * 12;
    const totalLen = indexOff + indexLen + BLOB_PACK_TRAILER_SIZE;

    const w = new ByteWriter(totalLen);
    // Header (32 B)
    w.bytes(BLOB_PACK_MAGIC);
    w.u16(BLOB_PACK_VERSION);
    w.u16(0); // flags
    w.u16(this.blockSize);
    w.u16(0); // reserved
    w.u32(itemCount);
    w.u32(blockCount);
    w.u32(indexOff);
    w.u32(indexLen);

    // Compressed blocks
    for (let b = 0; b < blockCount; b++) w.bytes(compressedBlocks[b]!);

    // Directory: block offsets + sorted hash table
    for (let b = 0; b <= blockCount; b++) w.u32(blockOffsets[b]!);
    for (let i = 0; i < itemCount; i++) {
      const e = hashEntries[i]!;
      w.u32(e.h1);
      w.u32(e.h2);
      w.u32(e.slot);
    }

    // Trailer (16 B)
    w.u32(indexOff);
    w.u32(indexLen);
    w.bytes(BLOB_PACK_MAGIC);

    const packed = w.finish();
    const packKey = this.explicitKey ?? `${this.prefix}${contentIdHex(packed)}.bpk`;

    // 1 SINGLE Class A PUT for the entire batch!
    await this.store.put(packKey, packed, {
      contentType: 'application/octet-stream',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    });

    const pointers = new Map<string, BlobPointer>();
    for (let slot = 0; slot < itemCount; slot++) {
      const b = Math.floor(slot / this.blockSize);
      const itemIdx = slot - b * this.blockSize;
      const bOff = blockOffsets[b]!;
      const bLen = blockOffsets[b + 1]! - bOff;
      const key = this.items[slot]!.key;
      pointers.set(key, { packKey, blockOff: bOff, blockLen: bLen, itemIdx, key });
    }

    const rawBytes = this.rawBytesTotal;
    const packedBytes = packed.byteLength;
    this.items.length = 0;
    this.rawBytesTotal = 0;

    return {
      packKey,
      itemCount,
      blockCount,
      rawBytes,
      packedBytes,
      compressionRatio: rawBytes > 0 ? Math.round((rawBytes / packedBytes) * 100) / 100 : 1,
      pointers,
      bytes: packed,
    };
  }
}

// ---- BlobPackReader ------------------------------------------------------------------------------------------------

export interface BlobPackReaderOptions {
  /** Custom decompressor (defaults to web-standard `inflate-raw`). */
  readonly decompress?: (data: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  /** Maximum decoded pack directories held in memory. Default: `256`. */
  readonly maxDirCache?: number;
}

interface ParsedPackDir {
  readonly blockSize: number;
  readonly itemCount: number;
  readonly blockCount: number;
  readonly blockOffsets: Uint32Array;
  /** Raw sorted hash table bytes (`itemCount * 12` bytes: `[h1:u32][h2:u32][slot:u32]`). */
  readonly hashTable: Uint8Array;
  readonly hashView: DataView;
}

/**
 * Reads individual or batched blobs from immutable `.bpk` objects via {@link PageReaderV2}
 * (inheriting coalesced Range GETs, isolate LRU, singleflight, Cache API, and CDN `immutable` caching).
 */
export class BlobPackReader {
  private readonly decompress: (data: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  private readonly maxDirCache: number;
  private readonly dirCache = new Map<string, ParsedPackDir>();
  private readonly dirInflight = new Map<string, Promise<ParsedPackDir>>();

  constructor(
    private readonly pages: PageReaderV2,
    opts: BlobPackReaderOptions = {},
  ) {
    this.decompress = opts.decompress ?? inflateRaw;
    this.maxDirCache = Math.max(1, opts.maxDirCache ?? 256);
  }

  /**
   * Fetches ONE blob by direct {@link BlobPointer} (or encoded pointer string) in **1 single Range GET**
   * (0 header/directory reads!). Returns exact decompressed bytes.
   */
  async getByPointer(ptrOrStr: BlobPointer | string): Promise<Uint8Array> {
    const ptr = typeof ptrOrStr === 'string' ? decodeBlobPointer(ptrOrStr) : ptrOrStr;
    if (!ptr) throw new SearchError('invalid_request', `malformed blob pointer: ${String(ptrOrStr)}`);
    const compressed = await this.pages.readExact(ptr.packKey, ptr.blockOff, ptr.blockLen);
    const raw = await this.decompress(compressed);
    const item = extractItemFromRawBlock(raw, ptr.itemIdx);
    if (ptr.key !== undefined && item.key !== ptr.key) {
      throw new SearchError('backend_error', `blob key mismatch at ${ptr.packKey}#${ptr.blockOff}:${ptr.itemIdx}`);
    }
    return item.bytes;
  }

  /** Same as {@link getByPointer}, decoded as UTF-8 text. */
  async getTextByPointer(ptrOrStr: BlobPointer | string): Promise<string> {
    return fromUtf8(await this.getByPointer(ptrOrStr));
  }

  /**
   * Fetches many blobs by direct pointers in **1 coalesced parallel wave**, deduplicating shared blocks so
   * multiple blobs from the same compressed block are fetched and decompressed only ONCE.
   */
  async getManyByPointer(ptrs: readonly (BlobPointer | string)[]): Promise<Uint8Array[]> {
    if (ptrs.length === 0) return [];
    const parsed: BlobPointer[] = new Array(ptrs.length);
    const uniqueBlocks: { key: string; offset: number; length: number }[] = [];
    const blockMap = new Map<string, number>();
    const blockIdxForItem = new Int32Array(ptrs.length);

    for (let i = 0; i < ptrs.length; i++) {
      const p = typeof ptrs[i] === 'string' ? decodeBlobPointer(ptrs[i] as string) : (ptrs[i] as BlobPointer);
      if (!p) throw new SearchError('invalid_request', `malformed blob pointer at index ${i}`);
      parsed[i] = p;
      const bk = `${p.packKey}@${p.blockOff}:${p.blockLen}`;
      let bi = blockMap.get(bk);
      if (bi === undefined) {
        bi = uniqueBlocks.length;
        blockMap.set(bk, bi);
        uniqueBlocks.push({ key: p.packKey, offset: p.blockOff, length: p.blockLen });
      }
      blockIdxForItem[i] = bi;
    }

    const compressedList = await this.pages.readExactMany(uniqueBlocks);
    const rawBlocks = await Promise.all(compressedList.map((c) => this.decompress(c)));

    const out: Uint8Array[] = new Array(ptrs.length);
    for (let i = 0; i < ptrs.length; i++) {
      const p = parsed[i]!;
      const raw = rawBlocks[blockIdxForItem[i]!]!;
      const item = extractItemFromRawBlock(raw, p.itemIdx);
      if (p.key !== undefined && item.key !== p.key) {
        throw new SearchError('backend_error', `blob key mismatch at ${p.packKey}#${p.blockOff}:${p.itemIdx}`);
      }
      out[i] = item.bytes;
    }
    return out;
  }

  /**
   * Fetches a blob by `(packKey, blobKey)` using the pack's sorted hash directory (cached in memory after
   * first access). Returns `null` if `blobKey` is not present in the pack.
   */
  async get(packKey: string, blobKey: string): Promise<Uint8Array | null> {
    const dir = await this.loadDir(packKey);
    const slots = findMatchingSlots(dir, blobKey);
    if (slots.length === 0) return null;

    // Usually exactly 1 slot; if a 64-bit hash collision occurs, inspect candidate slots & verify exact key.
    // Slots are ascending, so walk them from the end: a key added twice resolves to its LAST value, like the
    // `pointers` map returned by `BlobPackWriter.commit()`.
    for (let si = slots.length - 1; si >= 0; si--) {
      const slot = slots[si]!;
      const b = Math.floor(slot / dir.blockSize);
      const itemIdx = slot - b * dir.blockSize;
      const bOff = dir.blockOffsets[b]!;
      const bLen = dir.blockOffsets[b + 1]! - bOff;
      const compressed = await this.pages.readExact(packKey, bOff, bLen);
      const raw = await this.decompress(compressed);
      const item = extractItemFromRawBlock(raw, itemIdx);
      if (item.key === blobKey) return item.bytes;
    }
    return null;
  }

  /** Same as {@link get}, decoded as UTF-8 text (`null` when missing). */
  async getText(packKey: string, blobKey: string): Promise<string | null> {
    const b = await this.get(packKey, blobKey);
    return b === null ? null : fromUtf8(b);
  }

  /** Loads and caches the pack header + directory (pinned in `PageReaderV2` LRU). */
  private async loadDir(packKey: string): Promise<ParsedPackDir> {
    const cached = this.dirCache.get(packKey);
    if (cached) {
      // Refresh LRU order
      this.dirCache.delete(packKey);
      this.dirCache.set(packKey, cached);
      return cached;
    }
    const inflight = this.dirInflight.get(packKey);
    if (inflight) return inflight;

    const promise = (async (): Promise<ParsedPackDir> => {
      const hdr = await this.pages.readExact(packKey, 0, BLOB_PACK_HEADER_SIZE);
      if (!magicEquals(hdr, 0)) {
        throw new SearchError('backend_error', `invalid blob pack magic in ${packKey}`);
      }
      const hdv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
      const version = hdv.getUint16(8, true);
      if (version !== BLOB_PACK_VERSION) {
        throw new SearchError('backend_error', `unsupported blob pack version ${version} in ${packKey}`);
      }
      const blockSize = hdv.getUint16(12, true);
      const itemCount = hdv.getUint32(16, true);
      const blockCount = hdv.getUint32(20, true);
      const indexOff = hdv.getUint32(24, true);
      const indexLen = hdv.getUint32(28, true);

      const expectedIndexLen = (blockCount + 1) * 4 + itemCount * 12;
      if (indexLen !== expectedIndexLen) {
        throw new SearchError('backend_error', `blob pack directory size mismatch in ${packKey}`);
      }

      const dirBytes = await this.pages.readExact(packKey, indexOff, indexLen);
      const ddv = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
      const blockOffsets = new Uint32Array(blockCount + 1);
      for (let b = 0; b <= blockCount; b++) {
        blockOffsets[b] = ddv.getUint32(b * 4, true);
      }
      const hashStart = (blockCount + 1) * 4;
      const hashTable = dirBytes.subarray(hashStart, hashStart + itemCount * 12);
      const hashView = new DataView(hashTable.buffer, hashTable.byteOffset, hashTable.byteLength);

      const dir: ParsedPackDir = { blockSize, itemCount, blockCount, blockOffsets, hashTable, hashView };
      this.dirCache.set(packKey, dir);
      while (this.dirCache.size > this.maxDirCache) {
        const oldest = this.dirCache.keys().next().value;
        if (oldest !== undefined) this.dirCache.delete(oldest);
      }
      return dir;
    })();

    this.dirInflight.set(packKey, promise);
    try {
      return await promise;
    } finally {
      this.dirInflight.delete(packKey);
    }
  }
}

function findMatchingSlots(dir: ParsedPackDir, key: string): number[] {
  const [h1, h2] = keyHashes(key);
  const n = dir.itemCount;
  const dv = dir.hashView;
  let lo = 0;
  let hi = n;
  // Lower bound on (h1, h2)
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const p = mid * 12;
    const mh1 = dv.getUint32(p, true);
    const mh2 = dv.getUint32(p + 4, true);
    if (mh1 < h1 || (mh1 === h1 && mh2 < h2)) lo = mid + 1;
    else hi = mid;
  }
  const slots: number[] = [];
  for (let i = lo; i < n; i++) {
    const p = i * 12;
    if (dv.getUint32(p, true) !== h1 || dv.getUint32(p + 4, true) !== h2) break;
    slots.push(dv.getUint32(p + 8, true));
  }
  return slots;
}
