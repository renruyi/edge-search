import { describe, expect, it } from 'vitest';
import { encodeFacetColumns, encodeSortColumn, SortColumnView, type FacetValueTable } from '../src/v2/columns.js';
import {
  assembleEseg,
  FORMAT_V2,
  SEC_COL_FACETS,
  SEC_FV,
  secColFacet,
  secColFacetMulti,
  secColSort,
  secSortStrings,
  type SegmentMetaV2,
} from '../src/v2/format.js';
import { RoaringBitmap } from '../src/v2/roaring.js';
import {
  computeMultiSegmentRollups,
  computeRollups,
  mergeRollups,
  rollupViewFromEseg,
  type RollupSegmentView,
  type RollupSpecs,
} from '../src/v2/rollup.js';
import { BlobPackReader, BlobPackWriter, decodeBlobPointer, encodeBlobPointer } from '../src/v2/blob-pack.js';
import { memoryStoreV2, PageReaderV2, SharedPageCacheV2 } from '../src/v2/store.js';

interface SyntheticRow {
  region: string | null;
  category: string | null;
  tier: string;
  mode: string;
  org: string;
  tags: string[];
  score: number;
  ts: number;
}

function buildView(rows: readonly SyntheticRow[], includeWide = true): RollupSegmentView {
  const n = rows.length;
  const facets = encodeFacetColumns(n, [
    { field: 'region', values: rows.map((r) => r.region) },
    { field: 'category', values: rows.map((r) => r.category) },
    { field: 'tier', values: rows.map((r) => r.tier) },
    { field: 'mode', values: rows.map((r) => r.mode) },
    ...(includeWide ? [{ field: 'tags', values: rows.map((r) => r.tags) }] : []),
  ]);

  const facetTables = new Map<string, FacetValueTable>();
  for (const t of facets.tables) facetTables.set(t.field, t);

  const wideFacets = new Map<string, { col: Uint8Array; multi?: Uint8Array | null }>();
  for (const wm of facets.wideMeta) {
    const col = facets.wideCols.get(wm.field);
    if (col) wideFacets.set(wm.field, { col, multi: facets.wideMulti.get(wm.field) ?? null });
  }

  const orgEnc = encodeSortColumn(
    'org',
    rows.map((r) => r.org),
  );
  const scoreEnc = encodeSortColumn(
    'score',
    rows.map((r) => r.score),
  );
  const tsEnc = encodeSortColumn(
    'ts',
    rows.map((r) => r.ts),
  );

  // Decode string table from orgEnc via sort column view (decodeStringTable equivalent)
  const orgStrings = [...new Set(rows.map((r) => r.org))].sort();
  const sortCols = new Map<string, SortColumnView>([
    ['org', new SortColumnView(orgEnc.meta, orgEnc.bytes, orgStrings)],
    ['score', new SortColumnView(scoreEnc.meta, scoreEnc.bytes)],
    ['ts', new SortColumnView(tsEnc.meta, tsEnc.bytes)],
  ]);

  return {
    docs: n,
    packedFacets: facets.packedMeta,
    packedBytes: facets.packedBytes,
    facetTables,
    wideFacets,
    sortCols,
  };
}

