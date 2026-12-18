// pruneChunk and cursor validation of the move jobs.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { shardOf, type SearchSchema } from '@edge-search/core';
import { moveChunk, moveCursor, pruneChunk, SqliteIndex, type MoveCursor } from '../src/index.js';
import { nodeDriver } from '../src/node.js';

type Row = { id: string; title: string };
const schema: SearchSchema<Row> = { id: 'id', fields: { title: {} } };
const open = () => new SqliteIndex<Row>({ driver: nodeDriver(new DatabaseSync(':memory:')), name: 'm', schema });
const docs = Array.from({ length: 60 }, (_, i) => ({ id: `d${i}`, title: `doc ${i}` }));
const idsOf = async (ix: SqliteIndex<Row>) => {
  const out: string[] = [];
  for await (const page of ix.export(11)) out.push(...page.map((d) => d.id));
  return out.sort();
};

describe('pruneChunk', () => {
  it('removes exactly the rows `keep` rejects, across resumable chunks (as a shard split would)', async () => {
    const ix = open();
    await ix.upsert(docs);
    const keep = (id: string) => shardOf(id, 2) === 0;
    let c: MoveCursor | 'prune' = 'prune';
    let calls = 0;
    do {
      c = await pruneChunk(ix, keep, c, { pageSize: 7, maxPages: 2 });
      expect(JSON.parse(JSON.stringify(c))).toEqual(c);
      calls++;
    } while (!c.done);
    expect(calls).toBeGreaterThan(1);
    const kept = docs.map((d) => d.id).filter(keep);
    expect(await idsOf(ix)).toEqual([...kept].sort());
    expect(c.totals.sourceDocs).toBe(kept.length);
    expect(c.totals.removed).toBe(docs.length - kept.length);
    expect(await ix.count()).toBe(kept.length);
  });

  it('is idempotent and removes nothing when every row is kept', async () => {
    const ix = open();
    await ix.upsert(docs);
    const c = await pruneChunk(ix, () => true, 'prune', { pageSize: 25 });
    expect(c).toMatchObject({ done: true, totals: { removed: 0, sourceDocs: 60 } });
    expect(await ix.count()).toBe(60);
    const empty = open();
    expect(await pruneChunk(empty, () => false)).toMatchObject({ done: true, totals: { removed: 0 } });
  });

  it('does not modify the cursor it is given', async () => {
    const ix = open();
    await ix.upsert(docs);
    const start = moveCursor('prune');
    const copy = structuredClone(start);
    await pruneChunk(ix, () => false, start, { pageSize: 5, maxPages: 1 });
    expect(start).toEqual(copy);
  });

  it('refuses the cursor of another operation, and moveCursor refuses unknown operations', async () => {
    const ix = open();
    await expect(pruneChunk(ix, () => true, moveCursor('copy'))).rejects.toThrow(/prune cursor only/);
    expect(() => moveCursor('nope' as never)).toThrow(/unknown move operation/);
  });
});

describe('moveChunk cursors', () => {
  it('refuses a prune cursor', async () => {
    const a = open();
    await expect(moveChunk({ source: a, target: open() }, moveCursor('prune'))).rejects.toThrow();
  });
});
