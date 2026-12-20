import type { Doc, SearchSchema } from '@edge-search/core';
import { describe, expect, it } from 'vitest';
import { idHashes } from '../src/v2/columns.js';
import { loadSegmentsV2, locateIdsV2 } from '../src/v2/engine.js';
import { esegKeyV2, SEC_IDS, SEC_IDS_FILTER, unpackHotHeader } from '../src/v2/format.js';
import { encodeIdFilter, ID_FILTER_VERSION, IdFilterView } from '../src/v2/idfilter.js';
import { SegmentsV2Index } from '../src/v2/index.js';
import { memoryStoreV2, PageReaderV2, type SegmentStoreV2 } from '../src/v2/store.js';

const SCHEMA: SearchSchema = {
  id: 'id',
  fields: { title: { weight: 1 } },
  filterable: ['tag'],
};

const doc = (i: number): Doc => ({ id: `doc-${i}`, title: `item ${i} alpha`, tag: `t${i % 7}` });
const range = (from: number, n: number) => Array.from({ length: n }, (_, k) => doc(from + k));

/** Counts byte ranges read from `ids` sections (by key + offset window). */
function spy(inner: SegmentStoreV2) {
  const reads: Array<{ key: string; offset: number; length: number }> = [];
  const s = Object.create(inner) as SegmentStoreV2;
  s.getRange = async (key, offset, length) => {
    reads.push({ key, offset, length });
    return inner.getRange(key, offset, length);
  };
  return { store: s, reads };
}

async function idsSectionBytesRead(
  store: SegmentStoreV2,
  idx: SegmentsV2Index,
  reads: Array<{ key: string; offset: number; length: number }>,
) {
  const m = await idx.manifest(true);
  let bytes = 0;
  for (const seg of m.segments) {
    const key = esegKeyV2(idx.prefix, seg.id);
    const hot = unpackHotHeader(await store.getRange(key, 0, seg.hotHeaderLen));
    const sec = hot.sections.get(SEC_IDS)!;
    for (const r of reads) {
      if (r.key !== key) continue;
      const lo = Math.max(r.offset, sec.offset);
      const hi = Math.min(r.offset + r.length, sec.offset + sec.length);
      if (hi > lo) bytes += hi - lo;
    }
  }
  return bytes;
}

describe('ids_filter encoding', () => {
  it('has no false negatives, ~0.02 % false positives at 2.25 bytes per id (default) and ~1 % at 10 bits', () => {
    const n = 50_000;
    const enc = encodeIdFilter(Array.from({ length: n }, (_, i) => idHashes(`present-${i}`)));
    expect(enc.byteLength / n).toBeLessThan(2.3);
    const f = IdFilterView.open(enc)!;
    for (let i = 0; i < n; i++) expect(f.mayContain(...idHashes(`present-${i}`))).toBe(true);
    let fp = 0;
    const probes = 100_000;
    for (let i = 0; i < probes; i++) if (f.mayContain(...idHashes(`absent-${i}`))) fp++;
    expect(fp / probes).toBeLessThan(0.0006);
    const small = IdFilterView.open(
      encodeIdFilter(
        Array.from({ length: n }, (_, i) => idHashes(`present-${i}`)),
        10,
      ),
    )!;
    let fp10 = 0;
    for (let i = 0; i < probes; i++) if (small.mayContain(...idHashes(`absent-${i}`))) fp10++;
    expect(fp10 / probes).toBeLessThan(0.015);
  });

  it('readers skip unknown versions and malformed sections (fallback to the ids table)', () => {
    const enc = encodeIdFilter([idHashes('a')]);
    const v2 = enc.slice();
    v2[0] = ID_FILTER_VERSION + 1;
    expect(IdFilterView.open(v2)).toBeNull();
    expect(IdFilterView.open(enc.subarray(0, 12))).toBeNull();
    expect(IdFilterView.open(new Uint8Array(3))).toBeNull();
    expect(IdFilterView.open(enc)).not.toBeNull();
  });
});

