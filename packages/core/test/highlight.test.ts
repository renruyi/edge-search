import { describe, expect, it } from 'vitest';
import { annotate, createAnalyzer, escapeHtml, highlight, makeMatcher, termMatches } from '../src/index.js';

const an = createAnalyzer();

describe('highlight', () => {
  it('marks matched words, keeps the original text and escapes HTML', () => {
    const m = makeMatcher(['engineer']);
    expect(highlight('Senior Engineers & <b>Managers</b>', an, m)).toBe(
      'Senior <mark>Engineers</mark> &amp; &lt;b&gt;Managers&lt;/b&gt;',
    );
    expect(highlight('Plain text', an, m)).toBeNull();
    expect(highlight('', an, m)).toBeNull();
  });

  it('escapes quotes, and honours custom markers and escapeHtml: false', () => {
    const m = makeMatcher(['x']);
    expect(highlight(`it's "x"`, an, m, { pre: '[', post: ']' })).toBe('it&#39;s &quot;[x]&quot;');
    expect(highlight('a<b x', an, m, { escapeHtml: false, pre: '*', post: '*' })).toBe('a<b *x*');
    expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
  });

  it('matches by prefix as well as exactly', () => {
    const m = makeMatcher([], ['eng']);
    expect(termMatches(m, 'engine')).toBe(true);
    expect(termMatches(m, 'ingot')).toBe(false);
    expect(highlight('engine room', an, m)).toBe('<mark>engine</mark> room');
  });

  it('cuts long texts to the window with the most matches and marks omissions', () => {
    const words = Array.from({ length: 100 }, (_, i) => `w${i}`);
    words[10] = 'needle';
    words[70] = 'needle';
    words[72] = 'needle';
    const text = words.join(' ');
    const out = highlight(text, an, makeMatcher(['needle']), { snippetWords: 10 })!;
    expect(out.startsWith('…')).toBe(true);
    expect(out.endsWith('…')).toBe(true);
    expect(out.match(/<mark>/g)).toHaveLength(2);
    expect(out).toContain('w69 <mark>needle</mark> w71 <mark>needle</mark>');
    // a match near the start needs no leading ellipsis
    const head = highlight(text, an, makeMatcher(['w0']), { snippetWords: 5 })!;
    expect(head.startsWith('<mark>w0</mark>')).toBe(true);
    expect(head.endsWith('…')).toBe(true);
    // no limit with snippetWords: 0
    expect(highlight(text, an, makeMatcher(['w99']), { snippetWords: 0 })).toBe(
      text.replace('w99', '<mark>w99</mark>'),
    );
  });

  it('the snippet never loses its match, wherever it sits (property)', () => {
    for (let pos = 0; pos < 60; pos++) {
      const words = Array.from({ length: 60 }, (_, i) => (i === pos ? 'needle' : `w${i}`));
      const out = highlight(words.join(' '), an, makeMatcher(['needle']), { snippetWords: 7 })!;
      expect(out).toContain('<mark>needle</mark>');
      expect(out.replace(/<\/?mark>|…/g, '').split(' ').length).toBeLessThanOrEqual(7);
    }
  });

  it('keeps non-ASCII text and stop-word positions intact', () => {
    const m = makeMatcher(['cafe']);
    expect(highlight('the Café of the year', an, m)).toBe('the <mark>Café</mark> of the year');
  });
});

describe('annotate', () => {
  const doc = { title: 'Senior engineer', tags: ['go', 'engineering', null], body: 'nothing here', n: 5 };
  const m = makeMatcher(['engineer']);

  it('returns nothing unless highlights or matches are requested', () => {
    expect(annotate(doc, ['title'], an, m, {})).toEqual({});
  });

  it('collects highlights and matched terms per text field, skipping empty fields', () => {
    const r = annotate(doc, ['title', 'tags', 'body', 'missing'], an, m, { highlight: true, matches: true });
    expect(r.highlights).toEqual({ title: 'Senior <mark>engineer</mark>' });
    expect(r.matches).toEqual({ title: ['engineer'] });
  });

  it('joins array values and honours highlight.fields', () => {
    const m2 = makeMatcher(['go']);
    expect(annotate(doc, ['title', 'tags'], an, m2, { highlight: true }).highlights).toEqual({
      tags: '<mark>go</mark> · engineering',
    });
    expect(annotate(doc, ['title', 'tags'], an, m2, { highlight: { fields: ['title'] } }).highlights).toEqual({});
  });

  it('works without a stored document', () => {
    expect(annotate(undefined, ['title'], an, m, { highlight: true, matches: true })).toEqual({
      highlights: {},
      matches: {},
    });
  });
});
