import { describe, expect, it } from 'vitest';
import { SearchError, docId, project, resolveSchema, storedPart, type SearchSchema } from '../src/index.js';

const base: SearchSchema = { id: 'id', fields: { title: {} } };
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof SearchError ? e.code : `other:${String(e)}`;
  }
  return undefined;
};

describe('resolveSchema validation', () => {
  it('accepts a minimal schema and exposes sets and weights', () => {
    const s = resolveSchema({
      ...base,
      fields: { title: { weight: 2 }, body: {} },
      filterable: ['tag', 'tag'],
      sortable: ['n'],
    });
    expect(s.textFields).toEqual(['title', 'body']);
    expect([...s.filterable]).toEqual(['tag']);
    expect(s.sortable.has('n')).toBe(true);
    expect(s.stored).toBeNull();
  });

  it('rejects malformed schemas with invalid_schema', () => {
    const bads: unknown[] = [
      null,
      'x',
      { fields: { t: {} } },
      { id: '', fields: { t: {} } },
      { id: 'id' },
      { id: 'id', fields: {} },
      { id: 'id', fields: { 'bad"name': {} } },
      { id: 'id', fields: { ['x'.repeat(65)]: {} } },
      { id: 'id', fields: { t: { weight: 0 } } },
      { id: 'id', fields: { t: { weight: -1 } } },
      { id: 'id', fields: { t: { weight: Number.NaN } } },
      { id: 'id', fields: { t: { weight: '2' } } },
      { ...base, filterable: 'tag' },
      { ...base, facets: ['ok', 'back\\slash'] },
      { ...base, sortable: [3] },
      { ...base, geo: { lat: 'a', lng: 'a' } },
      { ...base, geo: { lat: 'a' } },
      { ...base, geo: null },
    ];
    for (const b of bads)
      expect([JSON.stringify(b), code(() => resolveSchema(b as SearchSchema))]).toEqual([
        JSON.stringify(b),
        'invalid_schema',
      ]);
  });

  it('always keeps the id in the stored list, and the fingerprint tracks analysis settings and fields', () => {
    expect(resolveSchema({ ...base, stored: ['title'] }).stored).toEqual(['id', 'title']);
    const fp = (s: Partial<SearchSchema>) => resolveSchema({ ...base, ...s }).fingerprint;
    expect(fp({})).toBe(fp({}));
    expect(fp({ filterable: ['a'] })).not.toBe(fp({}));
    expect(fp({ text: { stopWords: false } })).not.toBe(fp({}));
    expect(fp({ filterable: ['a', 'b'] })).toBe(fp({ filterable: ['b', 'a'] }));
  });
});

describe('document helpers', () => {
  const s = resolveSchema({ ...base, stored: ['title'] });

  it('docId stringifies scalar ids and rejects missing or non-scalar ones', () => {
    expect(docId(s, { id: 5 })).toBe('5');
    expect(docId(s, { id: 0 })).toBe('0');
    expect(docId(s, { id: 'a' })).toBe('a');
    for (const id of [undefined, null, '', {}, ['a']]) expect(code(() => docId(s, { id }))).toBe('invalid_request');
  });

  it('storedPart keeps only stored fields (and everything when none are declared)', () => {
    const d = { id: '1', title: 't', secret: 's' };
    expect(storedPart(s, d)).toEqual({ id: '1', title: 't' });
    expect(storedPart(s, { id: '1' })).toEqual({ id: '1' });
    expect(storedPart(resolveSchema(base), d)).toBe(d);
  });

  it('project applies the fields list', () => {
    const d = { id: '1', title: 't', x: 1 };
    expect(project(d, undefined)).toBe(d);
    expect(project(d, ['title', 'nope'])).toEqual({ title: 't' });
    expect(project(d, [])).toBeUndefined();
    expect(project(undefined, ['title'])).toBeUndefined();
  });
});
