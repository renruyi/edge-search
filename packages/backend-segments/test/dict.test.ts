/** Dictionary B-tree round trips and the TinyQueue heap, against brute-force references. */
import { describe, expect, it } from 'vitest';
import { DictReader, DictWriter } from '../src/dict.js';
import { memoryStore, PageReader } from '../src/index.js';
import { TinyQueue } from '../src/tinyqueue.js';

/** A deterministic PRNG (mulberry32). */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

async function buildDict(terms: string[]) {
  const chunks: Uint8Array[] = [];
  const w = new DictWriter(async (b) => void chunks.push(b.slice()));
  for (let i = 0; i < terms.length; i++) await w.add(terms[i]!, i + 1, (i % 7) + 1, i % 65536);
  const meta = await w.finish();
  const bytes = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  const store = memoryStore();
  await store.put('d', bytes);
  const pages = new PageReader(store, () => bytes.length, { pageSize: 4096, budget: 1 << 20 });
  const reader = new DictReader(pages, 'd', meta.root, bytes.length);
  await reader.warm(meta.interior);
  return { reader, meta, pages };
}

describe('dictionary', () => {
  it('looks up every term (and no other) and scans prefixes across leaves', async () => {
    const r = rng(5);
    const alphabet = 'abcdeéz\u0001';
    const set = new Set<string>();
    while (set.size < 5_000) {
      let t = 'pre';
      const n = 1 + Math.floor(r() * 12);
      for (let i = 0; i < n; i++) t += alphabet[Math.floor(r() * alphabet.length)];
      set.add(r() < 0.5 ? t.slice(3) || 'x' : t);
    }
    set.add('😀emoji');
    const terms = [...set].sort();
    const { reader, meta } = await buildDict(terms);
    expect(meta.terms).toBe(terms.length);
    expect(meta.levels).toBeGreaterThan(1);
    for (let i = 0; i < terms.length; i += 7) {
      const e = await reader.lookup(terms[i]!);
      expect(e?.term).toBe(terms[i]);
      expect(e?.df).toBe(i + 1);
      expect(e?.maxImpact).toBe(i % 65536);
    }
    for (const miss of ['', 'pre', 'zzzzzzzzzzzzzz', 'aaaa\u0000', '￿']) {
      if (!set.has(miss)) expect(await reader.lookup(miss)).toBeNull();
    }
    // posting offsets are the running sum of lengths
    const e10 = (await reader.lookup(terms[10]!))!;
    expect(e10.off).toBe(terms.slice(0, 10).reduce((a, _, i) => a + (i % 7) + 1, 0));
    expect(e10.len).toBe((10 % 7) + 1);

    for (const p of ['pre', 'prea', 'b', 'é', 'zz', '😀', 'nothing']) {
      const want = terms.filter((t) => t.startsWith(p));
      const got = await reader.prefix(p, 1e9);
      expect(
        got.entries.map((e) => e.term),
        p,
      ).toEqual(want);
      expect(got.truncated).toBe(false);
    }
    const cut = await reader.prefix('pre', 100);
    expect(cut.truncated).toBe(true);
    expect(cut.entries.map((e) => e.term)).toEqual(terms.filter((t) => t.startsWith('pre')).slice(0, 100));
  }, 30_000);

  it('an empty dictionary answers nothing', async () => {
    const { reader, meta } = await buildDict([]);
    expect(meta.terms).toBe(0);
    expect(await reader.lookup('a')).toBeNull();
    expect(await reader.prefix('', 10)).toEqual({ entries: [], truncated: false });
  });

  it('a single-leaf dictionary scans to its end', async () => {
    const { reader, meta } = await buildDict(['a', 'ab', 'abc', 'b']);
    expect(meta.levels).toBe(1);
    expect((await reader.prefix('a', 10)).entries.map((e) => e.term)).toEqual(['a', 'ab', 'abc']);
    expect((await reader.prefix('', 10)).entries.map((e) => e.term)).toEqual(['a', 'ab', 'abc', 'b']);
  });
});

describe('TinyQueue', () => {
  it('pops in comparator order with pushes, heapify and replaceTop', () => {
    const r = rng(9);
    const init = Array.from({ length: 200 }, () => Math.floor(r() * 1000));
    const q = new TinyQueue<number>([...init], (a, b) => a - b);
    const ref = [...init];
    for (let i = 0; i < 300; i++) {
      const v = Math.floor(r() * 1000);
      if (i % 3 === 0) {
        q.push(v);
        ref.push(v);
      } else if (i % 3 === 1 && q.length) {
        ref.sort((a, b) => a - b);
        expect(q.peek()).toBe(ref[0]);
        q.replaceTop(v);
        ref[0] = v;
      } else {
        ref.sort((a, b) => a - b);
        expect(q.pop()).toBe(ref.shift());
      }
      expect(q.length).toBe(ref.length);
    }
    ref.sort((a, b) => a - b);
    const out: number[] = [];
    while (q.length) out.push(q.pop()!);
    expect(out).toEqual(ref);
    expect(q.pop()).toBeUndefined();
    expect(q.peek()).toBeUndefined();
    expect(new TinyQueue<number>(undefined, (a, b) => a - b).length).toBe(0);
  });
});
