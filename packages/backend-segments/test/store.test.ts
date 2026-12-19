import { describe, expect, it } from 'vitest';
import { countingStore, memoryStore, r2Store, type R2Like, type SegmentStore } from '../src/index.js';

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);
const keys = async (s: SegmentStore, prefix: string) => {
  const out: string[] = [];
  for await (const o of s.list(prefix)) out.push(o.key);
  return out;
};

/** An R2-like bucket in memory, with paged listings and `onlyIf` handling like the binding. */
function fakeR2() {
  const objects = new Map<string, { bytes: Uint8Array; etag: string; uploaded: Date }>();
  const calls = { get: 0, head: 0, deleteBatches: [] as number[], mpu: [] as string[] };
  let seq = 0;
  const toBytes = (v: ArrayBuffer | ArrayBufferView | string) =>
    typeof v === 'string'
      ? new TextEncoder().encode(v)
      : v instanceof ArrayBuffer
        ? new Uint8Array(v.slice(0))
        : new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  const bucket: R2Like = {
    async get(key, o) {
      calls.get++;
      const x = objects.get(key);
      if (!x) return null;
      const b = o?.range ? x.bytes.slice(o.range.offset, o.range.offset + o.range.length) : x.bytes.slice();
      return { etag: x.etag, size: x.bytes.length, arrayBuffer: async () => b.buffer };
    },
    async head(key) {
      calls.head++;
      const x = objects.get(key);
      return x ? { etag: x.etag, size: x.bytes.length } : null;
    },
    async put(key, value, o) {
      const cur = objects.get(key);
      const onlyIf = o?.onlyIf as Headers | { etagMatches: string } | undefined;
      if (
        onlyIf instanceof Headers
          ? onlyIf.get('if-none-match') === '*' && cur
          : onlyIf && cur?.etag !== onlyIf.etagMatches
      )
        return null;
      objects.set(key, { bytes: toBytes(value), etag: `e${++seq}`, uploaded: new Date(1000 * seq) });
      return {};
    },
    async delete(k) {
      const ks = Array.isArray(k) ? k : [k];
      calls.deleteBatches.push(ks.length);
      for (const x of ks) objects.delete(x);
    },
    async list(o) {
      const all = [...objects.keys()].filter((k) => k.startsWith(o?.prefix ?? '')).sort();
      const from = Number(o?.cursor ?? 0);
      const page = all.slice(from, from + 2);
      return {
        objects: page.map((key) => ({
          key,
          size: objects.get(key)!.bytes.length,
          uploaded: objects.get(key)!.uploaded,
        })),
        truncated: from + 2 < all.length,
        cursor: String(from + 2),
      };
    },
    async createMultipartUpload(key) {
      calls.mpu.push(`create ${key}`);
      const parts: Uint8Array[] = [];
      return {
        async uploadPart(n, v) {
          parts[n - 1] = toBytes(v);
          return { partNumber: n, etag: `p${n}` };
        },
        async complete() {
          calls.mpu.push(`complete ${key}`);
          const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
          let at = 0;
          for (const p of parts) {
            out.set(p, at);
            at += p.length;
          }
          await bucket.put(key, out);
        },
        async abort() {
          calls.mpu.push(`abort ${key}`);
        },
      };
    },
  };
  return { bucket, objects, calls };
}