describe('v2 rollup engine', () => {
  const NOW = 1_795_000_000;
  const DAY = 86_400;

  const sampleRows: SyntheticRow[] = [
    {
      region: 'CA',
      category: 'eng',
      tier: 'A',
      mode: 'remote',
      org: 'acme',
      tags: ['ts', 'rust'],
      score: 100,
      ts: NOW - 1_000,
    },
    {
      region: 'CA',
      category: 'eng',
      tier: 'A',
      mode: 'onsite',
      org: 'acme',
      tags: ['ts'],
      score: 120,
      ts: NOW - 2 * DAY,
    },
    {
      region: 'CA',
      category: 'eng',
      tier: 'B',
      mode: 'remote',
      org: 'beta',
      tags: ['go', 'rust'],
      score: 90,
      ts: NOW - 5 * DAY,
    },
    {
      region: 'CA',
      category: 'ops',
      tier: 'A',
      mode: 'hybrid',
      org: 'beta',
      tags: ['k8s'],
      score: 80,
      ts: NOW - 10 * DAY,
    },
    {
      region: 'NY',
      category: 'eng',
      tier: 'A',
      mode: 'remote',
      org: 'gamma',
      tags: ['ts', 'go'],
      score: 110,
      ts: NOW - 20 * DAY,
    },
    { region: 'NY', category: 'ops', tier: 'C', mode: 'onsite', org: 'acme', tags: [], score: 60, ts: NOW - 40 * DAY },
    {
      region: null,
      category: 'eng',
      tier: 'B',
      mode: 'remote',
      org: 'delta',
      tags: ['python'],
      score: 95,
      ts: NOW - 3 * DAY,
    },
    {
      region: 'TX',
      category: null,
      tier: 'A',
      mode: 'onsite',
      org: 'acme',
      tags: ['sql'],
      score: 75,
      ts: NOW - 6 * DAY,
    },
  ];

  it('computes exact 1D, 2D, 3D + distinctField + filters + omitEmpty + minCount in one pass', () => {
    const view = buildView(sampleRows);
    const remoteMask = RoaringBitmap.fromSorted([0, 2, 4, 6]);

    const specs: RollupSpecs = {
      groups: [
        { name: 'byRegion', groupBy: ['region'] },
        { name: 'byRegionNoEmpty', groupBy: ['region'], omitEmpty: true },
        { name: 'byRegionCat', groupBy: ['region', 'category'], omitEmpty: true },
        { name: 'byRegionCatDistinctOrg', groupBy: ['region', 'category'], distinctField: 'org', omitEmpty: true },
        { name: 'remoteByCat', groupBy: ['category'], where: remoteMask, omitEmpty: true },
        { name: 'tierAByRegion', groupBy: ['region'], whereEq: [{ field: 'tier', value: 'A' }], omitEmpty: true },
        { name: 'byTag', groupBy: ['tags'], omitEmpty: true },
        { name: 'byRegionMin2', groupBy: ['region'], omitEmpty: true, minCount: 2 },
      ],
      timeBuckets: [
        {
          name: 'freshness',
          field: 'ts',
          now: NOW,
          windows: [
            { label: '1d', span: DAY },
            { label: '7d', span: 7 * DAY },
            { label: '30d', span: 30 * DAY },
          ],
          bucketWidth: DAY,
          minValue: NOW - 10 * DAY,
        },
        {
          name: 'remoteFreshness',
          field: 'ts',
          now: NOW,
          whereEq: [{ field: 'mode', value: 'remote' }],
          windows: [{ label: '7d', span: 7 * DAY }],
        },
      ],
    };

    const res = computeRollups(view, specs);
    expect(res.liveDocs).toBe(8);

    // 1D fast path (with and without empty)
    expect(res.groups.byRegion!.buckets.get('CA')?.count).toBe(4);
    expect(res.groups.byRegion!.buckets.get('NY')?.count).toBe(2);
    expect(res.groups.byRegion!.buckets.get('TX')?.count).toBe(1);
    expect(res.groups.byRegion!.buckets.get('')?.count).toBe(1);
    expect(res.groups.byRegionNoEmpty!.buckets.has('')).toBe(false);

    // 2D fast path
    expect(res.groups.byRegionCat!.buckets.get('CA\0eng')?.count).toBe(3);
    expect(res.groups.byRegionCat!.buckets.get('CA\0ops')?.count).toBe(1);
    expect(res.groups.byRegionCat!.buckets.get('NY\0eng')?.count).toBe(1);
    expect(res.groups.byRegionCat!.buckets.get('NY\0ops')?.count).toBe(1);
    expect(res.groups.byRegionCat!.buckets.size).toBe(4);

    // 2D + distinctField (CA+eng has 3 rows across 2 distinct orgs: acme, beta)
    const caEng = res.groups.byRegionCatDistinctOrg!.buckets.get('CA\0eng')!;
    expect(caEng.count).toBe(3);
    expect(caEng.distinctCount).toBe(2);
    expect([...caEng.distinctValues!].sort()).toEqual(['acme', 'beta']);

    // RoaringBitmap filter
    expect(res.groups.remoteByCat!.totalMatched).toBe(4);
    expect(res.groups.remoteByCat!.buckets.get('eng')?.count).toBe(4);

    // Inline equality filter
    expect(res.groups.tierAByRegion!.buckets.get('CA')?.count).toBe(3);
    expect(res.groups.tierAByRegion!.buckets.get('NY')?.count).toBe(1);
    expect(res.groups.tierAByRegion!.buckets.get('TX')?.count).toBe(1);

    // Multi-valued wide facet rollup
    expect(res.groups.byTag!.buckets.get('ts')?.count).toBe(3);
    expect(res.groups.byTag!.buckets.get('rust')?.count).toBe(2);
    expect(res.groups.byTag!.buckets.get('go')?.count).toBe(2);
    expect(res.groups.byTag!.buckets.get('k8s')?.count).toBe(1);

    // minCount pruning
    expect([...res.groups.byRegionMin2!.buckets.keys()].sort()).toEqual(['CA', 'NY']);

    // Time windows & fixed daily buckets
    expect(res.timeBuckets.freshness!.total).toBe(8);
    expect(res.timeBuckets.freshness!.windows).toEqual({ '1d': 1, '7d': 5, '30d': 7 });
    expect(res.timeBuckets.freshness!.buckets.size).toBe(6); // 6 distinct days within 10d floor
    expect(res.timeBuckets.remoteFreshness!.windows).toEqual({ '7d': 3 });
  });

  it('excludes tombstoned documents and merges rollups losslessly across base + delta segments', () => {
    const baseView = buildView(sampleRows);
    const deltaRows: SyntheticRow[] = [
      // Replaces tombstoned doc 2 (same org 'beta' in CA/eng) + adds brand new org 'omega' in CA/eng & TX/eng
      {
        region: 'CA',
        category: 'eng',
        tier: 'A',
        mode: 'remote',
        org: 'beta',
        tags: ['rust'],
        score: 130,
        ts: NOW - 500,
      },
      {
        region: 'CA',
        category: 'eng',
        tier: 'A',
        mode: 'remote',
        org: 'omega',
        tags: ['ts'],
        score: 140,
        ts: NOW - 200,
      },
      {
        region: 'TX',
        category: 'eng',
        tier: 'B',
        mode: 'hybrid',
        org: 'omega',
        tags: ['go'],
        score: 105,
        ts: NOW - DAY,
      },
    ];
    const deltaView = buildView(deltaRows);

    // Tombstone doc 1 (CA/eng/acme), doc 2 (CA/eng/beta), doc 5 (NY/ops/acme) in base
    const baseTombs = RoaringBitmap.fromSorted([1, 2, 5]);

    const specs: RollupSpecs = {
      groups: [
        { name: 'byRegionCat', groupBy: ['region', 'category'], distinctField: 'org', omitEmpty: true, minCount: 2 },
        { name: 'byRegion', groupBy: ['region'], omitEmpty: true },
      ],
      timeBuckets: [
        {
          name: 'fresh',
          field: 'ts',
          now: NOW,
          windows: [
            { label: '1d', span: DAY },
            { label: '7d', span: 7 * DAY },
          ],
        },
      ],
    };

    const merged = computeMultiSegmentRollups([{ view: baseView, tombstones: baseTombs }, { view: deltaView }], specs);

    // Base live = 8 - 3 = 5, delta live = 3 => 8 live total
    expect(merged.liveDocs).toBe(8);

    // CA/eng: base live has doc 0 (acme); delta has beta + omega => count 3, distinct orgs = 3 (acme, beta, omega)
    const caEng = merged.groups.byRegionCat!.buckets.get('CA\0eng')!;
    expect(caEng.count).toBe(3);
    expect(caEng.distinctCount).toBe(3);
    expect([...caEng.distinctValues!].sort()).toEqual(['acme', 'beta', 'omega']);

    // Groups with count < 2 (CA/ops=1, NY/eng=1, TX/eng=1) pruned ONLY after global merge
    expect([...merged.groups.byRegionCat!.buckets.keys()]).toEqual(['CA\0eng']);

    // byRegion totals: CA = 2 (base) + 2 (delta) = 4, NY = 1, TX = 1 (base) + 1 (delta) = 2
    expect(merged.groups.byRegion!.buckets.get('CA')?.count).toBe(4);
    expect(merged.groups.byRegion!.buckets.get('NY')?.count).toBe(1);
    expect(merged.groups.byRegion!.buckets.get('TX')?.count).toBe(2);

    // Time windows across both segments
    expect(merged.timeBuckets.fresh!.windows['1d']).toBe(4); // doc 0 + delta 0, 1, 2 (NOW-DAY >= NOW-DAY)
    expect(merged.timeBuckets.fresh!.windows['7d']).toBe(6);

    // Verify Set<number> tombstones & manual mergeRollups match identically
    const p1 = computeRollups(
      baseView,
      { groups: [{ name: 'byRegion', groupBy: ['region'], omitEmpty: true }] },
      new Set([1, 2, 5]),
    );
    const p2 = computeRollups(deltaView, { groups: [{ name: 'byRegion', groupBy: ['region'], omitEmpty: true }] });
    const manual = mergeRollups([p1, p2]);
    expect(manual.groups.byRegion!.buckets.get('CA')?.count).toBe(4);
    expect(manual.groups.byRegion!.buckets.get('TX')?.count).toBe(2);
  });

  it('unpacks a real assembled .eseg bundle via rollupViewFromEseg', () => {
    const n = sampleRows.length;
    const facets = encodeFacetColumns(n, [
      { field: 'region', values: sampleRows.map((r) => r.region) },
      { field: 'category', values: sampleRows.map((r) => r.category) },
      { field: 'tags', values: sampleRows.map((r) => r.tags) },
    ]);
    const orgEnc = encodeSortColumn(
      'org',
      sampleRows.map((r) => r.org),
    );
    const tsEnc = encodeSortColumn(
      'ts',
      sampleRows.map((r) => r.ts),
    );

    const meta: SegmentMetaV2 = {
      format: FORMAT_V2,
      id: 'seg-rollup-test',
      docs: n,
      stampMin: 1,
      stampMax: n,
      dense: true,
      primarySort: [],
      secondaryOrders: [],
      textFields: [],
      avgLen: [],
      weights: [],
      packedFacets: facets.packedMeta,
      wideFacets: facets.wideMeta,
      sortCols: [orgEnc.meta, tsEnc.meta],
      zoneFields: [],
      hasGeo: false,
      docSchemaKeys: [],
      docBlockCount: 0,
      inlineDocs: false,
      dictTerms: 0,
      dictLeaves: 0,
      typoTerms: 0,
    };

    const coldSections: { name: string; data: Uint8Array }[] = [
      { name: SEC_COL_FACETS, data: facets.packedBytes },
      { name: secColSort('org'), data: orgEnc.bytes },
      { name: secSortStrings('org'), data: orgEnc.stringTable! },
      { name: secColSort('ts'), data: tsEnc.bytes },
    ];
    for (const wm of facets.wideMeta) {
      coldSections.push({ name: secColFacet(wm.field), data: facets.wideCols.get(wm.field)! });
      const mb = facets.wideMulti.get(wm.field);
      if (mb) coldSections.push({ name: secColFacetMulti(wm.field), data: mb });
    }

    const { bytes: eseg } = assembleEseg({
      meta,
      hotSections: [{ name: SEC_FV, data: facets.fvBytes }],
      coldSections,
    });

    const view = rollupViewFromEseg(eseg);
    const res = computeRollups(view, {
      groups: [
        { name: 'rc', groupBy: ['region', 'category'], distinctField: 'org', omitEmpty: true },
        { name: 'tags', groupBy: ['tags'], omitEmpty: true },
      ],
      timeBuckets: [{ name: 'ts', field: 'ts', now: NOW, windows: [{ label: '7d', span: 7 * DAY }] }],
    });

    expect(res.liveDocs).toBe(8);
    expect(res.groups.rc!.buckets.get('CA\0eng')?.count).toBe(3);
    expect(res.groups.rc!.buckets.get('CA\0eng')?.distinctCount).toBe(2);
    expect(res.groups.tags!.buckets.get('ts')?.count).toBe(3);
    expect(res.timeBuckets.ts!.windows['7d']).toBe(5);
  });

  it('scans 50,000 docs across 1D + 2D + time-buckets in a single pass with exact counts', () => {
    const N = 50_000;
    const regions = ['CA', 'TX', 'NY', 'WA', 'MA', 'IL', 'FL', 'GA', 'PA', 'VA'];
    const cats = ['eng', 'data', 'ops', 'pm', 'sales', 'design', 'health', 'fin'];
    const tiers = ['A', 'B', 'C', 'D'];
    const rows: SyntheticRow[] = new Array(N);
    for (let i = 0; i < N; i++) {
      rows[i] = {
        region: regions[i % regions.length]!,
        category: cats[Math.floor(i / regions.length) % cats.length]!,
        tier: tiers[i & 3]!,
        mode: i % 5 === 0 ? 'remote' : 'onsite',
        org: `org-${i % 200}`,
        tags: [],
        score: i % 500,
        ts: NOW - (i % 60) * DAY,
      };
    }
    const view = buildView(rows, false);
    const res = computeRollups(view, {
      groups: [
        { name: 'region', groupBy: ['region'] },
        { name: 'regionCat', groupBy: ['region', 'category'] },
        { name: 'tier', groupBy: ['tier'] },
      ],
      timeBuckets: [
        {
          name: 'age',
          field: 'ts',
          now: NOW,
          windows: [
            { label: '1d', span: DAY },
            { label: '7d', span: 7 * DAY },
            { label: '30d', span: 30 * DAY },
          ],
          bucketWidth: DAY,
        },
      ],
    });

    expect(res.liveDocs).toBe(N);
    expect(res.groups.region!.buckets.get('CA')?.count).toBe(5_000);
    expect(res.groups.regionCat!.buckets.size).toBe(regions.length * cats.length);
    expect(res.groups.tier!.buckets.get('A')?.count).toBe(12_500);
    expect(res.timeBuckets.age!.buckets.size).toBe(60);
    // Exact window counts (val >= now - span): each day offset d in [0, 60) holds N / 60 docs (rounded by i % 60).
    const perOffset = (d: number): number => Math.floor(N / 60) + (d < N % 60 ? 1 : 0);
    const upTo = (days: number): number =>
      Array.from({ length: days + 1 }, (_, d) => perOffset(d)).reduce((a, b) => a + b, 0);
    expect(res.timeBuckets.age!.windows['1d']).toBe(upTo(1));
    expect(res.timeBuckets.age!.windows['7d']).toBe(upTo(7));
    expect(res.timeBuckets.age!.windows['30d']).toBe(upTo(30));
    expect(res.timeBuckets.age!.total).toBe(N);
    // No wall-clock assertion: timing is machine-dependent and flaky under load / coverage.
  });
});

