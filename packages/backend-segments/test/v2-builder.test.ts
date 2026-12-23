import { resolveSchema, type Doc, type SearchSchema } from '@edge-search/core';
import { describe, expect, it } from 'vitest';
import { createBlockScratch, decodeBp128Block } from '../src/v2/bp128.js';
import {
  appendDeltaV2,
  buildSegmentV2,
  clearIndexV2,
  compactV2,
  gcV2,
  loadManifestV2,
  loadTombstonesV2,
  planCompactionV2,
  readLiveDocsV2,
  SegmentBuilderV2,
} from '../src/v2/builder.js';
import {
  decodeDocBlock,
  decodeFacetValueTables,
  decodeOrderTable,
  decodeStringTable,
  GeoColumnView,
  idHashes,
  ID_PAGE_BYTES,
  IdIndexView,
  readDocxRange,
  readPackedFacetOrd,
  readWideFacetDoc,
  searchIdPage,
  SortColumnView,
  ZoneMapView,
} from '../src/v2/columns.js';
import { DictIndexV2, lookupInLeaf, TypoVocabV2 } from '../src/v2/dict.js';
import {
  docsKeyV2,
  EDOC_HEADER_SIZE,
  esegKeyV2,
  geoTermV2,
  kwTermV2,
  SEC_COL_FACETS,
  SEC_COL_GEO,
  SEC_COL_STAMP,
  SEC_DICT_IDX,
  SEC_DICT_LEAVES,
  SEC_DOCX,
  SEC_FV,
  SEC_IDS,
  SEC_IDS_IDX,
  SEC_POST,
  SEC_TYPO,
  SEC_ZONES,
  secColFacet,
  secColFacetMulti,
  secColSort,
  secOrder,
  secSortStrings,
  SortColKind,
  sortOrderKey,
  TermKind,
  unpackHotHeader,
} from '../src/v2/format.js';
import { RoaringBitmap } from '../src/v2/roaring.js';
import { memoryStoreV2 } from '../src/v2/store.js';

interface ItemDoc extends Doc {
  id: string;
  title: string;
  body: string;
  category: string;
  region: string;
  tags?: string[];
  createdAt?: number | null;
  rating?: number | null;
  price?: number | null;
  label?: string | null;
  lat?: number | null;
  lng?: number | null;
  extraMeta?: { flag: boolean };
}

const ITEM_SCHEMA: SearchSchema<ItemDoc> = {
  id: 'id',
  fields: {
    title: { weight: 3 },
    body: { weight: 1 },
  },
  filterable: ['category', 'region', 'tags'],
  facets: ['category', 'region', 'tags'],
  sortable: ['createdAt', 'rating', 'price', 'label'],
  geo: { lat: 'lat', lng: 'lng' },
};

const resolved = resolveSchema(ITEM_SCHEMA);

function makeItem(i: number, overrides: Partial<ItemDoc> = {}): ItemDoc {
  const categories = ['alpha', 'beta', 'gamma'];
  const regions = ['us-east', 'us-west', 'eu-central', 'ap-south'];
  const tagPool = ['fast', 'cheap', 'new', 'featured', 'eco'];
  return {
    id: `item-${i}`,
    title: `Widget ${i} ${i % 2 === 0 ? 'quantum' : 'classical'} controller`,
    body: `Reliable device number ${i} designed for ${regions[i % regions.length]} deployments`,
    category: categories[i % categories.length]!,
    region: regions[i % regions.length]!,
    tags:
      i % 3 === 0 ? [tagPool[i % tagPool.length]!, tagPool[(i + 1) % tagPool.length]!] : [tagPool[i % tagPool.length]!],
    createdAt: 1_700_000_000 + i * 100,
    rating: (i * 17) % 100,
    price: i % 10 === 0 ? null : 1000 + ((i * 53) % 5000),
    label: i % 7 === 0 ? null : `lbl-${String((i * 13) % 50).padStart(2, '0')}`,
    lat: i % 5 === 0 ? null : 37.7 + (i % 20) * 0.01,
    lng: i % 5 === 0 ? null : -122.4 - (i % 20) * 0.01,
    extraMeta: { flag: i % 2 === 0 },
    ...overrides,
  };
}