describe('r2Store', () => {
  it('cuts multipart parts at exactly partSize (R2 rejects unequal non-trailing parts)', async () => {
    const parts: number[] = [];
    let put = 0;
    const bucket = {
      createMultipartUpload: async () => ({
        uploadPart: async (n: number, v: ArrayBufferView) => {
          parts.push(v.byteLength);
          return { partNumber: n, etag: `e${n}` };
        },
        complete: async () => undefined,
        abort: async () => undefined,
      }),
      put: async () => {
        put++;
        return {};
      },
    } as unknown as R2Like;
    const w = await r2Store(bucket, { partSize: 5 << 20 }).writer('k');
    for (let i = 0; i < 37; i++) await w.write(new Uint8Array(700_001));
    expect(await w.close()).toBe(37 * 700_001);
    expect(parts.slice(0, -1).every((p) => p === 5 << 20)).toBe(true);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(37 * 700_001);
    const small = await r2Store(bucket).writer('s');
    await small.write(new Uint8Array(10));
    await small.close();
    expect(put).toBe(1);
  });

  it('multipart content round-trips byte for byte; abort cancels the upload', async () => {
    const { bucket, objects, calls } = fakeR2();
    const st = r2Store(bucket, { partSize: 1 }); // clamped to the 5 MiB R2 minimum
    const w = await st.writer('big');
    const chunk = (n: number, v: number) => {
      const c = new Uint8Array(n).fill(v);
      c[0] = 255 - v; // mark chunk starts so a shifted copy would show
      return c;
    };
    const chunks = [chunk(3 << 20, 1), chunk(4 << 20, 2), chunk(1 << 20, 3)];
    for (const c of chunks) await w.write(c);
    expect(await w.close()).toBe(8 << 20);
    const got = objects.get('big')!.bytes;
    expect(got.length).toBe(8 << 20);
    expect([got[0], got[(3 << 20) - 1], got[3 << 20], got[(7 << 20) - 1], got[7 << 20], got[(8 << 20) - 1]]).toEqual([
      254, 1, 253, 2, 252, 3,
    ]);

    const a = await st.writer('gone');
    await a.write(new Uint8Array(6 << 20));
    await a.abort();
    expect(calls.mpu).toContain('abort gone');
    expect(objects.has('gone')).toBe(false);
    const quiet = await st.writer('never');
    await quiet.write(bytes(10));
    await quiet.abort(); // nothing uploaded: nothing to abort
    expect(calls.mpu.filter((c) => c.endsWith('never'))).toEqual([]);
  });

  it('reads ranges, small objects, conditional puts, paged listings and batched deletes', async () => {
    const { bucket, calls } = fakeR2();
    const st = r2Store(bucket);
    await st.put('ix/a', bytes(100));
    expect(await st.read('ix/a', 10, 5)).toEqual(bytes(100).slice(10, 15));
    const before = calls.get;
    expect(await st.read('ix/a', 10, 0)).toEqual(new Uint8Array(0));
    expect(calls.get).toBe(before); // empty reads never reach R2
    await expect(st.read('ix/none', 0, 1)).rejects.toMatchObject({ code: 'backend_error' });

    expect((await st.getSmall('ix/a', 100))!.bytes).toEqual(bytes(100));
    await expect(st.getSmall('ix/a', 99)).rejects.toMatchObject({ code: 'too_large' });
    expect(await st.getSmall('ix/none', 99)).toBeNull();

    expect(await st.putIf('ix/CURRENT', 'x', null)).toBe(true);
    expect(await st.putIf('ix/CURRENT', 'y', null)).toBe(false);
    const etag = (await st.getSmall('ix/CURRENT', 10))!.etag;
    expect(await st.putIf('ix/CURRENT', 'y', 'wrong')).toBe(false);
    expect(await st.putIf('ix/CURRENT', 'y', etag)).toBe(true);

    const many = Array.from({ length: 2500 }, (_, i) => `ix/d/${String(i).padStart(4, '0')}`);
    for (const k of many.slice(0, 5)) await st.put(k, 'v');
    expect(await keys(st, 'ix/d/')).toEqual(many.slice(0, 5)); // three bucket pages
    const listed = [];
    for await (const o of st.list('ix/a')) listed.push(o);
    expect(listed).toEqual([{ key: 'ix/a', size: 100, uploaded: expect.any(Number) }]);
    await st.delete(many);
    expect(calls.deleteBatches).toEqual([1000, 1000, 500]);
    expect(await keys(st, 'ix/d/')).toEqual([]);
  });
});

describe('memoryStore', () => {
  it('implements the store contract', async () => {
    const st = memoryStore();
    const data = bytes(50);
    await st.put('b/2', data);
    data[0] = 99; // the store keeps a copy
    expect((await st.read('b/2', 0, 3))[0]).toBe(bytes(50)[0]);
    expect(await st.read('b/2', 45, 10)).toEqual(bytes(50).slice(45)); // short at the end
    await expect(st.read('b/none', 0, 1)).rejects.toMatchObject({ code: 'backend_error' });
    await expect(st.getSmall('b/2', 49)).rejects.toMatchObject({ code: 'too_large' });
    expect(await st.getSmall('b/none', 49)).toBeNull();

    expect(await st.putIf('p', 'a', 'e-nope')).toBe(false);
    expect(await st.putIf('p', 'a', null)).toBe(true);
    const e = (await st.getSmall('p', 9))!.etag;
    expect(await st.putIf('p', 'b', null)).toBe(false);
    expect(await st.putIf('p', 'b', e)).toBe(true);
    expect((await st.getSmall('p', 9))!.etag).not.toBe(e);

    await st.put('b/1', 'x');
    await st.put('a/1', 'x');
    expect(await keys(st, 'b/')).toEqual(['b/1', 'b/2']);
    await st.delete(['b/1', 'missing']);
    expect(await keys(st, '')).toEqual(['a/1', 'b/2', 'p']);

    const w = await st.writer('w');
    await w.write(bytes(3));
    await w.write(bytes(4, 2));
    expect(await w.close()).toBe(7);
    expect(st.objects.get('w')!.bytes).toEqual(Uint8Array.from([...bytes(3), ...bytes(4, 2)]));
    const ab = await st.writer('ab');
    await ab.write(bytes(3));
    await ab.abort();
    expect(st.objects.has('ab')).toBe(false);
  });

  it('maxRead rejects reads above the limit (proves reads stay ranged)', async () => {
    const st = memoryStore({ maxRead: 8 });
    await st.put('k', bytes(20));
    expect(await st.read('k', 0, 8)).toHaveLength(8);
    await expect(st.read('k', 0, 9)).rejects.toThrow(/exceeds maxRead/);
  });
});

describe('countingStore', () => {
  it('counts reads, writes and bytes of the wrapped store', async () => {
    const inner = memoryStore();
    const st = countingStore(inner);
    await st.put('a', bytes(100));
    await st.put('s', 'héllo'); // 6 UTF-8 bytes
    expect(await st.putIf('p', 'x', null)).toBe(true);
    await st.read('a', 0, 10);
    await st.read('a', 0, 40);
    await st.getSmall('s', 10);
    await st.getSmall('none', 10);
    for await (const _ of st.list('')) void _;
    const w = await st.writer('w');
    await w.write(bytes(7));
    await w.write(bytes(5));
    expect(await w.close()).toBe(12);
    const ab = await st.writer('x');
    await ab.abort();
    await st.delete(['a']);
    expect(inner.objects.has('a')).toBe(false);
    expect(st.stats).toEqual({
      reads: 4,
      bytesRead: 10 + 40 + 6,
      writes: 2 + 1 + 1 + 2,
      bytesWritten: 100 + 6 + 12,
      maxRead: 40,
    });
  });
});
