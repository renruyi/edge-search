import { describe, expect, it } from 'vitest';
import { jobs, jobSchema, type Job } from '../../../bench/generator/jobs.js';
import {
  emptyManifest,
  memoryStore,
  mergePlan,
  mergeSegments,
  SegmentsIndex,
  type Manifest,
  type SegmentMeta,
  type SegmentStore,
} from '../src/index.js';

const make = (store: SegmentStore = memoryStore(), schema: unknown = jobSchema) =>
  new SegmentsIndex<Job>({ store, name: 'm', schema: schema as never, pages: { pageSize: 4096 }, manifestTtlMs: 0 });

const seg = (id: string, docs: number, deleted = 0): SegmentMeta => ({ id, docs, deleted }) as unknown as SegmentMeta;
/** A manifest from segments listed oldest first (manifests keep them newest first). */
const manifestOf = (...oldestFirst: SegmentMeta[]): Manifest => ({
  ...emptyManifest('m', 'f'),
  segments: [...oldestFirst].reverse(),
});

describe('mergePlan', () => {
  it('merges the first f adjacent segments of one tier, oldest first', () => {
    const m = manifestOf(seg('a', 50_000), seg('b', 10), seg('c', 20), seg('d', 30), seg('e', 40), seg('f', 9_000));
    expect(mergePlan(m, { mergeFactor: 3 })).toEqual([['b', 'c', 'd']]);
    expect(mergePlan(m, { mergeFactor: 5 })).toEqual([]);
    expect(mergePlan(m, { mergeFactor: 1 })).toEqual([['b', 'c']]); // factor clamped to 2
  });

  it('tiers by live documents (deleted ones do not count)', () => {
    // 12,000 docs with 10,000 deleted is tier 0 like its neighbours (12,000 live would be tier 2)
    const m = manifestOf(seg('a', 100), seg('b', 12_000, 10_000), seg('c', 900));
    expect(mergePlan(m, { mergeFactor: 3, deleteRatio: 1 })).toEqual([['a', 'b', 'c']]);
  });

  it('never plans a group above maxSegmentDocs', () => {
    const m = manifestOf(seg('a', 800), seg('b', 900), seg('c', 700));
    expect(mergePlan(m, { mergeFactor: 3, maxSegmentDocs: 2399 })).toEqual([]);
    expect(mergePlan(m, { mergeFactor: 3, maxSegmentDocs: 2400 })).toEqual([['a', 'b', 'c']]);
  });

  it('rewrites a segment past the delete ratio alone, unless it is already in a group', () => {
    const m = manifestOf(seg('a', 1000, 400), seg('b', 1000, 0), seg('empty', 0), seg('c', 100_000, 31_000));
    expect(mergePlan(m)).toEqual([['a'], ['c']]);
    expect(mergePlan(m, { deleteRatio: 0.5 })).toEqual([]);
    const grouped = manifestOf(seg('a', 100, 40), seg('b', 100));
    expect(mergePlan(grouped, { mergeFactor: 2 })).toEqual([['a', 'b']]);
    expect(mergePlan(manifestOf())).toEqual([]);
  });
});

