import { describe, expect, it } from 'vitest';
import {
  SearchError,
  compareValues,
  matchesFilters,
  normalizeFilters,
  resolveSchema,
  sortValue,
  type FilterCondition,
} from '../src/index.js';

const schema = resolveSchema({
  id: 'id',
  fields: { title: {} },
  filterable: ['tag', 'city'],
  sortable: ['price', 'posted', 'rank'],
});

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof SearchError ? e.code : `other:${String(e)}`;
  }
  return undefined;
};
const norm = (f: Record<string, FilterCondition | null | undefined>) => normalizeFilters(schema, f);

describe('normalizeFilters', () => {
  it('turns an array / scalar into an "all" condition and dedupes values', () => {
    expect(norm({ tag: ['a', 'a', 'b'] })).toEqual([{ field: 'tag', op: 'all', values: ['a', 'b'] }]);
    expect(norm({ tag: 'a' })).toEqual([{ field: 'tag', op: 'all', values: ['a'] }]);
    expect(norm({ tag: 7 })).toEqual([{ field: 'tag', op: 'all', values: ['7'] }]);
    expect(norm({ tag: true })).toEqual([{ field: 'tag', op: 'all', values: ['true'] }]);
  });

  it('understands any / all / not', () => {
    expect(norm({ tag: { any: ['a'] }, city: { not: ['x', 'y'] } })).toEqual([
      { field: 'tag', op: 'any', values: ['a'] },
      { field: 'city', op: 'not', values: ['x', 'y'] },
    ]);
  });

  it('drops null / undefined conditions and empty value lists ("no constraint")', () => {
    expect(norm({ tag: null, city: undefined })).toEqual([]);
    expect(norm({ tag: [], city: { any: [] } })).toEqual([]);
    expect(normalizeFilters(schema, undefined)).toEqual([]);
  });

  it('rejects unknown fields, bad operators and non-scalar values', () => {
    expect(code(() => norm({ nope: 'x' }))).toBe('not_filterable');
    expect(code(() => norm({ tag: { any: ['a'], all: ['b'] } as never }))).toBe('invalid_request');
    expect(code(() => norm({ tag: { between: [1, 2] } as never }))).toBe('invalid_request');
    expect(code(() => norm({ tag: { any: 'a' } as never }))).toBe('invalid_request');
    expect(code(() => norm({ tag: [{}] as never }))).toBe('invalid_request');
    expect(code(() => norm({ tag: [null] as never }))).toBe('invalid_request');
  });

  it('builds range conditions on sortable fields only', () => {
    expect(norm({ price: { gte: 1, lt: 10 } })).toEqual([{ field: 'price', op: 'range', gte: 1, lt: 10 }]);
    expect(norm({ posted: { gt: '2024-01-01' } })).toEqual([{ field: 'posted', op: 'range', gt: '2024-01-01' }]);
    expect(code(() => norm({ tag: { gte: 1 } }))).toBe('not_sortable');
    expect(code(() => norm({ price: { gte: Number.NaN } }))).toBe('invalid_request');
    expect(code(() => norm({ price: { lt: Number.POSITIVE_INFINITY } }))).toBe('invalid_request');
    expect(code(() => norm({ price: { gt: true } as never }))).toBe('invalid_request');
  });

  it('treats plain equality on a sortable-only field as a degenerate range, and rejects other values there', () => {
    expect(norm({ price: 5 })).toEqual([{ field: 'price', op: 'range', gte: 5, lte: 5 }]);
    expect(norm({ posted: 'x' })).toEqual([{ field: 'posted', op: 'range', gte: 'x', lte: 'x' }]);
    expect(code(() => norm({ price: [5] }))).toBe('not_filterable');
    expect(code(() => norm({ price: true }))).toBe('not_filterable');
  });
});