// ---- Realistic HTML blob generator for BlobPack tests --------------------------------------------------------------

function makeRealisticHtmlJob(i: number): string {
  const roles = [
    'Senior Software Engineer',
    'Staff ML Scientist',
    'Distributed Systems Engineer',
    'Product Manager',
    'Registered Nurse',
    'Quantitative Researcher',
  ];
  const cos = [
    'Acme Cloud Systems',
    'Northstar Robotics',
    'Meridian Health Partners',
    'Helios Semiconductor',
    'Cascade Financial',
  ];
  const cities = ['San Francisco, CA', 'Austin, TX', 'New York, NY', 'Seattle, WA', 'Boston, MA'];
  const role = roles[i % roles.length]!;
  const co = cos[i % cos.length]!;
  const city = cities[i % cities.length]!;
  return [
    `<article class="job-posting" data-req="REQ-${100000 + i}">`,
    `<h2>${role} — ${co} (${city})</h2>`,
    `<p>Join ${co}'s core platform organization to design, build, and operate high-throughput services handling millions of daily requests with strict reliability SLOs.</p>`,
    `<h3>Responsibilities</h3>`,
    `<ul>`,
    `<li>Architect low-latency indexing and storage components with deterministic memory budgets (req #${i}).</li>`,
    `<li>Collaborate with cross-functional engineering, product, and data science teams across ${city}.</li>`,
    `<li>Drive automated observability, benchmarking, and zero-downtime rollouts across global edge locations.</li>`,
    `<li>Mentor engineers through design reviews, production incident retrospectives, and code quality standards.</li>`,
    `</ul>`,
    `<h3>Qualifications</h3>`,
    `<ul>`,
    `<li>5+ years building production distributed systems in TypeScript, Rust, Go, or C++.</li>`,
    `<li>Strong understanding of columnar storage formats, compression, HTTP caching, and query optimization.</li>`,
    `<li>Compensation range: $${140 + (i % 80)},000 – $${210 + (i % 90)},000 base salary plus equity and comprehensive benefits.</li>`,
    `</ul>`,
    `</article>`,
  ].join('\n');
}

