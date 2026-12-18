/** Round-trip property tests for BP128 postings across field counts, block/superblock boundaries and gap sizes. */
import { describe, expect, it } from 'vitest';
import { ByteWriter } from '../src/bytes.js';
import {
  bp128PayloadBytes,
  createBlockScratch,
  decodeBp128Block,
  encodeBp128Postings,
  packBits,
  SkipTableView,
  TFN_STEP_V2,
  unpackBP128Docs,
} from '../src/v2/bp128.js';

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

type Gaps = 'dense' | 'sparse' | 'huge';

function makeTerm(seed: number, df: number, nf: number, gaps: Gaps) {
  const r = rng(seed);
  const docs = new Int32Array(df);
  const masks = new Uint32Array(df);
  const tfns: number[] = [];
  let cur = -1;
  const maxGap = gaps === 'dense' ? 1 : gaps === 'sparse' ? 300 : Math.floor(0x7ffffff0 / Math.max(1, df));
  for (let i = 0; i < df; i++) {
    cur += gaps === 'dense' ? 1 : 1 + Math.floor(r() * maxGap);
    docs[i] = cur;
    if (nf > 0) {
      let m = 0;
      while (m === 0) for (let f = 0; f < nf; f++) if (r() < 0.3) m |= 1 << f;
      masks[i] = m >>> 0;
      for (let f = 0; f < nf; f++) if (m & (1 << f)) tfns.push(1 + Math.floor(r() * 255));
    }
  }
  return { docs, masks, tfns };
}

/** Decodes every block of an encoded posting and returns docs + scores in order. */
function decodeAll(buf: Uint8Array, df: number, nf: number, fieldMul: Float64Array | null) {
  const lay = SkipTableView.layout(df, nf);
  const docs: number[] = [];
  const scores: number[] = [];
  const scratch = createBlockScratch();
  if (lay.nBlocks <= 1) {
    decodeBp128Block(buf, 0, df, -1, nf, fieldMul, scratch);
    for (let k = 0; k < scratch.count; k++) {
      docs.push(scratch.docs[k]!);
      scores.push(scratch.scores[k]!);
    }
    expect(scratch.lastDoc).toBe(docs[docs.length - 1]);
    return { docs, scores };
  }
  const skip = new SkipTableView(df, nf, buf, 0, buf, lay.l0Bytes);
  for (let b = 0; b < lay.nBlocks; b++) {
    const [start] = skip.blockDataRange(b);
    decodeBp128Block(buf, lay.dataRelOffset + start, skip.blockCount(b), skip.blockPrevLast(b), nf, fieldMul, scratch);
    expect(scratch.lastDoc).toBe(skip.l1LastDoc(b));
    for (let k = 0; k < scratch.count; k++) {
      docs.push(scratch.docs[k]!);
      scores.push(scratch.scores[k]!);
    }
  }
  return { docs, scores };
}

describe('BP128 postings round trip', () => {
  const DFS = [1, 2, 127, 128, 129, 255, 256, 257, 64 * 128, 64 * 128 + 1];
  const NFS = [0, 1, 2, 3, 4, 5, 7, 8, 9, 16, 17, 32];
  for (const nf of NFS) {
    for (const gaps of ['dense', 'sparse', 'huge'] as const) {
      it(`nf=${nf} ${gaps} gaps across block / superblock boundaries`, () => {
        for (const df of DFS) {
          const t = makeTerm(df * 31 + nf, df, nf, gaps);
          const weights = Array.from({ length: nf }, (_, i) => 1 + (i % 3));
          const w = new ByteWriter(1024);
          const { bytesWritten } = encodeBp128Postings(nf > 0 ? t : { docs: t.docs }, nf, weights, w);
          const buf = w.finish();
          expect(bytesWritten).toBe(buf.length);

          const fieldMul = nf > 0 ? Float64Array.from(weights, (x) => 2 * x * TFN_STEP_V2) : null;
          const got = decodeAll(buf, df, nf, fieldMul);
          expect(got.docs).toEqual([...t.docs]);
          if (fieldMul) {
            let tp = 0;
            for (let i = 0; i < df; i++) {
              let s = 0;
              for (let f = 0; f < nf; f++) if (t.masks[i]! & (1 << f)) s += fieldMul[f]! * t.tfns[tp++]!;
              expect(got.scores[i]).toBeCloseTo(s, 9);
            }
          }
          // Doc-only decoding of a text posting yields the same docs.
          expect(decodeAll(buf, df, nf, null).docs).toEqual([...t.docs]);
        }
      });
    }
  }

  it('empty input writes nothing', () => {
    const w = new ByteWriter(16);
    expect(encodeBp128Postings({ docs: [] }, 0, [], w)).toEqual({ maxImpact: 0, bytesWritten: 0 });
    expect(w.length).toBe(0);
  });
});

describe('packBits / unpackBP128Docs', () => {
  it('round-trips every bit width 0..31 at boundary counts with maximal deltas', () => {
    const r = rng(5);
    for (let bits = 0; bits <= 31; bits++) {
      for (const count of [1, 7, 8, 9, 127, 128]) {
        const max = bits === 0 ? 0 : 2 ** bits - 1;
        const deltas = new Uint32Array(128);
        // Keep the running doc id below 2^31 (docs decode into an Int32Array).
        const cap = Math.min(max, Math.floor(0x7fffffff / count) - 1);
        for (let i = 0; i < count; i++) deltas[i] = i === 0 ? cap : Math.floor(r() * (cap + 1));
        const out = new Uint8Array(1 + bp128PayloadBytes(count, bits) + 8);
        out[0] = bits;
        const written = packBits(deltas, count, bits, out, 1);
        expect(written).toBe(bp128PayloadBytes(count, bits));
        const docs = new Int32Array(128);
        expect(unpackBP128Docs(out, 0, count, -1, docs)).toBe(1 + written);
        let d = -1;
        for (let i = 0; i < count; i++) {
          d += deltas[i]! + 1;
          expect(docs[i]).toBe(d);
        }
      }
    }
  });
});
