// The D1 and Durable Object drivers, run against node:sqlite behind structural fakes of each platform API.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { products, runContract, schema, type Product } from '@edge-search/core/testing';
import {
  d1Driver,
  durableObjectDriver,
  SqliteIndex,
  type D1Like,
  type DurableObjectStorageLike,
} from '../src/index.js';

/** A D1 stand-in: `prepare().bind()` records the statement, `batch()` runs all of them in one transaction. */
function fakeD1(db: DatabaseSync, o: { sizeAfter?: number | null } = {}) {
  const batches: Array<Array<{ sql: string; params: unknown[] }>> = [];
  const d1: D1Like = {
    prepare: (sql) => ({ bind: (...params) => ({ sql, params }) }),
    async batch(stmts) {
      const list = stmts as Array<{ sql: string; params: unknown[] }>;
      batches.push(list);
      db.exec('BEGIN');
      try {
        const out = list.map(({ sql, params }) => {
          const p = db.prepare(sql);
          const bound = params.map((v) => (typeof v === 'boolean' ? Number(v) : v)) as never[];
          if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql)) {
            const rows = p.all(...bound) as Record<string, unknown>[];
            return {
              results: rows,
              meta: { rows_read: rows.length, rows_written: 0, size_after: o.sizeAfter ?? 4096 },
            };
          }
          const r = p.run(...bound);
          return { meta: { rows_written: Number(r.changes), size_after: o.sizeAfter ?? 4096 } };
        });
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  return { d1, batches };
}

/** A Durable Object storage stand-in with synchronous `sql.exec` and `transactionSync`. */
function fakeStorage(db: DatabaseSync): DurableObjectStorageLike & { transactions: number } {
  const st = {
    transactions: 0,
    sql: {
      databaseSize: 8192,
      exec(sql: string, ...bindings: unknown[]) {
        const p = db.prepare(sql);
        const bound = bindings.map((v) => (typeof v === 'boolean' ? Number(v) : v)) as never[];
        const rows = /^\s*(SELECT|WITH|PRAGMA)/i.test(sql) ? (p.all(...bound) as Record<string, unknown>[]) : [];
        let written = 0;
        if (!rows.length && !/^\s*(SELECT|WITH|PRAGMA)/i.test(sql)) written = Number(p.run(...bound).changes);
        return Object.assign([...rows], {
          toArray: () => rows,
          rowsRead: rows.length,
          rowsWritten: written,
        });
      },
    },
    transactionSync<T>(fn: () => T): T {
      st.transactions++;
      db.exec('BEGIN');
      try {
        const r = fn();
        db.exec('COMMIT');
        return r;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  return st;
}

runContract('sqlite (d1 driver)', async (s, docs) => {
  const ix = new SqliteIndex<Product>({
    driver: d1Driver(fakeD1(new DatabaseSync(':memory:')).d1),
    name: 't',
    schema: s,
  });
  await ix.upsert(docs);
  return ix;
});

runContract('sqlite (durable object driver)', async (s, docs) => {
  const ix = new SqliteIndex<Product>({
    driver: durableObjectDriver(fakeStorage(new DatabaseSync(':memory:'))),
    name: 't',
    schema: s,
  });
  await ix.upsert(docs);
  return ix;
});

describe('d1Driver', () => {
  it('sends all statements in one batch, binds params, and maps rows and meta', async () => {
    const db = new DatabaseSync(':memory:');
    const { d1, batches } = fakeD1(db);
    const d = d1Driver(d1);
    expect(d.kind).toBe('d1');
    const res = await d.batch([
      { sql: 'CREATE TABLE t (a INTEGER, b TEXT)' },
      { sql: 'INSERT INTO t VALUES (?, ?)', params: [1, 'x'] },
      { sql: 'SELECT a, b FROM t WHERE a = ?', params: [1] },
    ]);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.map((s) => s.params)).toEqual([[], [1, 'x'], [1]]);
    expect(res[1]).toEqual({ rows: [], rowsRead: 0, rowsWritten: 1 });
    expect(res[2]).toEqual({ rows: [{ a: 1, b: 'x' }], rowsRead: 1, rowsWritten: 0 });
  });

  it('does not call D1 for an empty batch', async () => {
    const { d1, batches } = fakeD1(new DatabaseSync(':memory:'));
    expect(await d1Driver(d1).batch([])).toEqual([]);
    expect(batches).toHaveLength(0);
  });

  it('defaults missing meta to zero and reports the size from the last batch (probing once when unknown)', async () => {
    const bare: D1Like = {
      prepare: (sql) => ({ bind: () => sql }),
      batch: async (s) => s.map(() => ({})),
    };
    const d = d1Driver(bare);
    expect(await d.batch([{ sql: 'SELECT 1' }])).toEqual([{ rows: [], rowsRead: 0, rowsWritten: 0 }]);
    expect(await d.size!()).toBeNull();
    const { d1, batches } = fakeD1(new DatabaseSync(':memory:'), { sizeAfter: 123 });
    const sized = d1Driver(d1);
    expect(await sized.size!()).toBe(123);
    expect(batches).toHaveLength(1); // the probe
    expect(await sized.size!()).toBe(123);
    expect(batches).toHaveLength(1); // remembered
  });

  it('propagates a failing batch and rolls the whole batch back', async () => {
    const db = new DatabaseSync(':memory:');
    const { d1 } = fakeD1(db);
    const d = d1Driver(d1);
    await d.batch([{ sql: 'CREATE TABLE t (a INTEGER PRIMARY KEY)' }]);
    await expect(d.batch([{ sql: 'INSERT INTO t VALUES (1)' }, { sql: 'INSERT INTO t VALUES (1)' }])).rejects.toThrow();
    expect((await d.batch([{ sql: 'SELECT count(*) AS n FROM t' }]))[0]!.rows).toEqual([{ n: 0 }]);
  });
});

describe('durableObjectDriver', () => {
  it('runs the statements in one synchronous transaction and maps rows and counters', async () => {
    const storage = fakeStorage(new DatabaseSync(':memory:'));
    const d = durableObjectDriver(storage);
    expect(d.kind).toBe('durable-object');
    const res = await d.batch([
      { sql: 'CREATE TABLE t (a INTEGER, b TEXT)' },
      { sql: 'INSERT INTO t VALUES (?, ?)', params: [2, 'y'] },
      { sql: 'SELECT a, b FROM t' },
    ]);
    expect(storage.transactions).toBe(1);
    expect(res[1]).toMatchObject({ rows: [], rowsWritten: 1 });
    expect(res[2]).toEqual({ rows: [{ a: 2, b: 'y' }], rowsRead: 1, rowsWritten: 0 });
    expect(await d.size!()).toBe(8192);
  });

  it('rolls back the whole batch when a statement throws', async () => {
    const storage = fakeStorage(new DatabaseSync(':memory:'));
    const d = durableObjectDriver(storage);
    await d.batch([{ sql: 'CREATE TABLE t (a INTEGER PRIMARY KEY)' }]);
    await expect(d.batch([{ sql: 'INSERT INTO t VALUES (1)' }, { sql: 'INSERT INTO t VALUES (1)' }])).rejects.toThrow();
    expect((await d.batch([{ sql: 'SELECT count(*) AS n FROM t' }]))[0]!.rows).toEqual([{ n: 0 }]);
  });
});

describe('SqliteIndex over the platform drivers', () => {
  it('gives the same results over D1 and over Durable Object storage', async () => {
    const a = new SqliteIndex<Product>({
      driver: d1Driver(fakeD1(new DatabaseSync(':memory:')).d1),
      name: 't',
      schema,
    });
    const b = new SqliteIndex<Product>({
      driver: durableObjectDriver(fakeStorage(new DatabaseSync(':memory:'))),
      name: 't',
      schema,
    });
    await a.upsert(products);
    await b.upsert(products);
    for (const q of ['video', 'avatar', 'text editor', '']) {
      const ra = await a.search({ q, facets: ['category'] });
      const rb = await b.search({ q, facets: ['category'] });
      expect({ ...ra, took: 0, meta: undefined }).toEqual({ ...rb, took: 0, meta: undefined });
    }
  });
});