describe('v2 blob-pack store', () => {
  it('packs 128 HTML blobs into 1 immutable R2 PUT (128x Class A cut) with 1-GET range reads & high compression', async () => {
    const store = memoryStoreV2();
    const writer = new BlobPackWriter(store, { prefix: 'desc/', blockSize: 64 });

    const blobs = new Map<string, string>();
    for (let i = 0; i < 128; i++) {
      const key = `job/${1000 + i}`;
      const html = makeRealisticHtmlJob(i);
      blobs.set(key, html);
      writer.add(key, html);
    }

    const committed = await writer.commit();

    // Exactly ONE Class A PUT instead of 128!
    expect(store.stats.classA).toBe(1);
    expect(committed.itemCount).toBe(128);
    expect(committed.blockCount).toBe(2);
    expect(committed.packKey.startsWith('desc/')).toBe(true);
    expect(committed.packKey.endsWith('.bpk')).toBe(true);
    // Shared deflate-raw across 64 similar HTML descriptions compresses dramatically (> 6x!)
    expect(committed.compressionRatio).toBeGreaterThan(5);

    // Direct pointer round-trip: 1 SINGLE Range GET, 0 header/index reads!
    store.resetStats();
    const shared = new SharedPageCacheV2(4 << 20);
    const pages = new PageReaderV2(store, { shared });
    const reader = new BlobPackReader(pages);

    const ptr0 = committed.pointers.get('job/1000')!;
    const encodedPtr = encodeBlobPointer(ptr0);
    const decodedPtr = decodeBlobPointer(encodedPtr)!;
    expect(decodedPtr).toEqual({
      packKey: ptr0.packKey,
      blockOff: ptr0.blockOff,
      blockLen: ptr0.blockLen,
      itemIdx: ptr0.itemIdx,
    });

    const got0 = await reader.getTextByPointer(encodedPtr);
    expect(got0).toBe(blobs.get('job/1000'));
    expect(store.stats.classB).toBe(1);
    // Fetched ONLY block 0, not the whole pack!
    expect(store.stats.bytesRead).toBe(ptr0.blockLen);
    expect(store.stats.bytesRead).toBeLessThan(committed.packedBytes);

    // Second blob in the SAME compressed block hits PageReaderV2 LRU: ZERO extra R2 Class B ops!
    const got15 = await reader.getTextByPointer(committed.pointers.get('job/1015')!);
    expect(got15).toBe(blobs.get('job/1015'));
    expect(store.stats.classB).toBe(1);

    // Blob in block 1 costs 1 more Range GET
    const got99 = await reader.getTextByPointer(committed.pointers.get('job/1099')!);
    expect(got99).toBe(blobs.get('job/1099'));
    expect(store.stats.classB).toBe(2);
  });

  it('supports key-based directory lookup, missing keys, binary payloads, empty payloads, and batched coalesced reads', async () => {
    const store = memoryStoreV2();
    const writer = new BlobPackWriter(store, { prefix: 'aux/', blockSize: 32 });

    const binaryPayload = new Uint8Array([0, 1, 2, 255, 254, 128, 64, 13, 10, 0]);
    writer.add('empty', '');
    writer.add('bin/raw', binaryPayload);
    for (let i = 0; i < 95; i++) {
      writer.add(`doc:${i}`, makeRealisticHtmlJob(i));
    }
    const res = await writer.commit();
    expect(store.stats.classA).toBe(1);
    expect(res.blockCount).toBe(4); // ceil(97 / 32) = 4

    // Fresh reader: key-based lookup
    store.resetStats();
    const pages = new PageReaderV2(store, { shared: new SharedPageCacheV2(4 << 20) });
    const reader = new BlobPackReader(pages);

    expect(await reader.getText(res.packKey, 'empty')).toBe('');
    expect(await reader.get(res.packKey, 'bin/raw')).toEqual(binaryPayload);
    expect(await reader.getText(res.packKey, 'doc:77')).toBe(makeRealisticHtmlJob(77));
    expect(await reader.get(res.packKey, 'does-not-exist')).toBeNull();
    expect(await reader.getText(res.packKey, 'does-not-exist')).toBeNull();

    // Directory loaded once (header + dir) + only the 2 distinct blocks touched (block 0 and block 2)
    expect(store.stats.classB).toBe(4);

    // Subsequent lookup in already-loaded block & cached dir = 0 Class B!
    expect(await reader.getText(res.packKey, 'doc:78')).toBe(makeRealisticHtmlJob(78));
    expect(store.stats.classB).toBe(4);

    // Batch read across multiple blocks on a cold reader -> coalesced into 1 parallel wave!
    store.resetStats();
    const coldReader = new BlobPackReader(new PageReaderV2(store, { coalesceGap: 64 * 1024 }));
    const ptrs = [
      res.pointers.get('doc:0')!,
      res.pointers.get('doc:5')!, // same block 0 as doc:0
      res.pointers.get('doc:40')!, // block 1
      res.pointers.get('doc:90')!, // block 2
    ];
    const batch = await coldReader.getManyByPointer(ptrs);
    expect(batch.length).toBe(4);
    expect(new TextDecoder().decode(batch[0]!)).toBe(makeRealisticHtmlJob(0));
    expect(new TextDecoder().decode(batch[1]!)).toBe(makeRealisticHtmlJob(5));
    expect(new TextDecoder().decode(batch[2]!)).toBe(makeRealisticHtmlJob(40));
    expect(new TextDecoder().decode(batch[3]!)).toBe(makeRealisticHtmlJob(90));
    // Adjacent blocks within coalesceGap merge into a SINGLE R2 Class B GET!
    expect(store.stats.classB).toBe(1);
    expect(store.stats.rtts).toBe(1);

    // Malformed pointer decoding
    expect(decodeBlobPointer('no-hash')).toBeNull();
    expect(decodeBlobPointer('a.bpk#0:10:0')).toBeNull(); // offset < header
    expect(decodeBlobPointer('a.bpk#32:0:0')).toBeNull(); // len <= 0
    expect(decodeBlobPointer('a.bpk#32:10:-1')).toBeNull(); // itemIdx < 0
  });
});
