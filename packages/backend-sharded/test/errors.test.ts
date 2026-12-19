// Validation, retry and partial-failure paths of the sharded index that the contract suite does not reach.
import { describe, expect, it } from 'vitest';
import { SearchError, encodeCursor, queryKey, type SearchRequest, type SearchResponse } from '@edge-search/core';
import { schema, type Product } from '@edge-search/core/testing';
import { MemoryIndex } from '@edge-search/memory';
import { ShardedIndex, type Shard } from '../src/index.js';

const doc = (id: string, category = 'x', rank = 1): Product => ({
  id,
  name: `Name ${id}`,
  title: `clip ${id}`,
  tags: [],
  description: '',
  category,
  rank,
});

const memory = (docs: Product[] = []) => new MemoryIndex<Product>('m', schema, '1', docs);

/** Wraps a shard so its searches go through `gate` (which may throw or delay). */
function gated(inner: Shard<Product>, gate: (call: number, req: SearchRequest) => Promise<void> | void) {
  let calls = 0;
  return {
    calls: () => calls,
    shard: {
      upsert: (d) => inner.upsert(d),
      remove: (i) => inner.remove(i),
      get: (i) => inner.get(i),
      count: () => inner.count(),
      search: async (r) => {
        await gate(++calls, r ?? {});
        return inner.search(r);
      },
    } satisfies Shard<Product>,
  };
}

const failing = (err: unknown = new Error('down')): Shard<Product> => ({
  upsert: async () => ({ count: 0 }),
  remove: async () => ({ count: 0 }),
  get: async () => [],
  count: async () => 0,
  search: () => Promise.reject(err),
});

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof SearchError ? e.code : `other:${(e as Error).message}`;
  }
  return 'none';
};

describe('construction and writes', () => {
  it('needs at least one shard', () => {
    expect(() => new ShardedIndex<Product>({ name: 't', schema, shards: [] })).toThrow(/at least one shard/);
  });

  it('rejects a document without an id before writing anything to any shard', async () => {
    const shards = [memory(), memory(), memory()];
    const ix = new ShardedIndex<Product>({ name: 't', schema, shards });
    const bad = [doc('a'), doc('b'), { ...doc('c'), id: '' }];
    expect(await codeOf(ix.upsert(bad))).toBe('invalid_request');
    expect(await ix.count()).toBe(0);
  });

  it('routes writes, removes and gets by id, keeps request order, skips missing ids, sums write results', async () => {
    const shards = [memory(), memory(), memory()];
    const ix = new ShardedIndex<Product>({ name: 't', schema, shards, writeConcurrency: 1 });
    const docs = Array.from({ length: 30 }, (_, i) => doc(`d${i}`));
    const w = await ix.upsert(docs);
    expect(w.count).toBe(30);
    expect((await Promise.all(shards.map((s) => s.count()))).every((n) => n > 0)).toBe(true);
    const got = await ix.get(['d7', 'missing', 'd3', 'd7']);
    expect(got.map((d) => d.id)).toEqual(['d7', 'd3', 'd7']);
    expect((await ix.remove(['d1', 'd2', 'nope'])).count).toBe(2);
    expect(await ix.count()).toBe(28);
    expect((await ix.upsert([])).count).toBe(0);
  });
});

describe('search validation', () => {
  const ix = () => new ShardedIndex<Product>({ name: 't', schema, shards: [memory([doc('a')]), memory([doc('b')])] });

  it('rejects page × limit beyond the cap and asks for cursors', async () => {
    expect(await codeOf(ix().search({ page: 11, limit: 100 }))).toBe('invalid_request');
    expect(await codeOf(ix().search({ page: 10, limit: 100 }))).toBe('none');
  });

  it('rejects a cursor made for another query or for another shard layout', async () => {
    const req: SearchRequest = { q: 'clip' };
    expect(await codeOf(ix().search({ ...req, cursor: 'garbage' }))).toBe('invalid_cursor');
    expect(await codeOf(ix().search({ ...req, cursor: encodeCursor('other-key', { c: [null, null] }) }))).toBe(
      'invalid_cursor',
    );
    const key = queryKey(req);
    expect(await codeOf(ix().search({ ...req, cursor: encodeCursor(key, { c: [null] }) }))).toBe('invalid_cursor');
    expect(await codeOf(ix().search({ ...req, cursor: encodeCursor(key, { c: 'no' }) }))).toBe('invalid_cursor');
  });

  it('rejects bad collapse cursors and over-deep collapse windows', async () => {
    const req: SearchRequest = { q: 'clip', collapse: { field: 'category' } };
    const key = queryKey(req);
    for (const g of [-1, 1.5, 'x', null])
      expect(await codeOf(ix().search({ ...req, cursor: encodeCursor(key, { g }) }))).toBe('invalid_cursor');
    expect(await codeOf(ix().search({ ...req, limit: 1000, page: 2 }))).toBe('invalid_request');
  });

  it('caller errors are reported as such, not as failing shards', async () => {
    const i = ix();
    expect(await codeOf(i.search({ filters: { nope: 'x' } }))).toBe('not_filterable');
    expect(await codeOf(i.search({ sort: [{ field: 'category' }] }))).toBe('not_sortable');
    expect(await codeOf(i.search({ facets: ['rank'] }))).toBe('not_facetable');
  });
});

