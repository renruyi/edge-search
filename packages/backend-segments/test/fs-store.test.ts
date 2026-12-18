import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fileSpill, fsStore } from '../node/index.js';
import type { SegmentStore } from '../src/index.js';

const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), 'es-seg-fs-'));
  dirs.push(d);
  return d;
};
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const keys = async (s: SegmentStore, prefix: string) => {
  const out: string[] = [];
  for await (const o of s.list(prefix)) out.push(o.key);
  return out;
};
const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 5 + 3) & 255);

describe('fsStore', () => {
  it('implements the store contract on a directory', async () => {
    const st = fsStore(join(await tmp(), 'root'));
    await st.put('ix/seg/a/post', bytes(100));
    expect(await st.read('ix/seg/a/post', 10, 20)).toEqual(bytes(100).slice(10, 30));
    expect(await st.read('ix/seg/a/post', 90, 20)).toEqual(bytes(100).slice(90)); // short at the end
    await expect(st.read('ix/missing', 0, 1)).rejects.toMatchObject({ code: 'backend_error' });
    await expect(st.getSmall('ix/seg/a/post', 99)).rejects.toMatchObject({ code: 'too_large' });
    expect(await st.getSmall('ix/missing', 99)).toBeNull();
    await expect(st.put('ix/../../escape', 'x')).rejects.toMatchObject({ code: 'invalid_request' });

    expect(await st.putIf('ix/CURRENT', 'a', 'nope')).toBe(false);
    expect(await st.putIf('ix/CURRENT', 'a', null)).toBe(true);
    expect(await st.putIf('ix/CURRENT', 'b', null)).toBe(false);
    const e = (await st.getSmall('ix/CURRENT', 10))!.etag;
    expect(await st.putIf('ix/CURRENT', 'b', e)).toBe(true);

    await st.put('ix/seg/b/dict', 'x');
    await st.put('other/k', 'x');
    expect(await keys(st, 'ix/seg/')).toEqual(['ix/seg/a/post', 'ix/seg/b/dict']);
    expect(await keys(fsStore(join(await tmp(), 'never-created')), '')).toEqual([]);
    await st.delete(['ix/seg/b/dict', 'ix/not-there']);
    expect(await keys(st, 'ix/seg/')).toEqual(['ix/seg/a/post']);
  });

  it('streams writers; abort leaves no object', async () => {
    const st = fsStore(await tmp());
    const w = await st.writer('ix/seg/c/post');
    const big = new Uint8Array(3 << 20).fill(7); // more than the stream buffer: exercises back-pressure
    await w.write(big);
    await w.write(bytes(10));
    expect(await w.close()).toBe(big.length + 10);
    expect(await st.read('ix/seg/c/post', big.length, 10)).toEqual(bytes(10));
    const ab = await st.writer('ix/seg/d/post');
    await ab.write(bytes(10));
    await ab.abort();
    expect(await keys(st, 'ix/seg/d')).toEqual([]);
  });

  it('a writer that cannot open its file rejects instead of crashing the process', async () => {
    const root = await tmp();
    await mkdir(join(root, 'ix', 'taken'), { recursive: true }); // a directory where the object should go
    const st = fsStore(root);
    const w = await st.writer('ix/taken');
    const run = async () => {
      await w.write(bytes(10));
      await new Promise((r) => setTimeout(r, 20)); // let the open fail
      await w.write(bytes(10));
      return w.close();
    };
    await expect(run()).rejects.toThrow(/EISDIR/);
  });
});

describe('fileSpill', () => {
  it('writes runs to files and reads them back in order', async () => {
    const dir = join(await tmp(), 'spill');
    const sp = fileSpill(dir);
    const w = await sp.create();
    await w.write(bytes(5));
    await w.write(new Uint8Array(2 << 20).fill(1));
    const run = await w.close();
    const chunks: Uint8Array[] = [];
    for await (const c of run.read()) chunks.push(c);
    const all = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.length;
    }
    expect(all.length).toBe(5 + (2 << 20));
    expect(all.subarray(0, 5)).toEqual(bytes(5));
    await run.remove();
    const again: Uint8Array[] = [];
    await expect(
      (async () => {
        for await (const c of run.read()) again.push(c);
      })(),
    ).rejects.toThrow(/ENOENT/);
  });
});