describe('segments with ids_filter', () => {
  it(
    'a lookup of new ids reads no ids pages; results match segments without filters',
    { timeout: 120_000 },
    async () => {
      const make = async (bits: number) => {
        const { store, reads } = spy(memoryStoreV2());
        const idx = new SegmentsV2Index({
          store,
          name: 'items',
          schema: SCHEMA,
          idFilterBitsPerId: bits,
          sharedCacheBytes: 0,
        });
        for (let b = 0; b < 3; b++) await idx.upsert(range(b * 30_000, 30_000));
        return { store, reads, idx };
      };
      const withF = await make(18); // the default
      const without = await make(0);

      const m = await withF.idx.manifest(true);
      const hot = unpackHotHeader(
        await withF.store.getRange(esegKeyV2('items', m.segments[0]!.id), 0, m.segments[0]!.hotHeaderLen),
      );
      expect(hot.sections.has(SEC_IDS_FILTER)).toBe(true);
      const mNo = await without.idx.manifest(true);
      const hotNo = unpackHotHeader(
        await without.store.getRange(esegKeyV2('items', mNo.segments[0]!.id), 0, mNo.segments[0]!.hotHeaderLen),
      );
      expect(hotNo.sections.has(SEC_IDS_FILTER)).toBe(false);

      const newIds = Array.from({ length: 1_000 }, (_, i) => `doc-${100_000 + i}`);
      const someOld = ['doc-3', 'doc-42345', 'doc-89999'];
      const lookup = async (r: Awaited<ReturnType<typeof make>>, ids: string[]) => {
        const mm = await r.idx.manifest(true);
        const reader = new PageReaderV2(r.store);
        const segs = await loadSegmentsV2(mm, 'items', reader);
        r.reads.length = 0;
        const located = await locateIdsV2(segs, ids, reader);
        const bytes = await idsSectionBytesRead(r.store, r.idx, r.reads);
        return { located, bytes };
      };
      // same answers with and without filters
      const a = await lookup(withF, [...newIds, ...someOld]);
      const b = await lookup(without, [...newIds, ...someOld]);
      expect([...a.located.keys()].sort()).toEqual([...someOld].sort());
      expect([...b.located.keys()].sort()).toEqual([...someOld].sort());
      // 1,000 new ids: without filters they hash into (nearly) every `ids` page of every segment; with filters only
      // the page shared with the filter section (and a rare false positive) is read.
      const fNew = await lookup(withF, newIds);
      const nNew = await lookup(without, newIds);
      expect(fNew.located.size).toBe(0);
      expect(nNew.bytes).toBeGreaterThan(1_500_000);
      expect(fNew.bytes).toBeLessThan(nNew.bytes / 5);
    },
  );

  it('old segments without a filter keep working next to new ones; merges add filters; updates tombstone exactly', async () => {
    const store = memoryStoreV2();
    const old = new SegmentsV2Index({ store, name: 'items', schema: SCHEMA, idFilterBitsPerId: 0 });
    await old.upsert(range(0, 2_000));
    await old.upsert(range(2_000, 2_000));
    // a newer writer (default: filters on) over the same index
    const idx = new SegmentsV2Index({ store, name: 'items', schema: SCHEMA, manifestTtlMs: 0 });
    await idx.upsert(range(4_000, 2_000));
    // updates of ids living in old (filterless) and new (filtered) segments must replace, not duplicate
    await idx.upsert([doc(10), doc(2_500), doc(4_500)].map((d) => ({ ...d, title: 'updated' })));
    expect((await idx.manifest(true)).docs).toBe(6_000);
    expect((await idx.get(['doc-10', 'doc-2500', 'doc-4500'])).map((d) => d.title)).toEqual([
      'updated',
      'updated',
      'updated',
    ]);
    await idx.remove(['doc-11', 'doc-4501']);
    expect((await idx.manifest(true)).docs).toBe(5_998);

    await idx.compact({ forceAll: true });
    const m = await idx.manifest(true);
    expect(m.segments.length).toBe(1);
    const hot = unpackHotHeader(
      await store.getRange(esegKeyV2('items', m.segments[0]!.id), 0, m.segments[0]!.hotHeaderLen),
    );
    expect(hot.sections.has(SEC_IDS_FILTER)).toBe(true);
    expect((await idx.get(['doc-2500', 'doc-11'])).map((d) => d.id)).toEqual(['doc-2500']);
    expect(m.docs).toBe(5_998);
  });
});
