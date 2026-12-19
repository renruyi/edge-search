import { describe, expect, it } from 'vitest';
import { createAnalyzer, hash53, normalize, shardOf, stem, tokenize } from '../src/index.js';

describe('analyzer options', () => {
  it('cjk bigrams index overlapping pairs, with offsets, and single characters as unigrams', () => {
    const a = createAnalyzer({ cjk: 'bigrams' });
    expect(a.terms('视频编辑')).toEqual(['视频', '频编', '编辑']);
    expect(a.terms('猫')).toEqual(['猫']);
    expect(a.words('hello 视频编').map((w) => [w.term, w.start, w.end])).toEqual([
      ['hello', 0, 5],
      ['视频', 6, 8],
      ['频编', 7, 9],
    ]);
    // astral characters count as one character, offsets are in UTF-16 units
    expect(a.words('𠀀𠀁𠀂').map((w) => [w.start, w.end])).toEqual([
      [0, 4],
      [2, 6],
    ]);
  });

  it('cjk words (default) splits runs with the dictionary segmenter and leaves Latin text alone', () => {
    const terms = createAnalyzer().terms('abc 视频编辑软件 def');
    expect(terms[0]).toBe('abc');
    expect(terms.at(-1)).toBe('def');
    expect(terms.length).toBeGreaterThan(2);
  });

  it('stop words can be replaced or disabled, and words() keeps them with a null term', () => {
    expect(createAnalyzer({ stopWords: false }).terms('the cat')).toEqual(['the', 'cat']);
    expect(createAnalyzer({ stopWords: ['Cat'] }).terms('the cat')).toEqual(['the']);
    expect(
      createAnalyzer()
        .words('the cat')
        .map((w) => w.term),
    ).toEqual([null, 'cat']);
  });

  it('stemming can be turned off', () => {
    expect(createAnalyzer({ stemming: false }).terms('agents companies')).toEqual(['agents', 'companies']);
    expect(createAnalyzer().terms('agents companies')).toEqual(['agent', 'company']);
  });

  it('synonyms are normalized and stemmed, merged, never include the key itself, and ignore stop-word keys', () => {
    const a = createAnalyzer({
      synonyms: { Engineers: ['developer', 'Programmers', 'engineer'], the: ['x'] },
    });
    expect(a.synonyms('engineer')).toEqual(['developer', 'programmer']);
    expect(a.synonyms('unknown')).toEqual([]);
    expect(a.synonyms('the')).toEqual([]);
    expect(a.options.synonyms).toEqual({ engineer: ['developer', 'programmer'] });
  });

  it('re-tokenizing the joined terms only re-applies the light stemmer', () => {
    for (const text of ['Senior Engineers, hiring!', 'café Résumé', 'C++ and C#', '2024-05-01 v1.2.3', '视频 editor']) {
      const t = tokenize(text);
      expect(tokenize(t.join(' '))).toEqual(t.map((x) => stem(x)));
    }
  });

  it('normalize folds case and accents', () => {
    expect(normalize('Café ÉCOLE')).toBe('cafe ecole');
  });
});

describe('hash53 / shardOf', () => {
  it('is deterministic, seed-sensitive and a 53-bit integer', () => {
    for (const s of ['', 'a', 'job-12345', '视频']) {
      const h = hash53(s);
      expect(h).toBe(hash53(s));
      expect(Number.isSafeInteger(h)).toBe(true);
      expect(h).toBeGreaterThanOrEqual(0);
    }
    expect(hash53('a', 1)).not.toBe(hash53('a', 0));
  });

  it('shardOf stays in range, is stable, and spreads ids roughly evenly', () => {
    expect(shardOf('x', 1)).toBe(0);
    expect(shardOf('x', 0)).toBe(0);
    const n = 8;
    const counts = new Array<number>(n).fill(0);
    for (let i = 0; i < 8000; i++) {
      const s = shardOf(`id-${i}`, n);
      expect(s).toBe(shardOf(`id-${i}`, n));
      counts[s]!++;
    }
    for (const c of counts) expect(c).toBeGreaterThan(800);
  });
});
