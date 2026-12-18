import { describe, expect, it } from 'vitest';
import {
  DualWriteIndex,
  SearchError,
  compareSearches,
  type Doc,
  type SearchIndex,
  type SearchRequest,
  type SearchResponse,
} from '../src/index.js';

/** A minimal in-memory index: ids sorted, `q` filters by substring of the id. */
function fake(name: string, o: { failWrites?: boolean; failSearch?: boolean; extraIds?: string[] } = {}) {
  const docs = new Map<string, Doc>();
  const calls: string[] = [];
  const ix = {
    backend: 'memory',
    name,
    schema: { id: 'id', fields: { t: {} } },
    version: `v-${name}`,
    async upsert(d: Iterable<Doc>) {
      calls.push('upsert');
      if (o.failWrites) throw new Error(`${name} down`);
      let n = 0;
      for (const x of d) (docs.set(String(x.id), x), n++);
      return { upserted: n, removed: 0, rowsWritten: n, rowsRead: 1 };
    },
    async remove(ids: Iterable<string>) {
      calls.push('remove');
      if (o.failWrites) throw new Error(`${name} down`);
      let n = 0;
      for (const id of ids) n += docs.delete(id) ? 1 : 0;
      return { upserted: 0, removed: n, rowsWritten: n, rowsRead: 1 };
    },
    async get(ids: readonly string[]) {
      return ids.flatMap((i) => (docs.has(i) ? [docs.get(i)!] : []));
    },
    async search(req: SearchRequest = {}): Promise<SearchResponse> {
      if (o.failSearch) throw new Error(`${name} search failed`);
      const ids = [...docs.keys(), ...(o.extraIds ?? [])].filter((i) => i.includes(req.q ?? '')).sort();
      const hits = ids.slice(0, req.limit ?? 20).map((id) => ({ id, score: 1, doc: { id } }));
      return {
        hits,
        facets: { f: { all: ids.length } },
        total: ids.length,
        totalExact: true,
        facetsExact: true,
        page: 1,
        pages: 1,
        limit: req.limit ?? 20,
        cursor: null,
        took: 0,
        version: `v-${name}`,
      };
    },
    async count() {
      return docs.size;
    },
  };
  return { ix: ix as unknown as SearchIndex, docs, calls };
}

const code = async (p: Promise<unknown> | (() => unknown)): Promise<string | undefined> => {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    return e instanceof SearchError ? e.code : `other:${(e as Error).message}`;
  }
  return undefined;
};

describe('DualWriteIndex', () => {
  it('off: writes and reads only the old index', async () => {
    const a = fake('old');
    const b = fake('new');
    const d = new DualWriteIndex({ old: a.ix, new: b.ix, mode: 'off' });
    await d.upsert([{ id: 'x' }]);
    expect(a.docs.size).toBe(1);
    expect(b.docs.size).toBe(0);
    expect(d.name).toBe('old');
    expect(d.version).toBe('v-old');
    expect(await d.count()).toBe(1);
  });

  it('new: writes and reads only the new index', async () => {
    const a = fake('old');
    const b = fake('new');
    const d = new DualWriteIndex({ old: a.ix, new: b.ix, mode: 'new' });
    await d.upsert([{ id: 'x' }]);
    expect(a.docs.size).toBe(0);
    expect(await d.get(['x'])).toEqual([{ id: 'x' }]);
    expect(d.reader).toBe(b.ix);
  });

  it('dual: writes both (read side first), sums row counts, reads from readFrom', async () => {
    const a = fake('old');
    const b = fake('new');
    const d = new DualWriteIndex({ old: a.ix, new: b.ix, mode: 'dual', readFrom: 'new' });
    const r = await d.upsert([{ id: 'x' }, { id: 'y' }]);
    expect(r.rowsWritten).toBe(4);
    expect(r.rowsRead).toBe(2);
    expect(a.docs.size).toBe(2);
    expect(b.docs.size).toBe(2);
    const rm = await d.remove(['x', 'nope']);
    expect(rm.removed).toBe(1);
    expect(a.docs.size).toBe(1);
    expect(b.docs.size).toBe(1);
    expect(d.name).toBe('new');
    d.setMode('dual', 'old');
    expect(d.name).toBe('old');
    expect(d.reader).toBe(a.ix);
    expect((await d.search({ q: 'y' })).hits.map((h) => h.id)).toEqual(['y']);
  });

  it('write order follows the read side', async () => {
    const order: string[] = [];
    const mk = (n: string) => {
      const f = fake(n);
      const up = f.ix.upsert.bind(f.ix);
      f.ix.upsert = (d) => (order.push(n), up(d));
      return f.ix;
    };
    const d = new DualWriteIndex({ old: mk('old'), new: mk('new'), mode: 'dual', readFrom: 'new' });
    await d.upsert([{ id: 'x' }]);
    expect(order).toEqual(['new', 'old']);
  });

  it('a failing secondary write throws by default (after the read side was written)', async () => {
    const a = fake('old');
    const b = fake('new', { failWrites: true });
    const d = new DualWriteIndex({ old: a.ix, new: b.ix, mode: 'dual' });
    expect(await code(d.upsert([{ id: 'x' }]))).toBe('other:new down');
    expect(a.docs.size).toBe(1);
  });

  it('a failing primary write skips the secondary', async () => {
    const a = fake('old', { failWrites: true });
    const b = fake('new');
    const d = new DualWriteIndex({ old: a.ix, new: b.ix, mode: 'dual' });
    expect(await code(d.upsert([{ id: 'x' }]))).toBe('other:old down');
    expect(b.calls).toEqual([]);
  });

  it('onSecondaryError handler records the failure and lets the call succeed', async () => {
    const seen: Array<[string, 'upsert' | 'remove']> = [];
    const a = fake('old');
    const b = fake('new', { failWrites: true });
    const d = new DualWriteIndex({
      old: a.ix,
      new: b.ix,
      mode: 'dual',
      onSecondaryError: (e, op) => seen.push([(e as Error).message, op]),
    });
    expect((await d.upsert([{ id: 'x' }])).upserted).toBe(1);
    expect((await d.remove(['x'])).removed).toBe(1);
    expect(seen).toEqual([
      ['new down', 'upsert'],
      ['new down', 'remove'],
    ]);
  });

  it('copies iterables once (generators are not consumed twice) and stringifies ids', async () => {
    const a = fake('old');
    const b = fake('new');
    const d = new DualWriteIndex({ old: a.ix, new: b.ix, mode: 'dual' });
    function* docs() {
      yield { id: 'g1' };
      yield { id: 'g2' };
    }
    await d.upsert(docs());
    expect(b.docs.size).toBe(2);
    await d.remove(new Set(['g1']));
    expect([...b.docs.keys()]).toEqual(['g2']);
  });

  it('rejects invalid modes and sides, in the constructor and in setMode', async () => {
    const a = fake('old').ix;
    const b = fake('new').ix;
    expect(await code(() => new DualWriteIndex({ old: a, new: b, mode: 'x' as never }))).toBe('invalid_request');
    expect(await code(() => new DualWriteIndex({ old: a, new: b, mode: 'dual', readFrom: 'x' as never }))).toBe(
      'invalid_request',
    );
    const d = new DualWriteIndex({ old: a, new: b, mode: 'dual' });
    expect(await code(() => d.setMode('x' as never))).toBe('invalid_request');
    expect(await code(() => d.setMode('dual', 'x' as never))).toBe('invalid_request');
    expect(d.mode).toBe('dual');
  });

  it('setMode keeps the read side unless told otherwise', () => {
    const a = fake('old').ix;
    const b = fake('new').ix;
    const d = new DualWriteIndex({ old: a, new: b, mode: 'dual', readFrom: 'new' });
    d.setMode('off');
    expect(d.reader).toBe(a);
    d.setMode('dual');
    expect(d.reader).toBe(b);
  });
});