describe('SegmentBuilderV2', () => {
  it('sorts docIDs by primarySort DESC (nulls last, 0-byte order table), builds composite secondary orders, and round-trips all sections', async () => {
    const store = memoryStoreV2();
    const docs: ItemDoc[] = [];
    for (let i = 0; i < 120; i++) {
      docs.push(makeItem(i, i === 5 ? { createdAt: null } : {}));
    }

    const secOrders = [
      [
        { field: 'rating', dir: 'desc' as const },
        { field: 'createdAt', dir: 'desc' as const },
      ],
      [{ field: 'price', dir: 'asc' as const }],
      [{ field: 'createdAt', dir: 'desc' as const }], // duplicates primarySort -> must be skipped!
    ];

    const built = await buildSegmentV2(resolved, store, 'items', 's00000001-a', docs, {
      secondaryOrders: secOrders,
      inlineDocs: false,
      roaringMinDf: 10,
      typoMinDf: 1,
    });

    // 2-file base segment: both .eseg and .docs exist
    expect(built.entry.inlineDocs).toBe(false);
    expect(built.docsKey).toBe(docsKeyV2('items', 's00000001-a'));
    expect(store.objects.has(built.esegKey)).toBe(true);
    expect(store.objects.has(built.docsKey!)).toBe(true);
    expect(built.entry.primarySort).toEqual([{ field: 'createdAt', dir: 'desc' }]);
    // Duplicate of primarySort was skipped -> only 2 secondary orders emitted
    expect(built.entry.secondaryOrders).toEqual(['rating:desc,createdAt:desc', 'price:asc']);

    // Unpack Hot Header in 1 single range read
    const esegBytes = store.objects.get(built.esegKey)!.bytes;
    const hot = unpackHotHeader(esegBytes.subarray(0, built.entry.hotHeaderLen));
    expect(hot.meta.docs).toBe(120);
    expect(hot.sections.has(secOrder('createdAt:desc'))).toBe(false); // 0 bytes for primary sort!
    expect(hot.sections.has(secOrder('rating:desc,createdAt:desc'))).toBe(true);
    expect(hot.sections.has(secOrder('price:asc'))).toBe(true);
    expect(hot.sections.has(SEC_COL_STAMP)).toBe(true);

    // Fix #4a & Wave 2: SEC_DOCX offset table is embedded directly in Hot Header even for standalone `.docs`,
    // has exact length `(blockCount + 1) * 8`, and covers the VERY LAST block without truncation!
    const hotDocx = hot.hotSlice(SEC_DOCX);
    expect(hotDocx).not.toBeNull();
    expect(hotDocx!.byteLength).toBe((hot.meta.docBlockCount + 1) * 8);
    const [blk0Start, blk0End] = readDocxRange(hotDocx!, 0);
    expect(blk0Start).toBe(EDOC_HEADER_SIZE);
    expect(blk0End).toBeGreaterThan(blk0Start);

    const lastBlk = hot.meta.docBlockCount - 1;
    const [lastStart, lastEnd] = readDocxRange(hotDocx!, lastBlk);
    const standaloneDocsBytes = store.objects.get(built.docsKey!)!.bytes;
    expect(lastEnd).toBeLessThanOrEqual(standaloneDocsBytes.byteLength);
    const decodedLastBlock = await decodeDocBlock(
      standaloneDocsBytes.subarray(lastStart, lastEnd),
      hot.meta.docSchemaKeys,
    );
    expect(decodedLastBlock.length).toBe(120 - lastBlk * 32);
    expect(decodedLastBlock[decodedLastBlock.length - 1]!.id).toBe('item-5'); // null createdAt sorted last!

    // Verify primary sort order: createdAt DESC with null (item-5) LAST (docId = 119)
    const createdSec = hot.sections.get(secColSort('createdAt'))!;
    const createdMeta = hot.meta.sortCols.find((c) => c.field === 'createdAt')!;
    expect(createdMeta.kind).toBe(SortColKind.U32);
    const createdView = new SortColumnView(
      createdMeta,
      esegBytes.subarray(createdSec.offset, createdSec.offset + createdSec.length),
    );
    for (let d = 0; d < 118; d++) {
      expect(createdView.getNumber(d)).toBeGreaterThanOrEqual(createdView.getNumber(d + 1));
    }
    expect(createdView.getValue(119)).toBeNull();

    // Verify secondary composite order: rating DESC, createdAt DESC
    const ratingSec = hot.sections.get(secColSort('rating'))!;
    const ratingMeta = hot.meta.sortCols.find((c) => c.field === 'rating')!;
    expect(ratingMeta.kind).toBe(SortColKind.U16);
    const ratingView = new SortColumnView(
      ratingMeta,
      esegBytes.subarray(ratingSec.offset, ratingSec.offset + ratingSec.length),
    );
    const compSec = hot.sections.get(secOrder('rating:desc,createdAt:desc'))!;
    const compPerm = decodeOrderTable(esegBytes, compSec.offset, compSec.length);
    expect(compPerm.length).toBe(120);
    for (let i = 0; i < 119; i++) {
      const a = compPerm[i]!;
      const b = compPerm[i + 1]!;
      const ra = ratingView.getNumber(a);
      const rb = ratingView.getNumber(b);
      if (ra !== rb) {
        expect(ra).toBeGreaterThan(rb);
      } else {
        const ca = createdView.getValue(a) as number | null;
        const cb = createdView.getValue(b) as number | null;
        if (ca !== null && cb !== null) expect(ca).toBeGreaterThanOrEqual(cb);
        else if (ca === null) expect(cb).toBeNull();
      }
    }

    // Verify price ASC secondary order (nulls last)
    const priceSec = hot.sections.get(secColSort('price'))!;
    const priceMeta = hot.meta.sortCols.find((c) => c.field === 'price')!;
    const priceView = new SortColumnView(
      priceMeta,
      esegBytes.subarray(priceSec.offset, priceSec.offset + priceSec.length),
    );
    const priceOrdSec = hot.sections.get(secOrder('price:asc'))!;
    const pricePerm = decodeOrderTable(esegBytes, priceOrdSec.offset, priceOrdSec.length);
    let sawNull = false;
    let prevPrice = -Infinity;
    for (let i = 0; i < 120; i++) {
      const v = priceView.getValue(pricePerm[i]!) as number | null;
      if (v === null) {
        sawNull = true;
      } else {
        expect(sawNull).toBe(false);
        expect(v).toBeGreaterThanOrEqual(prevPrice);
        prevPrice = v;
      }
    }
    expect(sawNull).toBe(true);

    // Verify string sortable column (`label` -> SortColKind.Str + sv.label)
    const labelSec = hot.sections.get(secColSort('label'))!;
    const labelStrSec = hot.sections.get(secSortStrings('label'))!;
    const labelMeta = hot.meta.sortCols.find((c) => c.field === 'label')!;
    expect(labelMeta.kind).toBe(SortColKind.Str);
    const labelStrings = decodeStringTable(esegBytes, labelStrSec.offset, labelStrSec.length);
    const labelView = new SortColumnView(
      labelMeta,
      esegBytes.subarray(labelSec.offset, labelSec.offset + labelSec.length),
      labelStrings,
    );
    // docId 0 is item-119 (119 % 7 === 0 -> null); docId 1 is item-118 (non-null)
    expect(labelView.getValue(0)).toBeNull();
    expect(labelView.getValue(1)).toMatch(/^lbl-\d\d$/);

    // Verify dictionary + BP128 text postings + Roaring keyword postings + Typo vocab
    const dictIdx = new DictIndexV2(hot.hotSlice(SEC_DICT_IDX)!);
    const leavesSec = hot.sections.get(SEC_DICT_LEAVES)!;
    const postSec = hot.sections.get(SEC_POST)!;
    const lookupTerm = (t: string) => {
      const tBytes = new TextEncoder().encode(t);
      const li = dictIdx.leafFor(tBytes);
      if (li < 0) return null;
      const leafBuf = esegBytes.subarray(
        leavesSec.offset + dictIdx.offsets[li]!,
        leavesSec.offset + dictIdx.offsets[li]! + dictIdx.lengths[li]!,
      );
      return lookupInLeaf(leafBuf, t, tBytes);
    };

    const qEntry = lookupTerm('quantum');
    expect(qEntry).not.toBeNull();
    expect(qEntry!.kind).toBe(TermKind.Bp128Text);
    expect(qEntry!.df).toBe(60);
    const scratch = createBlockScratch();
    decodeBp128Block(
      esegBytes,
      postSec.offset + qEntry!.off,
      qEntry!.df,
      -1,
      resolved.textFields.length,
      new Float64Array([3, 1]),
      scratch,
    );
    expect(scratch.count).toBe(60);
    expect(scratch.scores[0]).toBeGreaterThan(0);

    const catEntry = lookupTerm(kwTermV2('category', 'alpha'));
    expect(catEntry).not.toBeNull();
    expect(catEntry!.kind).toBe(TermKind.RoaringKeyword);
    expect(catEntry!.df).toBe(40);
    const catBitmap = RoaringBitmap.decode(esegBytes, postSec.offset + catEntry!.off);
    expect(catBitmap.cardinality()).toBe(40);

    // Verify typo vocabulary in Hot Header (finds "quantum" from 1-edit typo "quamtum")
    const typoSlice = hot.hotSlice(SEC_TYPO);
    expect(typoSlice).not.toBeNull();
    const typo = new TypoVocabV2(typoSlice!);
    expect(typo.candidates('quamtum')[0]?.term).toBe('quantum');

    // Verify packed facets (`category` + `region` auto-packed into 1 byte!) + wide multi-valued facet (`tags`)
    expect(hot.meta.packedFacets.recordBytes).toBe(1);
    const fvTables = decodeFacetValueTables(hot.hotSlice(SEC_FV)!);
    expect(fvTables.get('category')!.values.length).toBe(3);
    const packedSec = hot.sections.get(SEC_COL_FACETS)!;
    const packedBuf = esegBytes.subarray(packedSec.offset, packedSec.offset + packedSec.length);
    const catLane = hot.meta.packedFacets.lanes.find((l) => l.field === 'category')!;
    const alphaOrd = fvTables.get('category')!.values.indexOf('alpha');
    catBitmap.forEach((docId) => {
      expect(readPackedFacetOrd(packedBuf, hot.meta.packedFacets.recordBytes, catLane, docId)).toBe(alphaOrd);
    });

    const tagsColSec = hot.sections.get(secColFacet('tags'))!;
    const tagsMultiSec = hot.sections.get(secColFacetMulti('tags'))!;
    const tagsDv = new DataView(esegBytes.buffer, esegBytes.byteOffset + tagsColSec.offset, tagsColSec.length);
    const tagsMultiBuf = esegBytes.subarray(tagsMultiSec.offset, tagsMultiSec.offset + tagsMultiSec.length);
    let multiCount = 0;
    for (let d = 0; d < 120; d++) {
      const ords: number[] = [];
      readWideFacetDoc(tagsDv, tagsMultiBuf, d, (o) => ords.push(o));
      expect(ords.length).toBeGreaterThanOrEqual(1);
      if (ords.length > 1) multiCount++;
    }
    expect(multiCount).toBe(40);

    // Verify Geo column & Zones & ID lookup
    const geoSec = hot.sections.get(SEC_COL_GEO)!;
    const geoView = new GeoColumnView(esegBytes.subarray(geoSec.offset, geoSec.offset + geoSec.length));
    expect(Number.isNaN(geoView.getLat(0))).toBe(false);

    const zonesView = new ZoneMapView(hot.meta.zoneFields, hot.hotSlice(SEC_ZONES)!);
    expect(zonesView.zoneCount).toBe(1);
    expect(zonesView.mayMatch(0, hot.meta.zoneFields.indexOf('createdAt'), { gte: 1_700_000_000 })).toBe(true);
    expect(zonesView.mayMatch(0, hot.meta.zoneFields.indexOf('createdAt'), { gt: 2_000_000_000 })).toBe(false);

    const idIdx = new IdIndexView(hot.hotSlice(SEC_IDS_IDX)!);
    const idsSec = hot.sections.get(SEC_IDS)!;
    const [h1, h2] = idHashes('item-5');
    const pages = idIdx.pagesFor(h1);
    const pageBuf = esegBytes.subarray(
      idsSec.offset + pages[0]! * ID_PAGE_BYTES,
      idsSec.offset + Math.min(idsSec.length, (pages[0]! + 1) * ID_PAGE_BYTES),
    );
    expect(searchIdPage(pageBuf, h1, h2)).toBe(119); // item-5 has null createdAt -> sorted last!

    // Verify geo cell postings exist
    const samplePt = docs[1]!;
    expect(lookupTerm(geoTermV2('9q8y'))).not.toBeNull();
    void samplePt;

    // Verify lossless live doc extraction (including undeclared `extraMeta`)
    const live = await readLiveDocsV2(store, 'items', built.entry);
    expect(live.length).toBe(120);
    const item5 = live.find((x) => x.doc.id === 'item-5')!;
    expect(item5.localDocId).toBe(119);
    expect(item5.doc.extraMeta).toEqual({ flag: false });
  });

  it('supports dense insertion-order segments (primarySort: []) and empty 0-doc segments', async () => {
    const store = memoryStoreV2();
    const b = new SegmentBuilderV2(resolved, store, 'idx', 's00000001-dense', {
      primarySort: [],
      inlineDocs: true,
    });
    b.add(makeItem(0));
    b.add(makeItem(1));
    b.add(makeItem(2));
    const res = await b.finish();
    expect(res.entry.dense).toBe(true);
    expect(res.entry.inlineDocs).toBe(true);
    expect(res.docsKey).toBeNull();

    const eseg = store.objects.get(res.esegKey)!.bytes;
    const hot = unpackHotHeader(eseg.subarray(0, res.entry.hotHeaderLen));
    expect(hot.sections.has(SEC_COL_STAMP)).toBe(false);
    // Inline docs also embed SEC_DOCX in Hot Header (offsets relative to SEC_DOCS.offset starting at 0)
    const inlineDocx = hot.hotSlice(SEC_DOCX);
    expect(inlineDocx).not.toBeNull();
    expect(readDocxRange(inlineDocx!, 0)[0]).toBe(0);

    const live = await readLiveDocsV2(store, 'idx', res.entry);
    expect(live.map((x) => x.doc.id)).toEqual(['item-2', 'item-1', 'item-0']);
    expect(live.map((x) => x.stamp)).toEqual([2, 1, 0]);

    // Empty 0-doc segment builds cleanly without throwing
    const emptyRes = await buildSegmentV2(resolved, store, 'idx', 's00000002-empty', [], { inlineDocs: true });
    expect(emptyRes.entry.docs).toBe(0);
    expect(await readLiveDocsV2(store, 'idx', emptyRes.entry)).toEqual([]);
  });

  it('retains df=1 rare terms and 3-letter terms in SEC_TYPO by default (even on >=1000-doc segments)', async () => {
    const store = memoryStoreV2();
    const docs: ItemDoc[] = [];
    for (let i = 0; i < 1050; i++) {
      docs.push(makeItem(i));
    }
    // Single-doc rare company term (df=1) + 3-letter term ("sql")
    docs[0] = makeItem(0, { title: 'Zephyrcorp sql platform' });

    const built = await buildSegmentV2(resolved, store, 'idx', 's00000001-typo', docs, {
      inlineDocs: true,
    });
    const eseg = store.objects.get(built.esegKey)!.bytes;
    const hot = unpackHotHeader(eseg.subarray(0, built.entry.hotHeaderLen));
    const typoSlice = hot.hotSlice(SEC_TYPO);
    expect(typoSlice).not.toBeNull();
    const typo = new TypoVocabV2(typoSlice!);

    // df=1 rare term is preserved and matched from 1-edit typo!
    expect(typo.candidates('zephyrcorx').some((c) => c.term === 'zephyrcorp')).toBe(true);
    // 3-letter term ("sql") is preserved and matched from 4-letter 1-edit typo ("sqla")!
    expect(typo.candidates('sqla').some((c) => c.term === 'sql')).toBe(true);
  });
});