describe('mergeSegments', () => {
  const setup = async (store: SegmentStore = memoryStore()) => {
    const ix = make(store);
    const docs = [...jobs({ seed: 31, count: 90 })];
    for (let i = 0; i < 90; i += 30) await ix.upsert(docs.slice(i, i + 30));
    const oldest = [...(await ix.manifest(true)).segments].reverse().map((s) => s.id);
    return { ix, docs, oldest };
  };

  it('rejects empty, unknown and non-adjacent inputs', async () => {
    const { ix, oldest } = await setup();
    await expect(mergeSegments(ix, [])).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(mergeSegments(ix, ['nope'])).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(mergeSegments(ix, [oldest[0]!, oldest[2]!])).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(mergeSegments(ix, [oldest[1]!, oldest[0]!])).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(mergeSegments(ix, [oldest[0]!, oldest[0]!])).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await ix.manifest(true)).segments).toHaveLength(3);
  });

  it('needs every indexed field stored', async () => {
    const store = memoryStore();
    const partial = make(store, { ...jobSchema, stored: ['id', 'title'] });
    await partial.upsert([...jobs({ seed: 32, count: 4 })]);
    const [s] = (await partial.manifest(true)).segments;
    await expect(mergeSegments(partial, [s!.id])).rejects.toMatchObject({ code: 'invalid_schema' });
  });

  it('merges a middle pair in place, keeping order, stamps and search results', async () => {
    const { ix, oldest } = await setup();
    const before = (await ix.search({ limit: 100 })).hits.map((h) => h.id);
    const nurse = (await ix.search({ q: 'nurse', limit: 100 })).hits.map((h) => h.id);
    const id = await mergeSegments(ix, [oldest[1]!, oldest[2]!]);
    const m = await ix.manifest(true);
    expect(m.segments.map((s) => s.id)).toEqual([id, oldest[0]]);
    expect(m.segments[0]!.docs).toBe(60);
    expect((await ix.search({ limit: 100 })).hits.map((h) => h.id)).toEqual(before);
    expect((await ix.search({ q: 'nurse', limit: 100 })).hits.map((h) => h.id)).toEqual(nurse);
  });

  it('carries over tombstones written while the merge ran, across a manifest conflict', async () => {
    const inner = memoryStore();
    let hook: (() => Promise<void>) | null = null;
    // Runs `hook` once, right before the merge's conditional pointer swap: a concurrent writer commits first.
    const store: SegmentStore = {
      ...inner,
      async putIf(key, data, etag) {
        const h = hook;
        hook = null;
        if (h) await h();
        return inner.putIf(key, data, etag);
      },
    };
    const { ix, docs, oldest } = await setup(store);
    const other = make(inner);
    const gone = [docs[5]!.id, docs[40]!.id, docs[59]!.id];
    await ix.remove([docs[45]!.id]); // deleted before the merge read its inputs
    hook = async () => {
      await other.remove(gone);
    };
    const id = await mergeSegments(ix, [oldest[0]!, oldest[1]!]);
    expect(hook).toBeNull();
    const m = await ix.manifest(true);
    const out = m.segments.find((s) => s.id === id)!;
    expect(out.docs).toBe(59); // the pre-merge delete was dropped while copying
    expect(out.deleted).toBe(3); // the concurrent ones became tombstones of the output
    expect(await ix.count()).toBe(90 - 4);
    const all = (await ix.search({ limit: 100 })).hits.map((h) => h.id);
    expect(all).toHaveLength(86);
    for (const g of [...gone, docs[45]!.id]) expect(all).not.toContain(g);
    expect(await ix.get(gone)).toEqual([]);
    expect((await ix.get([docs[6]!.id])).map((d) => d.id)).toEqual([docs[6]!.id]);
  });

  it('a merge whose inputs were merged away meanwhile fails cleanly', async () => {
    const inner = memoryStore();
    let hook: (() => Promise<void>) | null = null;
    const store: SegmentStore = {
      ...inner,
      async putIf(key, data, etag) {
        const h = hook;
        hook = null;
        if (h) await h();
        return inner.putIf(key, data, etag);
      },
    };
    const { ix, oldest } = await setup(store);
    hook = async () => {
      await mergeSegments(make(inner), [oldest[0]!, oldest[1]!]);
    };
    await expect(mergeSegments(ix, [oldest[1]!, oldest[2]!])).rejects.toThrow(/inputs changed/);
    expect(await ix.count()).toBe(90);
  });

  it('rewrites a fully deleted segment into an empty one', async () => {
    const ix = make();
    const docs = [...jobs({ seed: 33, count: 20 })];
    await ix.upsert(docs.slice(0, 10));
    await ix.upsert(docs.slice(10));
    await ix.remove(docs.slice(0, 10).map((d) => d.id));
    const r = await ix.compact();
    expect(r.merged).toHaveLength(1);
    expect(await ix.count()).toBe(10);
    expect((await ix.search({ limit: 50 })).hits.map((h) => h.id).sort()).toEqual(
      docs
        .slice(10)
        .map((d) => d.id)
        .sort(),
    );
  });
});