describe('shard failures', () => {
  it('throws when every shard failed, naming each shard', async () => {
    const ix = new ShardedIndex<Product>({ name: 't', schema, shards: [failing(new Error('a')), failing('b')] });
    await expect(ix.search({ q: 'x' })).rejects.toThrow(/every shard failed: shard 0: a; shard 1: b/);
    const c = new ShardedIndex<Product>({ name: 't', schema, shards: [failing(new Error('a'))] });
    await expect(c.search({ q: 'x', collapse: { field: 'category' } })).rejects.toThrow(/every shard failed/);
  });

  it('retries a fast transient failure once and reports it', async () => {
    const g = gated(memory([doc('a')]), (call) => {
      if (call === 1) throw new Error('transient');
    });
    const ix = new ShardedIndex<Product>({ name: 't', schema, shards: [g.shard, memory([doc('b')])], timeoutMs: 2000 });
    const r = await ix.search({ q: 'clip' });
    expect(r.partial).toBeUndefined();
    expect(r.hits.map((h) => h.id).sort()).toEqual(['a', 'b']);
    expect(r.meta?.shards?.[0]).toMatchObject({ ok: true, retried: true });
    expect(g.calls()).toBe(2);
  });

  it('gives up after one retry and returns partial results', async () => {
    const g = gated(memory([doc('a')]), () => {
      throw new Error('still down');
    });
    const ix = new ShardedIndex<Product>({ name: 't', schema, shards: [g.shard, memory([doc('b')])], timeoutMs: 2000 });
    const r = await ix.search({ q: 'clip' });
    expect(r).toMatchObject({ partial: true, totalExact: false });
    expect(r.hits.map((h) => h.id)).toEqual(['b']);
    expect(r.meta?.shards?.[0]).toMatchObject({ ok: false, retried: true, error: 'still down' });
    expect(g.calls()).toBe(2);
  });

  it('does not retry caller errors thrown by a shard', async () => {
    const g = gated(memory([doc('a')]), () => {
      throw new SearchError('invalid_request', 'shard says no');
    });
    const ix = new ShardedIndex<Product>({ name: 't', schema, shards: [g.shard, memory()] });
    expect(await codeOf(ix.search({ q: 'clip' }))).toBe('invalid_request');
    expect(g.calls()).toBe(1);
    const c = gated(memory([doc('a')]), () => {
      throw new SearchError('invalid_request', 'shard says no');
    });
    const ixc = new ShardedIndex<Product>({ name: 't', schema, shards: [c.shard, memory()] });
    expect(await codeOf(ixc.search({ q: 'clip', collapse: { field: 'category' } }))).toBe('invalid_request');
  });

  it('collapse: a failed shard makes the result partial and inexact; strict mode throws', async () => {
    const docs = [doc('a', 'k1'), doc('b', 'k2')];
    const ix = new ShardedIndex<Product>({ name: 't', schema, shards: [memory(docs), failing()] });
    const r = await ix.search({ q: 'clip', collapse: { field: 'category' } });
    expect(r).toMatchObject({ partial: true, totalExact: false, collapseExact: false });
    expect(r.hits).toHaveLength(2);
    const strict = new ShardedIndex<Product>({
      name: 't',
      schema,
      shards: [memory(docs), failing()],
      allowPartial: false,
    });
    await expect(strict.search({ q: 'clip', collapse: { field: 'category' } })).rejects.toThrow(/shard 1 failed/);
  });

  it('a request timeoutMs overrides the index default, and an infinite one waits for slow shards', async () => {
    const slow = gated(memory([doc('a')]), () => new Promise((r) => setTimeout(r, 60)));
    const ix = new ShardedIndex<Product>({
      name: 't',
      schema,
      shards: [slow.shard, memory([doc('b')])],
      timeoutMs: 10,
    });
    const waited = await ix.search({ q: 'clip', timeoutMs: Number.POSITIVE_INFINITY });
    expect(waited.partial).toBeUndefined();
    expect(waited.hits).toHaveLength(2);
    const cut = await ix.search({ q: 'clip' });
    expect(cut.partial).toBe(true);
    expect(cut.meta?.shards?.[0]).toMatchObject({ ok: false, timedOut: true });
  });
});

describe('cursor paging with a failing shard', () => {
  it('keeps the failed shard position, so a later page picks its hits up', async () => {
    const docs = Array.from({ length: 12 }, (_, i) => doc(`p${i}`, 'x', i));
    const inner = [memory(), memory()];
    const ref = new ShardedIndex<Product>({ name: 't', schema, shards: inner });
    await ref.upsert(docs);
    let fail = false;
    const g = gated(inner[0]!, () => {
      if (fail) throw new Error('flaky');
    });
    const ix = new ShardedIndex<Product>({ name: 't', schema, shards: [g.shard, inner[1]!], timeoutMs: 1000 });
    const req: SearchRequest = { q: 'clip', limit: 4, sort: [{ field: 'rank' }] };
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      fail = page === 1;
      const r: SearchResponse<Product> = await ix.search({ ...req, ...(cursor ? { cursor } : {}) });
      seen.push(...r.hits.map((h) => h.id));
      cursor = r.cursor;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(new Set(seen)).toEqual(new Set(docs.map((d) => d.id)));
  });
});
