// Malformed snapshots and failed loads: errors must be explicit and must not poison the open-index cache.
import { describe, expect, it } from 'vitest';
import { gzip, SearchError, type BlobStore } from '@edge-search/core';
import { products, schema, type Product } from '@edge-search/core/testing';
import { closeAll, Engine, loadIndex, loadSnapshot, MemoryIndex, openMemoryIndex, snapshotKey } from '../src/index.js';

function store(): BlobStore {
  const m = new Map<string, Uint8Array>();
  return {
    async get(k) {
      const v = m.get(k);
      return v ? { arrayBuffer: async () => v.slice().buffer as ArrayBuffer } : null;
    },
    async put(k, v) {
      m.set(k, typeof v === 'string' ? new TextEncoder().encode(v) : new Uint8Array(v as Uint8Array));
    },
  };
}

const base = () => new MemoryIndex<Product>('t', schema, '1', products);
const load = async (lines: string[]) => {
  const s = store();
  await s.put(snapshotKey('t', '1'), await gzip(lines.join('\n') + '\n'));
  return loadIndex<Product>(s, 't', '1', schema);
};
const code = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    return e instanceof SearchError ? e.code : `other:${(e as Error).message}`;
  }
  return 'none';
};

describe('v3 snapshot validation', () => {
  const lines = () => [...base().snapshotLines()];

  it('rejects an empty snapshot', async () => {
    expect(await code(load([]))).toBe('schema_mismatch');
  });

  it('rejects unknown records, documents after postings and data after the trailer', async () => {
    const ls = lines();
    const firstPosting = ls.findIndex((l) => 'p' in JSON.parse(l));
    const doc = ls[1]!;
    await expect(load([...ls.slice(0, -1), '{"x":1}', ls.at(-1)!])).rejects.toThrow(/unknown record/);
    await expect(load([...ls.slice(0, firstPosting + 1), doc, ...ls.slice(firstPosting + 1)])).rejects.toThrow(
      /document after postings/,
    );
    await expect(load([...ls, doc])).rejects.toThrow(/data after the trailer/);
  });

  it('rejects postings of a field the schema does not have', async () => {
    const ls = lines();
    const i = ls.findIndex((l) => 'p' in JSON.parse(l));
    const bogus = JSON.stringify({ ...JSON.parse(ls[i]!), p: 99 });
    await expect(load([...ls.slice(0, i), bogus, ...ls.slice(i + 1)])).rejects.toThrow(/unknown field 99/);
  });

  it('ignores blank lines between records', async () => {
    const ls = lines();
    const ix = await load([ls[0]!, '', ...ls.slice(1, 3), '', ...ls.slice(3)]);
    expect(await ix!.count()).toBe(products.length);
  });

  it('a snapshot with a mismatched header doc count is refused', async () => {
    const ls = lines();
    const head = { ...JSON.parse(ls[0]!), docs: products.length + 1 };
    await expect(load([JSON.stringify(head), ...ls.slice(1)])).rejects.toThrow(/counts disagree/);
  });
});

describe('v2 snapshot validation', () => {
  it('rejects wrong format, other schemas, inconsistent seqs and index / document mismatches', () => {
    const snap = base().toSnapshot();
    expect(() => MemoryIndex.fromSnapshot(schema, { ...snap, v: 3 } as never)).toThrow(/not a v2/);
    expect(() => MemoryIndex.fromSnapshot(schema, null as never)).toThrow(/not a v2/);
    expect(() => MemoryIndex.fromSnapshot(schema, { ...snap, backend: 'sqlite' } as never)).toThrow(/not a v2/);
    expect(() => MemoryIndex.fromSnapshot(schema, { ...snap, fingerprint: 'other' })).toThrow(/different schema/);
    expect(() => MemoryIndex.fromSnapshot(schema, { ...snap, seqs: snap.seqs.slice(1) })).toThrow(/corrupt snapshot/);
    expect(() =>
      MemoryIndex.fromSnapshot(schema, { ...snap, docs: snap.docs.slice(1), seqs: snap.seqs.slice(1) }),
    ).toThrow(/disagree|corrupt/);
  });

  it('loadSnapshot reads v2 and returns null for a missing key', async () => {
    const s = store();
    const a = base();
    await s.put(snapshotKey('t', '1'), await gzip(JSON.stringify(a.toSnapshot())));
    const snap = await loadSnapshot<Product>(s, 't', '1');
    expect(snap?.docs).toHaveLength(products.length);
    expect(await loadSnapshot(s, 't', '2')).toBeNull();
  });
});

describe('Engine.fromParts', () => {
  it('rejects parts that do not match the schema text fields', () => {
    const m = base();
    m.searchSync({ limit: 1 });
    const e = (m as unknown as { engine: Engine }).engine;
    const parts = { postings: [], lengths: [], heads: [] } as never;
    expect(() => Engine.fromParts((m as unknown as { resolved: never }).resolved, parts, [...products])).toThrow(
      /do not match the schema/,
    );
    expect(e).toBeTruthy();
  });
});

describe('openMemoryIndex failures', () => {
  it('a failed load is not cached: the next call retries and succeeds', async () => {
    closeAll();
    let calls = 0;
    const load = async () => {
      if (++calls === 1) throw new Error('source down');
      return products;
    };
    await expect(openMemoryIndex<Product>({ version: 1, load }, 'f', schema)).rejects.toThrow('source down');
    const ix = await openMemoryIndex<Product>({ version: 1, load }, 'f', schema);
    expect(await ix.count()).toBe(products.length);
    expect(calls).toBe(2);
    closeAll();
  });

  it('a snapshot write failure is logged, not thrown, and the index still serves', async () => {
    closeAll();
    const s = store();
    s.put = async () => {
      throw new Error('r2 down');
    };
    const warned: string[] = [];
    const ix = await openMemoryIndex<Product>(
      { version: 1, store: s, load: async () => products, warn: (m, ...d) => warned.push([m, ...d].join(' ')) },
      'w',
      schema,
    );
    expect(await ix.count()).toBe(products.length);
    expect(warned.join()).toMatch(/snapshot write failed.*r2 down/);
    closeAll();
  });

  it('waitUntil receives the snapshot write instead of it being awaited', async () => {
    closeAll();
    const pending: Promise<unknown>[] = [];
    const s = store();
    const ix = await openMemoryIndex<Product>(
      { version: 1, store: s, load: async () => products, waitUntil: (p) => pending.push(p) },
      'wu',
      schema,
    );
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(await s.get(snapshotKey('wu', '1'))).not.toBeNull();
    expect(await ix.count()).toBe(products.length);
    closeAll();
  });
});
