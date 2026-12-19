/** Property tests for the v2 dictionary (front-coded leaves) and the binary typo vocabulary. */
import { fuzzyTerms, typoBudget, FIRST_LETTER_MIN_LENGTH } from '@edge-search/core';
import { describe, expect, it } from 'vitest';
import { utf8 } from '../src/bytes.js';
import {
  compareUtf8Strings,
  DictIndexV2,
  DictLeafCache,
  DictWriterV2,
  encodeTypoVocab,
  lookupInLeaf,
  scanLeafPrefix,
  TypoVocabV2,
  type DictEntryV2,
} from '../src/v2/dict.js';
import { TermKind } from '../src/v2/format.js';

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

const ALPHABET = 'abcdeéñ日本z';

function randomTerm(r: () => number, maxLen: number): string {
  const len = 1 + Math.floor(r() * maxLen);
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[Math.floor(r() * r() * ALPHABET.length)];
  return s;
}

interface Built {
  idx: DictIndexV2;
  leaves: Uint8Array;
  entries: DictEntryV2[];
}

function build(terms: string[], seed = 1): Built {
  const r = rng(seed);
  const sorted = [...new Set(terms)].sort(compareUtf8Strings);
  const w = new DictWriterV2();
  const entries: DictEntryV2[] = [];
  let off = 0;
  for (const term of sorted) {
    const df = 1 + Math.floor(r() * 100_000);
    const len = Math.floor(r() * 3000);
    const maxImpact = Math.floor(r() * 65_536);
    const kind = [TermKind.Bp128Text, TermKind.Bp128Keyword, TermKind.RoaringKeyword][Math.floor(r() * 3)]!;
    w.add(term, df, len, maxImpact, kind);
    entries.push({ term, df, off, len, maxImpact, kind });
    off += len;
  }
  const out = w.finish();
  expect(out.terms).toBe(sorted.length);
  const idx = new DictIndexV2(out.dictIdx);
  expect(idx.leafCount).toBe(out.leaves);
  return { idx, leaves: out.dictLeaves, entries };
}

function leafOf(b: Built, i: number): Uint8Array {
  return b.leaves.subarray(b.idx.offsets[i]!, b.idx.offsets[i]! + b.idx.lengths[i]!);
}

function lookup(b: Built, term: string): DictEntryV2 | null {
  const u = utf8(term);
  const li = b.idx.leafFor(u);
  return li < 0 ? null : lookupInLeaf(leafOf(b, li), term, u);
}

function prefixScan(b: Built, prefix: string, limit: number): DictEntryV2[] {
  const u = utf8(prefix);
  const range = b.idx.leavesForPrefix(u);
  const out: DictEntryV2[] = [];
  if (!range) return out;
  for (let li = range[0]; li <= range[1]; li++) if (scanLeafPrefix(leafOf(b, li), u, out, limit)) break;
  return out;
}

