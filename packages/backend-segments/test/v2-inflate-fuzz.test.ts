/** Seeded fuzzing of `inflateRawSync`: round trips at every zlib level/strategy and corrupted / truncated streams. */
import { SearchError } from '@edge-search/core';
import { constants, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { inflateRawSync } from '../src/v2/inflate.js';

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

function corpus(r: () => number, n: number): Uint8Array {
  const out = new Uint8Array(n);
  const mode = Math.floor(r() * 3);
  for (let i = 0; i < n; i++) {
    if (mode === 0) {
      out[i] = Math.floor(r() * 256); // incompressible
    } else if (mode === 1) {
      out[i] = 97 + Math.floor(r() * r() * 26); // skewed text
    } else {
      out[i] = i > 300 && r() < 0.9 ? out[i - 1 - Math.floor(r() * 300)]! : Math.floor(r() * 256); // long matches
    }
  }
  return out;
}

const SIZES = [0, 1, 2, 255, 256, 257, 32_767, 32_768, 32_769, 70_000];

describe('inflateRawSync fuzz', () => {
  it('round-trips random inputs at every level and strategy', () => {
    const r = rng(11);
    const strategies = [
      constants.Z_DEFAULT_STRATEGY,
      constants.Z_FILTERED,
      constants.Z_HUFFMAN_ONLY,
      constants.Z_RLE,
      constants.Z_FIXED,
    ];
    for (const size of SIZES) {
      const data = corpus(r, size);
      for (let level = 0; level <= 9; level += 3) {
        for (const strategy of strategies) {
          const z = new Uint8Array(deflateRawSync(data, { level, strategy }));
          expect(
            Buffer.from(inflateRawSync(z)).equals(Buffer.from(data)),
            `size ${size} level ${level} s ${strategy}`,
          ).toBe(true);
          // Output-size hints smaller and larger than the result still work.
          expect(inflateRawSync(z, 1).length).toBe(size);
          expect(inflateRawSync(z, size + 1000).length).toBe(size);
        }
      }
    }
  });

  it('corrupted or truncated streams either decode or throw a SearchError (never hang or throw anything else)', () => {
    const r = rng(99);
    let threw = 0;
    for (let iter = 0; iter < 600; iter++) {
      const data = corpus(r, 1 + Math.floor(r() * 5000));
      const z = new Uint8Array(deflateRawSync(data, { level: Math.floor(r() * 10) }));
      const bad = z.slice();
      const op = iter % 3;
      let input: Uint8Array;
      if (op === 0) {
        input = bad.subarray(0, Math.floor(r() * bad.length)); // truncation
      } else if (op === 1) {
        for (let k = 0; k < 1 + Math.floor(r() * 4); k++) {
          const at = Math.floor(r() * bad.length);
          bad[at] = bad[at]! ^ (1 << Math.floor(r() * 8));
        }
        input = bad; // bit flips
      } else {
        for (let k = 0; k < 8; k++) bad[Math.floor(r() * bad.length)] = Math.floor(r() * 256);
        input = bad; // random bytes
      }
      try {
        const out = inflateRawSync(input);
        expect(out).toBeInstanceOf(Uint8Array);
      } catch (e) {
        threw++;
        expect(e, `iteration ${iter}`).toBeInstanceOf(SearchError);
      }
    }
    expect(threw).toBeGreaterThan(100);
  });
});
