/** Round-trip and corruption tests for compressed blob packs (`EBPK1`). */
import { describe, expect, it } from 'vitest';
import {
  BLOB_PACK_HEADER_SIZE,
  BlobPackReader,
  BlobPackWriter,
  decodeBlobPointer,
  encodeBlobPointer,
} from '../src/v2/blob-pack.js';
import { memoryStoreV2, PageReaderV2, type SegmentStoreV2 } from '../src/v2/store.js';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBytes(r: () => number, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = r() < 0.5 ? 97 + (i % 7) : Math.floor(r() * 256);
  return out;
}

const reader = (store: SegmentStoreV2) => new BlobPackReader(new PageReaderV2(store));

describe('blob pack round trip', () => {
  for (const [count, blockSize] of [
    [1, 64],
    [63, 64],
    [64, 64],
    [65, 64],
    [200, 1],
    [300, 1024],
  ] as const) {
    it(`${count} blobs, blockSize ${blockSize}: pointers, encoded pointers, batch reads and key lookup`, async () => {
      const r = rng(count * 7 + blockSize);
      const store = memoryStoreV2();
      const w = new BlobPackWriter(store, { blockSize });
      const blobs = new Map<string, Uint8Array>();
      for (let i = 0; i < count; i++) {
        const key = i % 3 === 0 ? `ключ/${i}` : `k/${i}/${'x'.repeat(i % 5)}`;
        const val = randomBytes(r, i % 11 === 0 ? 0 : Math.floor(r() * 2000));
        blobs.set(key, val);
        w.add(key, val);
      }
      expect(w.size).toBe(count);
      const res = await w.commit();
      expect(w.size).toBe(0);
      expect(res.itemCount).toBe(count);
      expect(res.blockCount).toBe(Math.ceil(count / blockSize));
      const rd = reader(store);
      const keys = [...blobs.keys()];
      // Spot-check single reads (each one inflates a whole block); the batch read below covers every key.
      for (const k of keys.filter((_, i) => i % Math.ceil(count / 40) === 0 || i === count - 1)) {
        const ptr = res.pointers.get(k)!;
        expect(await rd.getByPointer(ptr)).toEqual(blobs.get(k));
        expect(await rd.getByPointer(encodeBlobPointer(ptr))).toEqual(blobs.get(k));
        expect(await rd.get(res.packKey, k)).toEqual(blobs.get(k));
      }
      const many = await rd.getManyByPointer(keys.map((k) => res.pointers.get(k)!));
      expect(many).toEqual(keys.map((k) => blobs.get(k)));
      expect(await rd.getManyByPointer([])).toEqual([]);
      expect(await rd.get(res.packKey, 'missing')).toBeNull();
    });
  }

  it('string blobs round-trip as UTF-8 text', async () => {
    const store = memoryStoreV2();
    const w = new BlobPackWriter(store, { packKey: 'fixed.bpk' });
    w.add('a', 'héllo 世界');
    const res = await w.commit();
    expect(res.packKey).toBe('fixed.bpk');
    const rd = reader(store);
    expect(await rd.getText('fixed.bpk', 'a')).toBe('héllo 世界');
    expect(await rd.getTextByPointer(res.pointers.get('a')!)).toBe('héllo 世界');
  });

  it('a key added twice resolves to the last value via pointers and key lookup alike', async () => {
    const store = memoryStoreV2();
    const w = new BlobPackWriter(store, { blockSize: 2 });
    w.add('dup', 'first');
    w.add('other', 'x');
    w.add('dup', 'second');
    const res = await w.commit();
    const rd = reader(store);
    expect(await rd.getTextByPointer(res.pointers.get('dup')!)).toBe('second');
    expect(await rd.getText(res.packKey, 'dup')).toBe('second');
  });

  it('rejects empty commits and oversized keys', async () => {
    const store = memoryStoreV2();
    await expect(new BlobPackWriter(store).commit()).rejects.toThrow(/empty/);
    const w = new BlobPackWriter(store);
    w.add('k'.repeat(70_000), 'v');
    await expect(w.commit()).rejects.toThrow(/65535/);
  });
});

describe('blob pointers', () => {
  it('round-trips through the string form (pack keys may contain #)', () => {
    const p = { packKey: 'a#b/c.bpk', blockOff: 32, blockLen: 10, itemIdx: 3 };
    expect(decodeBlobPointer(encodeBlobPointer(p))).toEqual(p);
  });

  it('rejects malformed pointers', () => {
    for (const bad of [
      'no-hash',
      '#32:10:0',
      'a.bpk#32:10',
      'a.bpk#32:10:0:1',
      'a.bpk#0:10:0',
      'a.bpk#32:0:0',
      'a.bpk#32:10:-1',
      'a.bpk#32.5:10:0',
      'a.bpk#32:10:',
      'a.bpk#32::0',
      'a.bpk#0x20:10:0',
      'a.bpk#32:1e1:0',
      'a.bpk# 32:10:0',
    ]) {
      expect(decodeBlobPointer(bad), bad).toBeNull();
    }
  });

  it('readers reject malformed pointers and key mismatches', async () => {
    const store = memoryStoreV2();
    const w = new BlobPackWriter(store);
    w.add('a', 'A');
    w.add('b', 'B');
    const res = await w.commit();
    const rd = reader(store);
    await expect(rd.getByPointer('garbage')).rejects.toThrow(/malformed/);
    await expect(rd.getManyByPointer(['garbage'])).rejects.toThrow(/malformed/);
    const pa = res.pointers.get('a')!;
    await expect(rd.getByPointer({ ...pa, key: 'b' })).rejects.toThrow(/mismatch/);
    await expect(rd.getManyByPointer([{ ...pa, key: 'b' }])).rejects.toThrow(/mismatch/);
    await expect(rd.getByPointer({ ...pa, itemIdx: 9 })).rejects.toThrow(/out of range/);
  });
});

describe('corrupted packs', () => {
  async function packBytes(): Promise<{ bytes: Uint8Array; key: string }> {
    const w = new BlobPackWriter(memoryStoreV2());
    for (let i = 0; i < 5; i++) w.add(`k${i}`, `v${i}`);
    const res = await w.commit();
    return { bytes: res.bytes, key: res.packKey };
  }

  async function readCorrupt(mutate: (b: Uint8Array) => void) {
    const { bytes } = await packBytes();
    const copy = bytes.slice();
    mutate(copy);
    const store = memoryStoreV2();
    await store.put('p.bpk', copy);
    return reader(store).get('p.bpk', 'k1');
  }

  it('bad magic', async () => {
    await expect(readCorrupt((b) => (b[0] = 0))).rejects.toThrow(/magic/);
  });
  it('unsupported version', async () => {
    await expect(readCorrupt((b) => (b[8] = 9))).rejects.toThrow(/version/);
  });
  it('directory size mismatch', async () => {
    await expect(readCorrupt((b) => (b[28] = (b[28]! + 1) & 0xff))).rejects.toThrow(/directory/);
  });
  it('header size constant matches the encoded header', async () => {
    const { bytes } = await packBytes();
    const dv = new DataView(bytes.buffer, bytes.byteOffset);
    expect(dv.getUint32(BLOB_PACK_HEADER_SIZE - 8, true)).toBeGreaterThanOrEqual(BLOB_PACK_HEADER_SIZE);
  });
});
