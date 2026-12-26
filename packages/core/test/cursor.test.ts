import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, queryKey } from '../src/cursor.js';
import { hash53, shardOf } from '../src/hash.js';

describe('cursor round trip', () => {
  it('encodes and decodes the same payload', () => {
    const cursor = encodeCursor('q1', { score: 0.5, id: 'doc1' });
    expect(cursor.startsWith('c1.')).toBe(true);
    expect(decodeCursor('q1', cursor)).toEqual({ score: 0.5, id: 'doc1' });
  });

  it('rejects a cursor made for a different query', () => {
    const cursor = encodeCursor('q1', 42);
    expect(() => decodeCursor('q2', cursor)).toThrow('different query');
  });

  it('rejects malformed cursors', () => {
    expect(() => decodeCursor('q1', 'bad')).toThrow('malformed cursor');
    expect(() => decodeCursor('q1', 'c1.!!!')).toThrow('malformed cursor');
  });
});

describe('queryKey', () => {
  it('is stable for the same request and changes with the query', () => {
    const a = queryKey({ q: 'hello' });
    const b = queryKey({ q: 'hello' });
    const c = queryKey({ q: 'bye' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('hash53 and shardOf', () => {
  it('is deterministic for the same input', () => {
    expect(hash53('doc')).toBe(hash53('doc'));
    expect(hash53('doc')).not.toBe(hash53('other'));
    expect(hash53('')).toBeGreaterThanOrEqual(0);
  });

  it('shards into range and collapses to 0 for one shard', () => {
    expect(shardOf('doc', 1)).toBe(0);
    for (const id of ['a', 'b', 'doc1', 'xyz']) {
      const shard = shardOf(id, 8);
      expect(shard).toBeGreaterThanOrEqual(0);
      expect(shard).toBeLessThan(8);
    }
  });
});