describe('compareSearches', () => {
  it('reports identical indexes as ok', async () => {
    const a = fake('a');
    const b = fake('b');
    for (const f of [a, b]) await f.ix.upsert([{ id: 'x1' }, { id: 'x2' }, { id: 'y' }]);
    const r = await compareSearches(a.ix, b.ix, [{ q: 'x' }, {}]);
    expect(r.ok).toBe(true);
    expect(r.results.every((x) => x.sameIds && x.sameIdSet && x.sameTotal && x.sameFacets && !x.error)).toBe(true);
  });

  it('flags differing ids / totals / facets, and ignores the request cursor and paging', async () => {
    const a = fake('a');
    const b = fake('b', { extraIds: ['x9'] });
    for (const f of [a, b]) await f.ix.upsert([{ id: 'x1' }]);
    const r = await compareSearches(a.ix, b.ix, [{ q: 'x', page: 7, cursor: 'zzz' }], { topN: 5 });
    expect(r.ok).toBe(false);
    const c = r.results[0]!;
    expect([c.sameIds, c.sameIdSet, c.sameTotal, c.sameFacets]).toEqual([false, false, false, false]);
    expect(c.old.ids).toEqual(['x1']);
    expect(c.new.ids).toEqual(['x1', 'x9']);
  });

  it('same ids in a different order: sameIdSet true, sameIds false, ok false', async () => {
    const mk = (ids: string[]) =>
      ({
        search: async () => ({
          hits: ids.map((id) => ({ id, score: 1, doc: { id } })),
          facets: {},
          total: ids.length,
          totalExact: true,
        }),
      }) as never;
    const r = await compareSearches(mk(['a', 'b']), mk(['b', 'a']), [{}]);
    expect(r.results[0]).toMatchObject({ sameIds: false, sameIdSet: true, sameTotal: true });
    expect(r.ok).toBe(false);
  });

  it('records a failing side instead of throwing, and facet key order does not matter', async () => {
    const a = fake('a');
    const b = fake('b', { failSearch: true });
    const r = await compareSearches(a.ix, b.ix, [{}]);
    expect(r.ok).toBe(false);
    expect(r.results[0]!.error).toEqual({ new: 'b search failed' });
    const mk = (facets: Record<string, Record<string, number>>) =>
      ({ search: async () => ({ hits: [], facets, total: 0, totalExact: true }) }) as never;
    const f = await compareSearches(mk({ x: { a: 1, b: 2 }, y: {} }), mk({ y: {}, x: { b: 2, a: 1 } }), [{}]);
    expect(f.ok).toBe(true);
  });

  it('clamps topN and passes it as the limit', async () => {
    const limits: Array<number | undefined> = [];
    const spy = {
      search: async (r: SearchRequest) => (limits.push(r.limit), { hits: [], facets: {}, total: 0, totalExact: true }),
    } as never;
    await compareSearches(spy, spy, [{}], { topN: 99999 });
    await compareSearches(spy, spy, [{}], { topN: 0 });
    expect(limits).toEqual([1000, 1000, 1, 1]);
  });
});
