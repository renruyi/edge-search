import { describe, expect, it } from 'vitest';
import { compareMerged, mergeFacets, mergeSorted, reciprocalRankFusion, scaleFacets, topValues } from '../src/index.js';
import type { SourcedHit } from '../src/index.js';

const hit = (id: string, source: number, rank: number, score = 0, sortValues?: unknown[]): SourcedHit => ({
  id,
  score,
  source,
  rank,
  doc: { id },
  ...(sortValues ? { sortValues } : {}),
});

/** Small deterministic generator so the property-style tests are reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

describe('mergeSorted', () => {
  it('equals sorting the concatenation, for any offset and limit (property)', () => {
    const rand = rng(7);
    for (let round = 0; round < 60; round++) {
      const lists = Array.from({ length: 1 + Math.floor(rand() * 5) }, () =>
        Array.from({ length: Math.floor(rand() * 8) }, () => Math.floor(rand() * 20)).sort((a, b) => a - b),
      );
      const all = lists.flat().sort((a, b) => a - b);
      const offset = Math.floor(rand() * 6);
      const limit = 1 + Math.floor(rand() * 10);
      expect(mergeSorted(lists, (a, b) => a - b, offset, limit)).toEqual(all.slice(offset, offset + limit));
    }
  });

  it('handles no lists, empty lists and an offset past the end', () => {
    const cmp = (a: number, b: number) => a - b;
    expect(mergeSorted([], cmp, 0, 5)).toEqual([]);
    expect(mergeSorted([[], []], cmp, 0, 5)).toEqual([]);
    expect(mergeSorted([[1, 2]], cmp, 5, 5)).toEqual([]);
  });

  it('is stable towards earlier lists on ties', () => {
    const lists = [
      [{ k: 1, from: 'a' }],
      [
        { k: 1, from: 'b' },
        { k: 2, from: 'b' },
      ],
    ];
    expect(mergeSorted(lists, (x, y) => x.k - y.k, 0, 10).map((x) => x.from)).toEqual(['a', 'b', 'b']);
  });

  it('returns nothing for a limit of 0', () => {
    expect(mergeSorted([[1, 2, 3]], (a, b) => a - b, 0, 0)).toEqual([]);
  });
});

describe('compareMerged', () => {
  it('orders by score desc, then source, then rank when there is no sort', () => {
    const cmp = compareMerged([]);
    const hits = [hit('d', 1, 0, 1), hit('c', 0, 1, 1), hit('b', 0, 0, 1), hit('a', 1, 1, 5)];
    expect(hits.sort(cmp).map((h) => h.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('orders by sort keys in the requested direction, nulls last either way, ties by source', () => {
    const asc = compareMerged([{ field: 'n', dir: 'asc' }]);
    const desc = compareMerged([{ field: 'n', dir: 'desc' }]);
    const hits = [hit('null', 0, 0, 0, [null]), hit('two', 1, 0, 0, [2]), hit('one', 0, 1, 0, [1]), hit('x', 2, 0, 0)];
    expect([...hits].sort(asc).map((h) => h.id)).toEqual(['one', 'two', 'null', 'x']);
    expect([...hits].sort(desc).map((h) => h.id)).toEqual(['two', 'one', 'null', 'x']);
  });

  it('falls through to the next sort key on equal values', () => {
    const cmp = compareMerged([
      { field: 'a', dir: 'asc' },
      { field: 'b', dir: 'desc' },
    ]);
    const hits = [hit('p', 0, 0, 0, [1, 1]), hit('q', 0, 1, 0, [1, 9]), hit('r', 0, 2, 0, [0, 0])];
    expect(hits.sort(cmp).map((h) => h.id)).toEqual(['r', 'q', 'p']);
  });
});

describe('reciprocalRankFusion', () => {
  it('sums 1 / (k + rank) over lists and breaks ties by id', () => {
    const r = reciprocalRankFusion([['a', 'b'], ['b', 'a'], ['c']], 60);
    expect(r.map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(r[0]!.score).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(r[2]!.score).toBeCloseTo(1 / 61, 12);
  });

  it('is empty without lists and honours a custom k', () => {
    expect(reciprocalRankFusion([])).toEqual([]);
    expect(reciprocalRankFusion([['x']], 0)[0]!.score).toBe(1);
  });

  it('ranks an id found by every list above ids found by one list at the same rank', () => {
    const r = reciprocalRankFusion([['both', 'x'], ['both', 'y'], ['z']]);
    expect(r[0]!.id).toBe('both');
  });
});

describe('facet helpers', () => {
  it('topValues drops zero counts, orders by count then value, and clamps the limit', () => {
    const counts: Array<[string, number]> = [
      ['b', 2],
      ['a', 2],
      ['z', 0],
      ['c', 5],
    ];
    expect(Object.entries(topValues(counts, 10))).toEqual([
      ['c', 5],
      ['a', 2],
      ['b', 2],
    ]);
    expect(Object.keys(topValues(counts, 2))).toEqual(['c', 'a']);
    expect(topValues(counts, 0)).toEqual({});
    expect(topValues(counts, -3)).toEqual({});
  });

  it('mergeFacets sums per value across parts and keeps the top values per field', () => {
    const merged = mergeFacets(
      [{ color: { red: 2, blue: 1 }, size: { s: 1 } }, { color: { red: 1, green: 5 } }, {}],
      2,
    );
    expect(Object.entries(merged.color!)).toEqual([
      ['green', 5],
      ['red', 3],
    ]);
    expect(merged.size).toEqual({ s: 1 });
    expect(mergeFacets([], 5)).toEqual({});
  });

  it('scaleFacets keeps counts of 1 or more and returns the input for factor 1', () => {
    const f = { c: { a: 1, b: 10 } };
    expect(scaleFacets(f, 1)).toBe(f);
    expect(scaleFacets(f, 0.01)).toEqual({ c: { a: 1, b: 1 } });
    expect(scaleFacets(f, 2.5)).toEqual({ c: { a: 3, b: 25 } });
  });
});