describe('v2 dictionary round trip', () => {
  const sizes = [1, 15, 16, 17, 127, 128, 129, 3000];
  for (const n of sizes) {
    it(`${n} random UTF-8 terms: every lookup and prefix scan matches`, () => {
      const r = rng(n);
      const terms = Array.from({ length: n }, () => randomTerm(r, 12));
      const b = build(terms, n);
      for (const e of b.entries) expect(lookup(b, e.term)).toEqual(e);
      // Absent terms: before the first, between neighbours, after the last.
      const have = new Set(b.entries.map((e) => e.term));
      for (const probe of ['', '\u0001', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '￿', `${b.entries[0]!.term}a`]) {
        if (!have.has(probe)) expect(lookup(b, probe)).toBeNull();
      }
      for (let i = 0; i < 200; i++) {
        const t = randomTerm(r, 12);
        expect(lookup(b, t)).toEqual(have.has(t) ? b.entries.find((e) => e.term === t)! : null);
      }
      for (const prefix of ['a', 'ab', 'é', '日本', 'zz', 'abcde', 'q']) {
        const want = b.entries.filter((e) => e.term.startsWith(prefix));
        expect(prefixScan(b, prefix, 1e9)).toEqual(want);
        expect(prefixScan(b, prefix, 3)).toEqual(want.slice(0, 3));
      }
    });
  }

  it('long keys (> 255 shared bytes, > 512-byte scratch) round-trip', () => {
    const base = 'k'.repeat(300);
    const terms = [`${base}a`, `${base}b`, `${'x'.repeat(700)}`, `${'x'.repeat(700)}y`, 'a', `${base}`];
    const b = build(terms, 9);
    for (const e of b.entries) expect(lookup(b, e.term)).toEqual(e);
    expect(prefixScan(b, base, 100).map((e) => e.term)).toEqual([base, `${base}a`, `${base}b`]);
    expect(prefixScan(b, 'x'.repeat(650), 100).length).toBe(2);
  });

  it('rejects unsorted or duplicate terms', () => {
    const w = new DictWriterV2();
    w.add('b', 1, 1, 0, TermKind.Bp128Keyword);
    expect(() => w.add('b', 1, 1, 0, TermKind.Bp128Keyword)).toThrow(/ascending/);
    expect(() => w.add('a', 1, 1, 0, TermKind.Bp128Keyword)).toThrow(/ascending/);
  });

  it('an empty dictionary has no leaves', () => {
    const out = new DictWriterV2().finish();
    const idx = new DictIndexV2(out.dictIdx);
    expect(idx.leafCount).toBe(0);
    expect(idx.leafFor(utf8('a'))).toBe(-1);
    expect(idx.leavesForPrefix(utf8('a'))).toBeNull();
  });
});

describe('DictLeafCache', () => {
  it('evicts least recently used leaves beyond maxBytes', () => {
    const c = new DictLeafCache(10);
    c.set('a', new Uint8Array(4));
    c.set('b', new Uint8Array(4));
    expect(c.get('a')).toBeDefined(); // a is now most recent
    c.set('c', new Uint8Array(4)); // evicts b
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')).toBeDefined();
    c.set('a', new Uint8Array(6)); // replace accounts the old size
    expect(c.bytes).toBe(10);
    c.clear();
    expect(c.bytes).toBe(0);
    expect(c.get('a')).toBeUndefined();
  });
});

/** Reference ranking from `@edge-search/core` `fuzzyTerms` + the documented first-letter and ordering rules. */
function referenceCandidates(terms: string[], dfs: Map<string, number>, word: string, max: number, limit: number) {
  const budget = typoBudget(word.length);
  if (budget <= 0) return [];
  const found = fuzzyTerms(terms, word, budget).filter(([t]) => t !== word);
  const same = found.filter(([t]) => t[0] === word[0]);
  const sameBest = Math.min(...same.map(([, d]) => d));
  const allowCross = word.length >= FIRST_LETTER_MIN_LENGTH;
  return found
    .filter(([t, d]) => t[0] === word[0] || (allowCross && d <= sameBest))
    .map(([term, edits]) => ({ term, edits, df: dfs.get(term)!, same: term[0] === word[0] }))
    .sort((a, b) => a.edits - b.edits || Number(b.same) - Number(a.same) || b.df - a.df || (a.term < b.term ? -1 : 1))
    .slice(0, limit)
    .map(({ term, edits, df }) => ({ term, edits, df }))
    .slice(0, max === Infinity ? undefined : max);
}

function mutate(r: () => number, t: string): string {
  const chars = [...t];
  const op = Math.floor(r() * 4);
  const i = Math.floor(r() * chars.length);
  const c = 'abcdefghijklmnopqrstuvwxyz'[Math.floor(r() * 26)]!;
  if (op === 0) chars.splice(i, 1);
  else if (op === 1) chars.splice(i, 0, c);
  else if (op === 2) chars[i] = c;
  else if (i + 1 < chars.length) [chars[i], chars[i + 1]] = [chars[i + 1]!, chars[i]!];
  return chars.join('');
}