describe('appendDeltaV2, tombstones, compactV2, gcV2 & clearIndexV2', () => {
  it('publishes a small delta tick in ONLY 2 Class A PUTs (inlineDocs + inline tombstones in CURRENT)', async () => {
    const store = memoryStoreV2();
    // Seed initial base segment (50 docs)
    const baseDocs = Array.from({ length: 50 }, (_, i) => makeItem(i));
    const r0 = await appendDeltaV2({
      schema: resolved,
      store,
      prefix: 'idx',
      name: 'items',
      upserts: baseDocs,
      inlineDocs: false,
      secondaryOrders: [[{ field: 'rating', dir: 'desc' }]],
    });
    expect(r0.manifest.docs).toBe(50);
    expect(r0.manifest.segments.length).toBe(1);
    expect(r0.segment!.inlineDocs).toBe(false);

    // Now run a realistic delta tick: 5 upserts (2 updates + 3 new) + 3 removes
    store.resetStats();
    const tick = await appendDeltaV2({
      schema: resolved,
      store,
      prefix: 'idx',
      name: 'items',
      upserts: [
        makeItem(0, { title: 'Updated item 0' }),
        makeItem(1, { title: 'Updated item 1' }),
        makeItem(50),
        makeItem(51),
        makeItem(52),
      ],
      removes: ['item-2', 'item-3', 'item-4'],
    });

    // ONLY 2 Class A PUTs total: 1 single-file delta `.eseg` (inlineDocs: true) + 1 conditional `CURRENT` swap!
    expect(store.stats.classA).toBe(2);
    expect(tick.segment!.inlineDocs).toBe(true);
    expect(tick.upserted).toBe(5);
    expect(tick.tombstoned).toBe(5); // items 0, 1, 2, 3, 4 tombstoned in base segment
    expect(tick.manifest.docs).toBe(50); // 50 - 5 + 5 = 50 live docs!
    expect(tick.manifest.segments.length).toBe(2);
    expect(tick.manifest.segments[1]!.inlineDeletes?.length).toBe(5);
    expect(tick.manifest.segments[1]!.deletesKey).toBeUndefined();

    // No-op remove (unknown ID) performs 0 Class A ops
    store.resetStats();
    const noop = await appendDeltaV2({
      schema: resolved,
      store,
      prefix: 'idx',
      name: 'items',
      removes: ['does-not-exist'],
    });
    expect(store.stats.classA).toBe(0);
    expect(noop.tombstoned).toBe(0);
  });

  it('spills tombstones to an immutable Roaring .del object once they exceed inlineTombstoneMaxBytes', async () => {
    const store = memoryStoreV2();
    const docs = Array.from({ length: 100 }, (_, i) => makeItem(i));
    await appendDeltaV2({ schema: resolved, store, prefix: 'idx', name: 'items', upserts: docs });

    const removes = Array.from({ length: 30 }, (_, i) => `item-${i}`);
    const res = await appendDeltaV2({
      schema: resolved,
      store,
      prefix: 'idx',
      name: 'items',
      removes,
      inlineTombstoneMaxBytes: 32, // force spill to external Roaring .del
    });

    const seg = res.manifest.segments[0]!;
    expect(seg.deleted).toBe(30);
    expect(seg.inlineDeletes).toBeUndefined();
    expect(seg.deletesKey).toMatch(/^del\./);
    expect(seg.deletesSize).toBeGreaterThan(0);

    const bm = await loadTombstonesV2(store, 'idx', seg);
    expect(bm.cardinality()).toBe(30);

    const live = await readLiveDocsV2(store, 'idx', seg, bm);
    expect(live.length).toBe(70);
    for (const item of live) {
      expect(removes).not.toContain(item.doc.id);
    }
  });

  it('compacts tiered deltas into a clean segment stripping tombstones, preserves secondary orders, and gcs old files', async () => {
    const store = memoryStoreV2();
    const secOrders = [[{ field: 'rating', dir: 'desc' as const }]];

    // Append 4 small delta batches (same tier -> planCompactionV2 with mergeFactor=4 picks all 4!)
    for (let batch = 0; batch < 4; batch++) {
      const docs = Array.from({ length: 15 }, (_, k) =>
        makeItem(batch * 10 + k, { title: `Batch ${batch} item ${batch * 10 + k}` }),
      );
      await appendDeltaV2({
        schema: resolved,
        store,
        prefix: 'idx',
        name: 'items',
        upserts: docs,
        secondaryOrders: secOrders,
      });
    }

    // Delete 5 more docs
    await appendDeltaV2({
      schema: resolved,
      store,
      prefix: 'idx',
      name: 'items',
      removes: ['item-0', 'item-1', 'item-2', 'item-3', 'item-4'],
    });

    const before = await loadManifestV2(store, 'idx', 'items', resolved.fingerprint);
    expect(before.manifest.segments.length).toBe(4);
    expect(before.manifest.docs).toBe(40); // IDs 0..44 = 45 unique minus 5 deleted = 40 live!

    const plan = planCompactionV2(before.manifest, { mergeFactor: 4 });
    expect(plan.length).toBe(1);
    expect(plan[0]!.length).toBe(4);

    // Compact (without explicitly passing secondaryOrders -> automatically inherited!)
    const compacted = await compactV2({
      schema: resolved,
      store,
      prefix: 'idx',
      name: 'items',
      policy: { mergeFactor: 4 },
      inlineDocs: false,
    });

    expect(compacted.compacted).toBe(true);
    expect(compacted.manifest.segments.length).toBe(1);
    expect(compacted.manifest.docs).toBe(40);
    expect(compacted.segment!.deleted).toBe(0);
    expect(compacted.segment!.secondaryOrders).toEqual([sortOrderKey(secOrders[0]!)]);
    expect(compacted.removedSegmentIds.length).toBe(4);

    // Verify all 40 live docs survived with their latest updated titles!
    const live = await readLiveDocsV2(store, 'idx', compacted.segment!);
    expect(live.length).toBe(40);
    const ids = new Set(live.map((x) => x.doc.id));
    expect(ids.has('item-0')).toBe(false);
    expect(ids.has('item-44')).toBe(true);
    // Overlapping item-12 was overwritten by batch 1
    expect(live.find((x) => x.doc.id === 'item-12')!.doc.title).toBe('Batch 1 item 12');

    // GC with future minAgeMs keeps everything (grace window)
    const gcGrace = await gcV2({
      store,
      prefix: 'idx',
      name: 'items',
      fingerprint: resolved.fingerprint,
      minAgeMs: 60_000,
    });
    expect(gcGrace.deleted.length).toBe(0);

    // GC with minAgeMs=0 removes the 4 old unreferenced .eseg segments, keeping only the new .eseg + .docs
    const gcNow = await gcV2({
      store,
      prefix: 'idx',
      name: 'items',
      fingerprint: resolved.fingerprint,
      minAgeMs: 0,
    });
    expect(gcNow.deleted.length).toBe(4);
    expect(gcNow.kept).toBe(2); // compacted .eseg + compacted .docs
    expect(store.objects.has(esegKeyV2('idx', compacted.segment!.id))).toBe(true);
    expect(store.objects.has(docsKeyV2('idx', compacted.segment!.id))).toBe(true);

    // clearIndexV2 + gcV2 empties the store cleanly
    const cleared = await clearIndexV2(store, 'idx', 'items', resolved.fingerprint);
    expect(cleared.docs).toBe(0);
    expect(cleared.segments.length).toBe(0);
    const gcFinal = await gcV2({
      store,
      prefix: 'idx',
      name: 'items',
      fingerprint: resolved.fingerprint,
    });
    expect(gcFinal.deleted.length).toBe(2);
    expect(gcFinal.kept).toBe(0);
  });

  it('preserves a concurrent delete that commits while compactV2 is running', async () => {
    const store = memoryStoreV2();
    const docs = Array.from({ length: 20 }, (_, i) => makeItem(i));
    await appendDeltaV2({ schema: resolved, store, prefix: 'idx', name: 'items', upserts: docs });

    // Intercept the first conditional PUT of CURRENT during compactV2 to simulate a concurrent remove!
    const origPutIf = store.putIf.bind(store);
    let injected = false;
    store.putIf = async (key, data, etag, opts) => {
      if (!injected && key === 'idx/CURRENT') {
        injected = true;
        // Concurrent writer removes item-7 right before compact commits!
        store.putIf = origPutIf;
        await appendDeltaV2({
          schema: resolved,
          store,
          prefix: 'idx',
          name: 'items',
          removes: ['item-7'],
        });
        // Now original compact attempt sees stale etag -> returns false and retries!
        return origPutIf(key, data, etag, opts);
      }
      return origPutIf(key, data, etag, opts);
    };

    const res = await compactV2({
      schema: resolved,
      store,
      prefix: 'idx',
      name: 'items',
      forceAll: true,
    });

    expect(res.compacted).toBe(true);
    expect(res.manifest.docs).toBe(19);
    expect(res.segment!.deleted).toBe(1);

    const live = await readLiveDocsV2(store, 'idx', res.segment!);
    expect(live.length).toBe(19);
    expect(live.some((x) => x.doc.id === 'item-7')).toBe(false);
  });

  it('compacts >130k documents without hitting V8 Math.min argument stack limits', async () => {
    const { deflateRawSync, inflateRawSync } = await import('node:zlib');
    const tinySchema = resolveSchema({
      id: 'id',
      fields: { t: { weight: 1 } },
      sortable: ['p'],
    });
    const store = memoryStoreV2();
    const compress = async (b: Uint8Array) => deflateRawSync(b, { level: 1 });
    const decompress = async (b: Uint8Array) => inflateRawSync(b);

    // 130,000 docs across 2 segments exceeds V8's ~120k Function.prototype.apply / spread arg limit
    const mkBatch = (start: number, count: number) => {
      const out = new Array<{ id: string; t: string; p: number }>(count);
      for (let i = 0; i < count; i++) {
        const id = start + i;
        out[i] = { id: String(id), t: 'a', p: id };
      }
      return out;
    };

    await appendDeltaV2({
      schema: tinySchema,
      store,
      prefix: 'big',
      name: 'big',
      upserts: mkBatch(0, 65_000),
      compress,
    });
    await appendDeltaV2({
      schema: tinySchema,
      store,
      prefix: 'big',
      name: 'big',
      upserts: mkBatch(65_000, 65_000),
      compress,
    });

    const res = await compactV2({
      schema: tinySchema,
      store,
      prefix: 'big',
      name: 'big',
      forceAll: true,
      compress,
      decompress,
    });

    expect(res.compacted).toBe(true);
    expect(res.manifest.docs).toBe(130_000);
    expect(res.manifest.segments.length).toBe(1);
    expect(res.segment!.stampMin).toBe(0);
    expect(res.segment!.stampMax).toBe(129_999);
  }, 30_000);

  it('planCompactionV2 greedily packs up to maxMergeSegments and drains interleaved small tiers while respecting maxSegmentDocs', async () => {
    const mkSeg = (id: string, docs: number, deleted = 0) => ({
      id,
      docs,
      deleted,
      esegSize: 1000,
      docsSize: 0,
      inlineDocs: true,
      hotHeaderLen: 500,
      stampMin: 0,
      stampMax: docs,
      dense: false,
      primarySort: [{ field: 'price', dir: 'desc' as const }],
      secondaryOrders: [],
      created: Date.now(),
    });

    // 1. 70 tiny Tier-0 segments + 1 huge base (500k docs) -> packs into 64 + 6 (not 4!), never touches base
    const segs1 = [
      ...Array.from({ length: 70 }, (_, i) => mkSeg(`d${70 - i}`, 10)),
      mkSeg('base', 500_000, 150_000), // >25% deleted, but live=350k > cap=100k -> must NOT be scheduled
    ];
    const plan1 = planCompactionV2(
      {
        format: 2,
        name: 'x',
        fingerprint: 'fp',
        generation: 1,
        nextStamp: 1,
        nextSegment: 100,
        docs: 350_700,
        segments: segs1,
        updated: 0,
      },
      { mergeFactor: 4, maxMergeSegments: 64, maxSegmentDocs: 100_000 },
    );
    expect(plan1.length).toBe(2);
    expect(plan1[0]!.length).toBe(64);
    expect(plan1[1]!.length).toBe(6);
    expect(plan1.flat()).not.toContain('base');

    // 2. Interleaved small Tier-0 and Tier-1 segments (no single-tier run >= 4, but 6 contiguous small segments <= cap)
    const segs2 = [
      mkSeg('d6', 20),
      mkSeg('d5', 5_000),
      mkSeg('d4', 30),
      mkSeg('d3', 6_000),
      mkSeg('d2', 15),
      mkSeg('d1', 4_500),
      mkSeg('base', 500_000),
    ];
    const plan2 = planCompactionV2(
      {
        format: 2,
        name: 'x',
        fingerprint: 'fp',
        generation: 1,
        nextStamp: 1,
        nextSegment: 10,
        docs: 515_565,
        segments: segs2,
        updated: 0,
      },
      { mergeFactor: 4, maxMergeSegments: 64, maxSegmentDocs: 100_000 },
    );
    expect(plan2).toEqual([['d1', 'd2', 'd3', 'd4', 'd5', 'd6']]);
  });

  it('SegmentsV2Index.compact({ maxSteps }) drains accumulated delta segments in one call', async () => {
    const { SegmentsV2Index } = await import('../src/v2/index.js');
    const store = memoryStoreV2();
    const idx = new SegmentsV2Index({ store, name: 'drain', schema: resolved.source, prefix: 'drain' });
    // Create 12 tiny delta segments
    for (let i = 0; i < 12; i++) {
      await idx.upsert([makeItem(i * 2), makeItem(i * 2 + 1)]);
    }
    expect((await idx.manifest(true)).segments.length).toBe(12);

    const res = await idx.compact({ maxSteps: 10, policy: { mergeFactor: 4, maxMergeSegments: 4 } });
    expect(res.compacted).toBe(true);
    expect(res.manifest.segments.length).toBe(3); // 12 -> 9 -> 6 -> 3 (< mergeFactor 4)
    expect(res.manifest.docs).toBe(24);
    expect(res.steps ?? 0).toBeGreaterThanOrEqual(3);
  });
});
