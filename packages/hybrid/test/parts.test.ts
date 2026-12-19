import { describe, expect, it } from 'vitest';
import { reciprocalRankFusion } from '@edge-search/core';
import {
  cachedEmbedder,
  clearQueryCache,
  MemoryVectorStore,
  translateFilters,
  vectorMetadata,
  parseEmbeddings,
  weightedRrf,
  workersAiEmbedder,
  type AiLike,
} from '../src/index.js';

describe('weightedRrf', () => {
  it('equals core RRF with equal weights', () => {
    const lists = [
      ['a', 'b', 'c'],
      ['c', 'a', 'd'],
    ];
    const ours = weightedRrf(lists.map((ids, i) => ({ name: `l${i}`, ids })));
    expect(ours.map((x) => x.id)).toEqual(reciprocalRankFusion(lists).map((x) => x.id));
    expect(ours[0]).toMatchObject({ id: 'a', ranks: { l0: 1, l1: 2 } });
  });
  it('weights and zero weights', () => {
    const r = weightedRrf([
      { name: 'k', ids: ['a', 'b'], weight: 1 },
      { name: 'v', ids: ['b', 'c'], weight: 3 },
      { name: 'z', ids: ['d'], weight: 0 },
    ]);
    expect(r.map((x) => x.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('translateFilters', () => {
  const types = { videoId: 'string', duration: 'number', fav: 'boolean' } as const;
  it('maps conditions to Vectorize operators with typed values', () => {
    const t = translateFilters(
      { videoId: { any: ['v1', 'v2'] }, duration: { gte: '3', lt: 10 }, fav: 'true', tags: ['a', 'b'], x: undefined },
      types,
    );
    expect(t.filter).toEqual({ videoId: { $in: ['v1', 'v2'] }, duration: { $gte: 3, $lt: 10 }, fav: { $eq: true } });
    expect(t.post).toEqual(['tags']);
  });
  it('not → $nin, has-all of several → post, single → $eq', () => {
    const t = translateFilters({ videoId: { not: ['v1'] }, duration: [5, 6] }, types);
    expect(t.filter).toEqual({ videoId: { $nin: ['v1'] } });
    expect(t.post).toEqual(['duration']);
    expect(translateFilters({ videoId: ['v1'] }, types).filter).toEqual({ videoId: { $eq: 'v1' } });
  });
  it('tenant as filter or namespace', () => {
    expect(translateFilters({ owner: 'u1' }, {}, { field: 'owner', mode: 'filter', value: 'u1' }).filter).toEqual({
      owner: { $eq: 'u1' },
    });
    const ns = translateFilters({ owner: 'u1' }, {}, { field: 'owner', mode: 'namespace', value: 'u1' });
    expect(ns).toMatchObject({ namespace: 'u1', filter: undefined, pushed: ['owner'] });
  });
  it('keeps oversized filters under 2 KB by checking them afterwards', () => {
    const many = Array.from({ length: 300 }, (_, i) => `video-${i}`);
    const t = translateFilters({ owner: 'u1', videoId: { any: many } }, types, {
      field: 'owner',
      mode: 'filter',
      value: 'u1',
    });
    expect(t.filter).toEqual({ owner: { $eq: 'u1' } });
    expect(t.post).toEqual(['videoId']);
  });
  it('rejects values of the wrong type', () => {
    expect(() => translateFilters({ duration: 'long' }, types)).toThrow(/not a number/);
  });
});

describe('vectorMetadata', () => {
  it('keeps mirrored scalar fields, unwraps single-value arrays, rejects multi-value arrays', () => {
    expect(
      vectorMetadata({ a: 'x', b: 2, c: ['one'], d: null }, { a: 'string', b: 'number', c: 'string', d: 'string' }),
    ).toEqual({
      a: 'x',
      b: 2,
      c: 'one',
    });
    expect(() => vectorMetadata({ c: ['one', 'two'] }, { c: 'string' })).toThrow(/several values/);
  });
});

describe('weightedRrf edge cases', () => {
  it('ignores lists with a zero, negative or NaN weight and handles empty input', () => {
    expect(weightedRrf([])).toEqual([]);
    const out = weightedRrf([
      { name: 'a', ids: ['x', 'y'] },
      { name: 'zero', ids: ['z'], weight: 0 },
      { name: 'neg', ids: ['n'], weight: -1 },
      { name: 'nan', ids: ['m'], weight: Number.NaN },
    ]);
    expect(out.map((i) => i.id)).toEqual(['x', 'y']);
  });
  it('counts an id repeated inside one list once, at its first rank', () => {
    const [a] = weightedRrf([{ name: 'a', ids: ['x', 'y', 'x'] }], 10);
    expect(a).toEqual({ id: 'x', score: 1 / 11, ranks: { a: 1 } });
  });
  it('breaks ties by best rank, then id, deterministically', () => {
    const out = weightedRrf([
      { name: 'a', ids: ['b', 'a'] },
      { name: 'b', ids: ['a', 'b'] },
    ]);
    expect(out.map((i) => i.id)).toEqual(['a', 'b']); // equal scores and best ranks: by id
    const swapped = weightedRrf([
      { name: 'a', ids: ['q'] },
      { name: 'b', ids: ['p', 'q'] },
    ]);
    expect(swapped.map((i) => i.id)).toEqual(['q', 'p']); // q is in both lists
  });
  it('a heavier list outranks a lighter one', () => {
    const out = weightedRrf([
      { name: 'kw', ids: ['k'], weight: 1 },
      { name: 'v', ids: ['v'], weight: 3 },
    ]);
    expect(out.map((i) => i.id)).toEqual(['v', 'k']);
  });
});

describe('parseEmbeddings', () => {
  it('accepts both response shapes and rejects the rest', () => {
    expect(parseEmbeddings({ data: [[1, 2]] }, 1)).toEqual([[1, 2]]);
    expect(parseEmbeddings({ data: [{ embedding: [3] }] }, 1)).toEqual([[3]]);
    for (const bad of [null, undefined, {}, { data: 'x' }, { data: [[1]] }])
      expect(() => parseEmbeddings(bad, 2), JSON.stringify(bad)).toThrow(/embedding model returned/);
    expect(() => parseEmbeddings({ data: [{ nope: 1 }] }, 1)).toThrow(/unexpected shape/);
    expect(() => parseEmbeddings({ data: [null] }, 1)).toThrow(/unexpected shape/);
  });
});

describe('MemoryVectorStore errors', () => {
  it('rejects wrong dimensions and oversized namespaces, and leaves the store untouched', async () => {
    const s = new MemoryVectorStore({ dimensions: 2 });
    await expect(s.upsert([{ id: 'a', values: [1] }])).rejects.toThrow(/dimensions/);
    await expect(s.upsert([{ id: 'a', values: [1, 0], namespace: 'n'.repeat(65) }])).rejects.toThrow(/namespace/);
    // a batch with one bad vector writes none of them
    await expect(
      s.upsert([
        { id: 'ok', values: [1, 0] },
        { id: 'bad', values: [1] },
      ]),
    ).rejects.toThrow();
    expect((await s.describe()).vectorCount).toBe(0);
  });
  it('deletes by id, ignores unknown ids and round-trips getByIds', async () => {
    const s = new MemoryVectorStore({ dimensions: 2 });
    await s.upsert([
      { id: 'a', values: [1, 0], metadata: { k: 'v' } },
      { id: 'b', values: [0, 1] },
    ]);
    expect((await s.getByIds(['a', 'zzz']))[0]).toMatchObject({ id: 'a', values: [1, 0], metadata: { k: 'v' } });
    await s.deleteByIds(['a', 'zzz']);
    expect((await s.getByIds(['a', 'b'])).map((v) => v.id)).toEqual(['b']);
    expect((await s.query([1, 0], { topK: 5 })).matches.map((m) => m.id)).toEqual(['b']);
  });
  it('rejects filters over the size limit', async () => {
    const s = new MemoryVectorStore({ dimensions: 2 });
    await expect(s.query([1, 0], { filter: { k: 'x'.repeat(2048) } })).rejects.toThrow(/filter too large/);
  });
});

describe('MemoryVectorStore', () => {
  it('enforces Vectorize limits', async () => {
    const s = new MemoryVectorStore({ dimensions: 2 });
    await expect(s.upsert(Array.from({ length: 1001 }, (_, i) => ({ id: `${i}`, values: [1, 0] })))).rejects.toThrow(
      /1000/,
    );
    await expect(s.upsert([{ id: 'x'.repeat(65), values: [1, 0] }])).rejects.toThrow(/64 bytes/);
    await expect(s.query([1, 0], { topK: 101 })).rejects.toThrow(/topK/);
    await expect(s.query([1, 0], { topK: 51, returnMetadata: 'all' })).rejects.toThrow(/topK/);
    await expect(s.query([1, 0, 0])).rejects.toThrow(/dimensions/);
  });
  it('filters by namespace and metadata (strings compared on 64 bytes); unindexed vectors are not filterable', async () => {
    const s = new MemoryVectorStore({ dimensions: 2, metadataIndexes: { k: 'string' } });
    const long = 'é'.repeat(40);
    await s.upsert([
      { id: 'a', values: [1, 0], namespace: 'n1', metadata: { k: long + 'A', n: 1 } },
      { id: 'b', values: [0, 1], namespace: 'n1', metadata: { k: 'b' } },
      { id: 'c', values: [1, 1], namespace: 'n2', metadata: { k: 'b' } },
    ]);
    expect((await s.query([1, 0], { topK: 10, namespace: 'n1' })).matches.map((m) => m.id)).toEqual(['a', 'b']);
    expect((await s.query([1, 0], { topK: 10, filter: { k: long + 'B' } })).matches.map((m) => m.id)).toEqual(['a']);
    expect((await s.query([1, 0], { topK: 10, filter: { k: { $ne: 'b' } } })).matches.map((m) => m.id)).toEqual(['a']);
    await expect(s.query([1, 0], { filter: { n: 1 } })).rejects.toThrow(/metadata index/);
    s.createMetadataIndex('n', 'number');
    expect((await s.query([1, 0], { filter: { n: 1 } })).matches).toEqual([]); // written before the index existed
    await s.upsert([{ id: 'a', values: [1, 0], metadata: { n: 1 } }]);
    expect((await s.query([1, 0], { filter: { n: { $gte: 1 } } })).matches.map((m) => m.id)).toEqual(['a']);
  });
  it('async mutations become visible on flush', async () => {
    const s = new MemoryVectorStore({ dimensions: 2, async: true });
    const { mutationId } = await s.upsert([{ id: 'a', values: [1, 0] }]);
    expect((await s.query([1, 0])).matches).toEqual([]);
    expect(s.pendingMutations).toBe(1);
    s.flush(mutationId);
    expect((await s.query([1, 0])).matches.map((m) => m.id)).toEqual(['a']);
    expect(await s.describe()).toMatchObject({ vectorCount: 1, processedUpToMutation: mutationId });
  });
});

describe('workersAiEmbedder', () => {
  function fakeAi(shape: 'bge' | 'openai', dims = 768) {
    const calls: Array<{ model: string; input: Record<string, unknown> }> = [];
    const ai: AiLike = {
      async run(model, input) {
        calls.push({ model, input });
        const texts = (input.text ?? input.input) as string[];
        const vecs = texts.map((t) => Array.from({ length: dims }, (_, i) => (t.length + i) % 7));
        return shape === 'bge'
          ? { shape: [texts.length, dims], data: vecs }
          : { data: vecs.map((embedding, index) => ({ index, embedding })) };
      },
    };
    return { ai, calls };
  }

  it('batches, prefixes queries and truncates long texts', async () => {
    clearQueryCache();
    const { ai, calls } = fakeAi('bge');
    const e = workersAiEmbedder(ai, { batchSize: 2, maxChars: 5, cacheSize: 0 });
    expect(e).toMatchObject({ model: '@cf/baai/bge-base-en-v1.5', dimensions: 768 });
    const out = await e.embed(['aaaaaaaaaa', 'b', 'c'], 'document');
    expect(out).toHaveLength(3);
    expect(calls.map((c) => c.input.text)).toEqual([['aaaaa', 'b'], ['c']]);
    await e.embed(['dog'], 'query');
    expect((calls.at(-1)!.input.text as string[])[0]).toMatch(/^Represent this sentence.*: dog$/);
  });

  it('reads OpenAI-style responses (embeddinggemma) with its input key and prefixes', async () => {
    const { ai, calls } = fakeAi('openai');
    const e = workersAiEmbedder(ai, { model: '@cf/google/embeddinggemma-2' });
    expect((await e.embed(['x'], 'document'))[0]).toHaveLength(768);
    expect(calls[0]!.input).toEqual({ input: ['title: none | text: x'] });
  });

  it('checks dimensions and unknown models', async () => {
    const { ai } = fakeAi('bge', 384);
    await expect(workersAiEmbedder(ai, { cacheSize: 0 }).embed(['x'], 'document')).rejects.toThrow(/384 dimensions/);
    expect(() => workersAiEmbedder(ai, { model: '@cf/x/unknown' })).toThrow(/pass dimensions/);
    expect(workersAiEmbedder(ai, { model: '@cf/x/unknown', dimensions: 384 }).dimensions).toBe(384);
  });

  it('wraps AI failures as backend errors without losing the message', async () => {
    const ai: AiLike = {
      async run() {
        throw new Error('quota exceeded');
      },
    };
    const err = await workersAiEmbedder(ai, { cacheSize: 0 })
      .embed(['x'], 'document')
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'backend_error' });
    expect((err as Error).message).toMatch(/quota exceeded/);
  });

  it('caches query vectors (LRU), not document vectors', async () => {
    clearQueryCache();
    const { ai, calls } = fakeAi('bge');
    const e = cachedEmbedder(workersAiEmbedder(ai, { cacheSize: 0 }), 2);
    await e.embed(['a', 'b'], 'query');
    await e.embed(['a', 'c'], 'query'); // only c is new; b is evicted (size 2)
    expect(calls).toHaveLength(2);
    expect(e.isCached('a') && e.isCached('c') && !e.isCached('b')).toBe(true);
    await e.embed(['a'], 'document');
    expect(calls).toHaveLength(3);
  });
});