describe('TypoVocabV2', () => {
  // ≥ 4,096 terms so repeated lookups switch from bucket scans to the SymSpell tables (d=1 and d=2).
  const r = rng(42);
  const vocabSet = new Set<string>();
  while (vocabSet.size < 5000) {
    const len = 3 + Math.floor(r() * 10);
    let s = '';
    for (let i = 0; i < len; i++) s += 'abcdefghijklmnopqrst'[Math.floor(r() * r() * 20)];
    vocabSet.add(s);
  }
  vocabSet.add('café');
  vocabSet.add('naïve');
  const entries = [...vocabSet].map((t, i): [string, number] => [t, 1 + ((i * 7919) % 1000)]);
  const dfs = new Map(entries);
  const sortedTerms = [...vocabSet].sort();

  it('decodes terms in JS order with their dfs (ASCII and UTF-8)', () => {
    const v = new TypoVocabV2(encodeTypoVocab(entries));
    expect(v.terms).toEqual(sortedTerms);
    expect([...v.dfs]).toEqual(sortedTerms.map((t) => dfs.get(t)!));
  });

  it('decodes long terms and an empty vocabulary', () => {
    const long = 'q'.repeat(400);
    const v = new TypoVocabV2(
      encodeTypoVocab([
        [long, 3],
        [`${long}r`, 4],
        ['é'.repeat(200), 5],
      ]),
    );
    expect(v.terms).toEqual([long, `${long}r`, 'é'.repeat(200)]);
    const empty = new TypoVocabV2(encodeTypoVocab([]));
    expect(empty.terms).toEqual([]);
    expect(empty.candidates('hello')).toEqual([]);
  });

  it('bucket scans and SymSpell tables both match core fuzzyTerms exactly', () => {
    const queries: string[] = [];
    const qr = rng(7);
    for (let i = 0; i < 300; i++) {
      let w = sortedTerms[Math.floor(qr() * sortedTerms.length)]!;
      const edits = 1 + Math.floor(qr() * 2);
      for (let e = 0; e < edits; e++) w = mutate(qr, w);
      if (w.length > 0) queries.push(w);
    }
    queries.push('cafe', 'naive', 'abcdefghij', 'zzzz', 'a', 'ab');
    for (const pass of ['cold', 'warm'] as const) {
      // A fresh instance scans buckets on the first lookup; the same instance switches to SymSpell afterwards.
      const v = new TypoVocabV2(encodeTypoVocab(entries));
      if (pass === 'warm') {
        for (let i = 0; i < 3; i++) {
          v.candidates('abcdefghij');
          v.candidates('abcde');
        }
      }
      for (const q of queries) {
        const got = v.candidates(q, { maxCandidates: 1000 });
        expect(got, `${pass}: ${q}`).toEqual(referenceCandidates(sortedTerms, dfs, q, Infinity, 1000));
      }
    }
  });

  it('honours maxCandidates, firstLetter: false and maxEdits overrides', () => {
    const v = new TypoVocabV2(encodeTypoVocab(entries));
    const word = mutate(rng(1), sortedTerms[1234]!);
    expect(v.candidates(word, { maxCandidates: 2 }).length).toBeLessThanOrEqual(2);
    for (const c of v.candidates(word, { firstLetter: false, maxCandidates: 1000 })) expect(c.term[0]).toBe(word[0]);
    expect(v.candidates('abc', { maxEdits: 0 })).toEqual([]);
    // maxEdits > 2 falls back to core fuzzyTerms.
    const wide = v.candidates('abcdefgh', { maxEdits: 3, maxCandidates: 1000 });
    const ref = fuzzyTerms(sortedTerms, 'abcdefgh', 3).filter(([t]) => t !== 'abcdefgh');
    expect(new Set(wide.map((c) => c.term)).size).toBe(wide.length);
    for (const c of wide) expect(ref.some(([t, d]) => t === c.term && d === c.edits)).toBe(true);
  });
});