describe('compareValues / sortValue', () => {
  it('orders numbers before strings and nullish last', () => {
    const vals = ['b', 3, null, 'a', 1, undefined, 10];
    expect([...vals].sort(compareValues)).toEqual([1, 3, 10, 'a', 'b', null, undefined]);
    expect(compareValues(null, undefined)).toBe(0);
    expect(compareValues('a', 'a')).toBe(0);
  });

  it('is a consistent total preorder (antisymmetry, transitivity) over mixed values', () => {
    const vals: unknown[] = [0, -1, 2.5, 'a', 'B', '', null, undefined, '10', 10];
    for (const a of vals)
      for (const b of vals) {
        expect(Math.sign(compareValues(a, b))).toBe(-Math.sign(compareValues(b, a)) || 0);
        for (const c of vals)
          if (compareValues(a, b) <= 0 && compareValues(b, c) <= 0) expect(compareValues(a, c)).toBeLessThanOrEqual(0);
      }
  });

  it('sortValue keeps numbers and strings, maps booleans, takes the first array item, nulls the rest', () => {
    expect(sortValue(3)).toBe(3);
    expect(sortValue('s')).toBe('s');
    expect(sortValue(true)).toBe(1);
    expect(sortValue(false)).toBe(0);
    expect(sortValue([4, 5])).toBe(4);
    expect(sortValue([])).toBeNull();
    expect(sortValue(Number.NaN)).toBeNull();
    expect(sortValue(Number.POSITIVE_INFINITY)).toBeNull();
    expect(sortValue({})).toBeNull();
    expect(sortValue(undefined)).toBeNull();
  });
});

describe('matchesFilters', () => {
  const m = (doc: Record<string, unknown>, f: Record<string, FilterCondition>) =>
    matchesFilters({ id: '1', ...doc }, norm(f));

  it('all / any / not over array and scalar fields', () => {
    expect(m({ tag: ['a', 'b'] }, { tag: ['a', 'b'] })).toBe(true);
    expect(m({ tag: ['a'] }, { tag: ['a', 'b'] })).toBe(false);
    expect(m({ tag: ['a'] }, { tag: { any: ['x', 'a'] } })).toBe(true);
    expect(m({ tag: ['a'] }, { tag: { any: ['x'] } })).toBe(false);
    expect(m({ tag: ['a'] }, { tag: { not: ['a'] } })).toBe(false);
    expect(m({ tag: 'z' }, { tag: { not: ['a'] } })).toBe(true);
    expect(m({}, { tag: { not: ['a'] } })).toBe(true);
    expect(m({}, { tag: ['a'] })).toBe(false);
  });

  it('matches numbers and booleans by their string form', () => {
    expect(m({ tag: 5 }, { tag: 5 })).toBe(true);
    expect(m({ tag: false }, { tag: { any: [false] } })).toBe(true);
  });

  it('range bounds are inclusive / exclusive as named, and a missing value never matches', () => {
    const f = { price: { gt: 1, lte: 5 } };
    expect([0, 1, 2, 5, 6].map((price) => m({ price }, f))).toEqual([false, false, true, true, false]);
    expect(m({}, f)).toBe(false);
    expect(m({ price: null }, f)).toBe(false);
    expect(m({ price: [3, 99] }, f)).toBe(true);
    expect(m({ price: true }, { price: { gte: 1 } })).toBe(true);
  });

  it('compares string values by code unit and mixed types as strings', () => {
    expect(m({ posted: '2024-05-01' }, { posted: { gte: '2024-01-01', lt: '2025-01-01' } })).toBe(true);
    expect(m({ posted: '2023-12-31' }, { posted: { gte: '2024-01-01' } })).toBe(false);
    expect(m({ posted: 'b' }, { posted: { gt: 5 } })).toBe(true);
  });

  it('degenerate equality range matches only equal values', () => {
    expect([4, 5, 6].map((price) => m({ price }, { price: 5 }))).toEqual([false, true, false]);
  });

  it('combines conditions with AND, and no conditions match everything', () => {
    expect(m({ tag: ['a'], price: 2 }, { tag: ['a'], price: { lt: 3 } })).toBe(true);
    expect(m({ tag: ['a'], price: 9 }, { tag: ['a'], price: { lt: 3 } })).toBe(false);
    expect(matchesFilters({ id: '1' }, [])).toBe(true);
  });
});
