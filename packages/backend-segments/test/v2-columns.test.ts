/** Property tests for packed facet lanes and auto-narrowed sort columns. */
import { compareValues } from '@edge-search/core';
import { describe, expect, it } from 'vitest';
import {
  countPackedFacetsArray,
  countPackedFacetsRoaring,
  decodeFacetValueTables,
  decodeStringTable,
  encodeFacetColumns,
  encodeSortColumn,
  readPackedFacetOrd,
  readWideFacetDoc,
  SortColumnView,
} from '../src/v2/columns.js';
import { SortColKind } from '../src/v2/format.js';
import { RoaringBitmap } from '../src/v2/roaring.js';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('packed facet lanes', () => {
  // Cardinalities chosen to land on 1..7-bit shared lanes, 8-bit, 16-bit lanes, with and without nulls.
  const CARDS = [1, 2, 3, 4, 7, 8, 100, 255, 256, 300, 5000];
  const n = 2500;
  const r = rng(3);
  const fields = CARDS.flatMap((card, i) =>
    [false, true].map((withNull) => {
      const vals = Array.from({ length: n }, (_, d) =>
        withNull && r() < 0.2 ? null : `f${i}v${d < card ? d : Math.floor(r() * card)}`,
      );
      return { field: `f${i}${withNull ? 'n' : ''}`, values: vals };
    }),
  );
  const tags = Array.from({ length: n }, () => ['x', 'y', 'z', 'w'].filter(() => r() < 0.4));
  const enc = encodeFacetColumns(n, [...fields, { field: 'tags', values: tags }]);
  const tables = decodeFacetValueTables(enc.fvBytes);

  it('every lane and the value tables round-trip', () => {
    expect(enc.packedMeta.lanes.length).toBe(fields.length);
    const widths = new Set(enc.packedMeta.lanes.map((l) => l.bitWidth));
    for (const w of [1, 2, 8, 16]) expect(widths.has(w), `bit width ${w}`).toBe(true);
    for (const lane of enc.packedMeta.lanes) {
      const src = fields.find((f) => f.field === lane.field)!;
      const t = tables.get(lane.field)!;
      for (let d = 0; d < n; d++) {
        const ord = readPackedFacetOrd(enc.packedBytes, enc.packedMeta.recordBytes, lane, d);
        expect(ord < 0 ? null : t.values[ord]).toBe(src.values[d]);
      }
      const want = new Map<string, number>();
      for (const v of src.values) if (v !== null) want.set(v, (want.get(v) ?? 0) + 1);
      const got = new Map<string, number>();
      t.values.forEach((v, i) => {
        if (t.counts[i]! > 0) got.set(v, t.counts[i]!);
      });
      expect(got).toEqual(want);
    }
  });

  it('multi-valued wide column round-trips', () => {
    const wm = enc.wideMeta.find((w) => w.field === 'tags')!;
    expect(wm.multiValued).toBe(true);
    const col = enc.wideCols.get('tags')!;
    const dv = new DataView(col.buffer, col.byteOffset, col.byteLength);
    const t = tables.get('tags')!;
    for (let d = 0; d < n; d++) {
      const got: string[] = [];
      readWideFacetDoc(dv, enc.wideMulti.get('tags') ?? null, d, (o) => got.push(t.values[o]!));
      expect(got.sort()).toEqual([...tags[d]!].sort());
    }
  });

  it('array and Roaring histograms match naive counts for one lane and for all lanes', () => {
    const docs = Array.from({ length: n }, (_, i) => i).filter(() => r() < 0.3);
    const naive = (field: string) => {
      const t = tables.get(field)!;
      const src = fields.find((f) => f.field === field)!;
      const h = new Uint32Array(t.values.length);
      for (const d of docs) {
        const v = src.values[d];
        if (v !== null) h[t.values.indexOf(v!)]!++;
      }
      return h;
    };
    const lanes = enc.packedMeta.lanes;
    for (const lane of lanes) {
      const card = tables.get(lane.field)!.values.length;
      const a = [new Uint32Array(card)];
      countPackedFacetsArray(enc.packedBytes, enc.packedMeta.recordBytes, [lane], docs, docs.length, a);
      expect(a[0]).toEqual(naive(lane.field));
    }
    const all = lanes.map((l) => new Uint32Array(tables.get(l.field)!.values.length));
    countPackedFacetsArray(enc.packedBytes, enc.packedMeta.recordBytes, lanes, docs, docs.length, all);
    const viaRoaring = lanes.map((l) => new Uint32Array(tables.get(l.field)!.values.length));
    countPackedFacetsRoaring(
      enc.packedBytes,
      enc.packedMeta.recordBytes,
      lanes,
      RoaringBitmap.fromSorted(docs),
      viaRoaring,
    );
    lanes.forEach((l, i) => {
      expect(all[i]).toEqual(naive(l.field));
      expect(viaRoaring[i]).toEqual(naive(l.field));
    });
    // Empty inputs are no-ops.
    countPackedFacetsArray(enc.packedBytes, enc.packedMeta.recordBytes, lanes, docs, 0, all);
    countPackedFacetsRoaring(enc.packedBytes, enc.packedMeta.recordBytes, lanes, RoaringBitmap.EMPTY, all);
    lanes.forEach((l, i) => expect(all[i]).toEqual(naive(l.field)));
  });
});

describe('sort columns', () => {
  const cases: Array<[string, Array<number | string | null>, SortColKind]> = [
    ['all null', [null, null, null], SortColKind.U16],
    ['u16 boundary', [0, 65534, null, 7], SortColKind.U16],
    ['u32 (65535 needs it)', [65535, 0, null, 0xfffffffe], SortColKind.U32],
    ['i32', [-1, 2147483647, -2147483647, null], SortColKind.I32],
    ['f64 fractions', [0.5, -1e-300, 1e300, null], SortColKind.F64],
    ['f64 beyond i32', [-2147483648, 1, null], SortColKind.F64],
    ['string ranks', ['b', 'a', null, 'Z', 'é', 'a'], SortColKind.Str],
    ['mixed', [3, 'x', null, -1.5, 'a', 'x'], SortColKind.Mixed],
  ];
  for (const [label, values, kind] of cases) {
    it(`${label} → kind ${kind}`, () => {
      const enc = encodeSortColumn('f', values);
      expect(enc.meta.kind).toBe(kind);
      const view = new SortColumnView(enc.meta, enc.bytes, enc.stringTable ? decodeStringTable(enc.stringTable) : null);
      values.forEach((v, d) => {
        expect(view.getValue(d)).toBe(v);
        expect(view.getNumber(d)).toBe(typeof v === 'number' ? v : Number.NaN);
      });
      if (kind === SortColKind.Str) {
        // Ranks order like compareValues, 0 = null.
        for (let a = 0; a < values.length; a++) {
          for (let b = 0; b < values.length; b++) {
            const ra = view.getStringRank(a);
            const rb = view.getStringRank(b);
            if (values[a] === null) expect(ra).toBe(0);
            else if (values[b] !== null)
              expect(Math.sign(ra - rb)).toBe(Math.sign(compareValues(values[a], values[b])));
          }
        }
      }
    });
  }
});
