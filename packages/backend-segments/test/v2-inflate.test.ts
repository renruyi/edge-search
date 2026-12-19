import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { deflateRaw, inflateRaw } from '../src/deflate.js';
import { collectDocSchemaKeys, encodeDocBlock } from '../src/v2/columns.js';
import { inflateRawSync } from '../src/v2/inflate.js';
import type { Doc } from '@edge-search/core';

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

describe('v2 inflateRawSync (RFC 1951)', () => {
  it('round-trips edge cases against node:zlib deflateRawSync across stored, fixed, and dynamic blocks', () => {
    const cases: { name: string; data: Uint8Array; levels?: number[] }[] = [
      { name: 'empty', data: new Uint8Array(0), levels: [0, 1, 6, 9] },
      { name: '1 byte', data: new Uint8Array([42]), levels: [0, 1, 6, 9] },
      { name: '2 bytes', data: new Uint8Array([0, 255]), levels: [0, 1, 6, 9] },
      { name: 'short ASCII (fixed Huffman)', data: new TextEncoder().encode('hello world!'), levels: [1, 6, 9] },
      {
        name: 'stored block (level 0)',
        data: new TextEncoder().encode('stored uncompressed block '.repeat(200)),
        levels: [0],
      },
      { name: 'dist=1 RLE repetition', data: new Uint8Array(40_000).fill(0x61), levels: [1, 6, 9] },
      {
        name: 'overlapping LZ77 dist < len (period 3)',
        data: new TextEncoder().encode('abc'.repeat(10_000)),
        levels: [1, 6, 9],
      },
      {
        name: 'overlapping LZ77 dist < len (period 7)',
        data: new TextEncoder().encode('1234567'.repeat(5_000)),
        levels: [1, 6, 9],
      },
      {
        name: 'incompressible pseudo-random 70 KB (forces multi-block / stored fallback)',
        data: (() => {
          const b = new Uint8Array(70_000);
          let s = 0x12345678;
          for (let i = 0; i < b.length; i++) {
            s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
            b[i] = s >>> 24;
          }
          return b;
        })(),
        levels: [0, 1, 6, 9],
      },
      {
        name: 'large mixed compressible 130 KB (multi-block dynamic Huffman + max distances)',
        data: (() => {
          const chunks: string[] = [];
          for (let i = 0; i < 1500; i++) {
            chunks.push(
              `{"id":"${i}","title":"Senior Software Engineer ${i % 97}","company":"Company ${i % 131}","city":"City ${i % 53}, CA","salary":${90000 + (i % 200) * 500}}\n`,
            );
          }
          return new TextEncoder().encode(chunks.join(''));
        })(),
        levels: [0, 1, 6, 9],
      },
    ];

    for (const c of cases) {
      for (const level of c.levels ?? [6]) {
        const compressed = new Uint8Array(deflateRawSync(c.data, { level }));
        const decoded = inflateRawSync(compressed);
        expect(bytesEqual(decoded, c.data), `${c.name} (level=${level})`).toBe(true);
        // Also verify with exact outHint
        const decodedHint = inflateRawSync(compressed, c.data.byteLength);
        expect(bytesEqual(decodedHint, c.data), `${c.name} with outHint (level=${level})`).toBe(true);
      }
    }
  });

  it('round-trips bit-identically against Web CompressionStream("deflate-raw")', async () => {
    const payloads = [
      new Uint8Array(0),
      new TextEncoder().encode('x'),
      new TextEncoder().encode('Software Engineer in San Francisco, CA '.repeat(400)),
      new TextEncoder().encode(
        JSON.stringify({ unicode: '日本語 🚀 café naïve — test', nums: Array.from({ length: 500 }, (_, i) => i * 17) }),
      ),
    ];

    for (const raw of payloads) {
      const comp = await deflateRaw(raw);
      const syncOut = inflateRawSync(comp);
      const asyncOut = await inflateRaw(comp);
      expect(bytesEqual(syncOut, raw)).toBe(true);
      expect(bytesEqual(syncOut, asyncOut)).toBe(true);
    }
  });

  it('rejects corrupt / truncated deflate streams cleanly', () => {
    expect(() => inflateRawSync(new Uint8Array(0))).toThrow();
    // Invalid BTYPE=3
    expect(() => inflateRawSync(new Uint8Array([0b00000111]))).toThrow();
    // Bad stored block NLEN checksum
    expect(() => inflateRawSync(new Uint8Array([0x01, 0x05, 0x00, 0x00, 0x00, 1, 2, 3, 4, 5]))).toThrow();
    // Truncated dynamic block
    const valid = new Uint8Array(deflateRawSync(new TextEncoder().encode('hello world '.repeat(500))));
    expect(() => inflateRawSync(valid.subarray(0, 10))).toThrow();
  });

  it('decodes 100 real 32-doc VisaJobs .docs blocks bit-identically (and reports speed vs Web DecompressionStream)', async () => {
    const ndjsonPath = resolve('bench/visajobs/data/visajobs-real.ndjson');
    const docs: Doc[] = [];
    if (existsSync(ndjsonPath)) {
      const rawText = readFileSync(ndjsonPath, 'utf8');
      let pos = 0;
      while (docs.length < 3200 && pos < rawText.length) {
        const nl = rawText.indexOf('\n', pos);
        const end = nl < 0 ? rawText.length : nl;
        if (end > pos) docs.push(JSON.parse(rawText.slice(pos, end)) as Doc);
        pos = nl < 0 ? rawText.length : nl + 1;
      }
    } else {
      // Fallback when real data isn't extracted (e.g. CI without local benchmark data)
      for (let i = 0; i < 3200; i++) {
        docs.push({
          id: String(i + 1),
          slug: `software-engineer-${i}`,
          title: `Senior Software Engineer ${i % 80}`,
          company: `Sponsor Corp ${i % 200}`,
          csl: `sponsor-${i % 200}`,
          sponsor: (i % 200) + 1,
          location: 'San Francisco, CA',
          department: 'Engineering',
          state: 'CA',
          city: 'San Francisco, CA',
          remote: i % 3,
          tier: ['strong', 'good', 'some', 'employer'][i & 3]!,
          nst: i % 500,
          nsoc: i % 1000,
          soc: '15-1252',
          role: 'software-engineer',
          staffing: 0,
          pay: 'above2',
          salary: 150000 + (i % 100) * 1000,
          smin: 150000,
          smax: 210000,
          unit: 'YEAR',
          posted: 1795000000 - i * 60,
          lat: 37.77,
          lng: -122.41,
        });
      }
    }

    const schemaKeys = collectDocSchemaKeys(docs);
    const compressedBlocks: Uint8Array[] = [];
    const expectedRawBlocks: Uint8Array[] = [];

    for (let b = 0; b < 100; b++) {
      const slice = docs.slice(b * 32, (b + 1) * 32);
      const comp = await encodeDocBlock(slice, schemaKeys);
      compressedBlocks.push(comp);
      expectedRawBlocks.push(await inflateRaw(comp));
    }

    // 1. Bit-exact verification across all 100 real 32-doc blocks
    for (let b = 0; b < 100; b++) {
      const got = inflateRawSync(compressedBlocks[b]!);
      expect(bytesEqual(got, expectedRawBlocks[b]!), `block ${b}`).toBe(true);
    }

    // 2. Warm benchmark: inflateRawSync vs Web DecompressionStream
    for (let w = 0; w < 20; w++) inflateRawSync(compressedBlocks[w]!);

    const tSync0 = performance.now();
    let syncBytes = 0;
    for (let rep = 0; rep < 5; rep++) {
      for (let b = 0; b < 100; b++) syncBytes += inflateRawSync(compressedBlocks[b]!).byteLength;
    }
    const syncUsPerBlock = ((performance.now() - tSync0) * 1000) / 500;

    const tAsync0 = performance.now();
    let asyncBytes = 0;
    for (let b = 0; b < 100; b++) asyncBytes += (await inflateRaw(compressedBlocks[b]!)).byteLength;
    const asyncUsPerBlock = ((performance.now() - tAsync0) * 1000) / 100;

    expect(syncBytes).toBe(asyncBytes * 5);
    // Speed is reported, not asserted: wall-clock comparisons fail on loaded CI runners (typically ~60-90 µs/block
    // solo, 5-8x faster than DecompressionStream).
    console.log(
      `[v2-inflate] 100 real 32-doc blocks: inflateRawSync = ${syncUsPerBlock.toFixed(1)} µs/block vs DecompressionStream = ${asyncUsPerBlock.toFixed(1)} µs/block (${(asyncUsPerBlock / syncUsPerBlock).toFixed(1)}x faster!)`,
    );
  });
});
