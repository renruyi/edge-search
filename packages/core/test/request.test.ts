import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMIT,
  MAX_COLLAPSE_DEPTH,
  MAX_LIMIT,
  SearchError,
  checkCollapse,
  checkFacets,
  checkSort,
  collapseValue,
  disjunctiveFields,
  normalizeFilters,
  paging,
  resolveSchema,
  withoutField,
} from '../src/index.js';

const schema = resolveSchema({
  id: 'id',
  fields: { title: {} },
  filterable: ['tag', 'city'],
  facets: ['tag', 'city'],
  sortable: ['price'],
  stored: ['title', 'tag'],
});

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof SearchError ? e.code : `other:${String(e)}`;
  }
  return undefined;
};

describe('paging', () => {
  it('uses defaults and derives the offset', () => {
    expect(paging({})).toEqual({ limit: DEFAULT_LIMIT, page: 1, offset: 0 });
    expect(paging({ limit: 10, page: 3 })).toEqual({ limit: 10, page: 3, offset: 20 });
  });

  it('clamps out-of-range and non-finite values', () => {
    expect(paging({ limit: 5000 }).limit).toBe(MAX_LIMIT);
    expect(paging({ limit: -4 }).limit).toBe(1);
    expect(paging({ limit: Number.NaN }).limit).toBe(DEFAULT_LIMIT);
    expect(paging({ limit: 7.9 }).limit).toBe(7);
    expect(paging({ page: 0 }).page).toBe(1);
    expect(paging({ page: -3 }).page).toBe(1);
    expect(paging({ page: Number.NaN }).page).toBe(1);
    expect(paging({ page: 2.7, limit: 10 }).offset).toBe(10);
  });
});

describe('checkSort', () => {
  it('defaults the direction and validates fields', () => {
    expect(checkSort(schema, [{ field: 'price' }, { field: 'price', dir: 'desc' }])).toEqual([
      { field: 'price', dir: 'asc' },
      { field: 'price', dir: 'desc' },
    ]);
    expect(checkSort(schema, undefined)).toEqual([]);
    expect(code(() => checkSort(schema, [{ field: 'tag' }]))).toBe('not_sortable');
    expect(code(() => checkSort(schema, [{ field: 'price', dir: 'up' as never }]))).toBe('invalid_request');
    expect(code(() => checkSort(schema, [null as never]))).toBe('invalid_request');
    expect(code(() => checkSort(schema, [{ field: 5 as never }]))).toBe('invalid_request');
  });

  it('allows _distance only with a near filter', () => {
    expect(code(() => checkSort(schema, [{ field: '_distance' }]))).toBe('not_sortable');
    expect(checkSort(schema, [{ field: '_distance' }], { lat: 1, lng: 2 })).toEqual([
      { field: '_distance', dir: 'asc' },
    ]);
  });
});

describe('checkFacets', () => {
  it('dedupes and validates', () => {
    expect(checkFacets(schema, ['tag', 'tag', 'city'])).toEqual(['tag', 'city']);
    expect(checkFacets(schema, undefined)).toEqual([]);
    expect(code(() => checkFacets(schema, ['price']))).toBe('not_facetable');
  });
});

describe('disjunctiveFields', () => {
  const filters = normalizeFilters(schema, { tag: ['a'] });
  it('is empty without the option and picks fields that carry their own filter', () => {
    expect(disjunctiveFields({}, ['tag', 'city'], filters)).toEqual([]);
    expect(disjunctiveFields({ disjunctiveFacets: true }, ['tag', 'city'], filters)).toEqual(['tag']);
    expect(disjunctiveFields({ disjunctiveFacets: ['city'] }, ['tag', 'city'], filters)).toEqual([]);
    expect(disjunctiveFields({ disjunctiveFacets: ['tag'] }, ['tag', 'city'], filters)).toEqual(['tag']);
  });

  it('rejects malformed values and fields missing from facets', () => {
    expect(code(() => disjunctiveFields({ disjunctiveFacets: 'tag' as never }, ['tag'], filters))).toBe(
      'invalid_request',
    );
    expect(code(() => disjunctiveFields({ disjunctiveFacets: ['city'] }, ['tag'], filters))).toBe('invalid_request');
  });

  it('withoutField removes only that field', () => {
    const f = normalizeFilters(schema, { tag: ['a'], city: ['x'] });
    expect(withoutField(f, 'tag').map((x) => x.field)).toEqual(['city']);
  });
});

describe('checkCollapse', () => {
  it('returns null without collapse and normalizes the field / depth', () => {
    expect(checkCollapse(schema, {})).toBeNull();
    expect(checkCollapse(schema, { collapse: null as never })).toBeNull();
    expect(checkCollapse(schema, { collapse: { field: 'tag' } })).toEqual({ field: 'tag' });
    expect(checkCollapse(schema, { collapse: { field: 'tag', depth: 3 } })).toEqual({ field: 'tag', depth: 3 });
  });

  it('validates depth bounds, field kind and stored-ness', () => {
    for (const depth of [0, -1, 1.5, MAX_COLLAPSE_DEPTH + 1, Number.NaN])
      expect(code(() => checkCollapse(schema, { collapse: { field: 'tag', depth } }))).toBe('invalid_request');
    expect(checkCollapse(schema, { collapse: { field: 'tag', depth: MAX_COLLAPSE_DEPTH } })).not.toBeNull();
    expect(code(() => checkCollapse(schema, { collapse: { field: 'price' } }))).toBe('not_filterable');
    expect(code(() => checkCollapse(schema, { collapse: {} as never }))).toBe('invalid_request');
    expect(code(() => checkCollapse(schema, { collapse: 'tag' as never }))).toBe('invalid_request');
    // `city` is filterable and a facet but not stored: facets are kept anyway, so it is allowed.
    expect(checkCollapse(schema, { collapse: { field: 'city' } })).toEqual({ field: 'city' });
    const noFacet = resolveSchema({ id: 'id', fields: { t: {} }, filterable: ['f'], stored: ['t'] });
    expect(code(() => checkCollapse(noFacet, { collapse: { field: 'f' } }))).toBe('invalid_request');
  });

  it('collapseValue takes the first keyword value', () => {
    expect(collapseValue({ tag: ['x', 'y'] }, 'tag')).toBe('x');
    expect(collapseValue({ tag: 4 }, 'tag')).toBe('4');
    expect(collapseValue({}, 'tag')).toBeNull();
    expect(collapseValue({ tag: [] }, 'tag')).toBeNull();
  });
});
