/**
 * The behaviour every SearchIndex backend must have. A backend runs this suite with a factory:
 *
 *   runContract('sqlite', async (schema, docs) => { const ix = …; await ix.upsert(docs); return ix; });
 *
 * Scores differ between backends, so the assertions are about order and sets, not numbers.
 */
import { describe, expect, it } from 'vitest';
import type { SearchIndex, SearchRequest, SearchSchema } from '../src/types.js';

export type Product = {
  id: string;
  name: string;
  title: string;
  tags: string[];
  description: string;
  category: string;
  rank: number;
  price?: number;
  /** Last update, days since 1970 (recency boosts). */
  updated?: number;
  /** Popularity (numeric boosts). */
  stars?: number;
  lat?: number;
  lng?: number;
  /** Last activity, epoch ms close to "now" (recency boosts with the default origin). */
  touched?: number;
};

export const schema: SearchSchema<Product> = {
  id: 'id',
  fields: { name: { weight: 5 }, title: { weight: 3 }, tags: { weight: 2 }, description: { weight: 1 } },
  filterable: ['tags', 'category'],
  facets: ['tags', 'category'],
  sortable: ['name', 'rank', 'price', 'updated', 'stars', 'touched'],
  geo: { lat: 'lat', lng: 'lng' },
  text: { synonyms: { film: ['video'] } },
};

export const products: Product[] = [
  { id: 'synthesia', name: 'Synthesia', title: 'AI video generation platform', tags: ['AI Avatars', 'Text to Video'], description: 'Create videos with AI avatars in 120 languages.', category: 'generator', rank: 3, price: 29, updated: 100, stars: 10, lat: 51.5072, lng: -0.1276 },
  { id: 'heygen', name: 'HeyGen', title: 'AI spokesperson videos', tags: ['AI Avatars'], description: 'Avatar videos and translation. Similar to Synthesia.', category: 'generator', rank: 1, price: 24, updated: 300, stars: 0, lat: 34.0522, lng: -118.2437 },
  { id: 'runway', name: 'Runway', title: 'Generative video', tags: ['Text to Video', 'Editing'], description: 'Gen-3 text to video model and an editor.', category: 'generator', rank: 2, price: 15, updated: 200, stars: 5000, lat: 40.7128, lng: -74.006 },
  { id: 'descript', name: 'Descript', title: 'Edit video by editing text', tags: ['Editing', 'Transcription'], description: 'Podcast and video editing, avatars not included.', category: 'editor', rank: 5, price: 12, updated: 50, stars: 3, lat: 37.7749, lng: -122.4194 },
  { id: 'avatar-studio', name: 'Avatar Studio', title: 'Photo avatars', tags: ['AI Avatars'], description: 'Photos into avatars.', category: 'generator', rank: 4, updated: 10, lat: 40.6782, lng: -73.9442 },
  { id: 'kling', name: 'Kling', title: '可灵 AI 视频生成', tags: ['Text to Video'], description: '快手推出的人工智能视频生成模型，支持文本生成视频。', category: 'generator', rank: 6, price: 10, updated: 290, stars: 1, lat: 39.9042, lng: 116.4074 },
]; // prettier-ignore

const T0 = Date.now();
products.forEach((p, i) => (p.touched = T0 - [5, 1, 3, 9, 2, 4][i]! * 3_600_000));

export type Factory = (s: SearchSchema<Product>, docs: Product[]) => Promise<SearchIndex<Product>>;

/** What a backend guarantees beyond the core contract. */
export interface Capabilities {
  /** Ties and empty queries come back in global insertion order (false for sharded indexes). Default true. */
  insertionOrder?: boolean;
  /** Ranks with corpus-wide statistics (false for sharded indexes, whose shards score locally). Default true. */
  globalStats?: boolean;
}

export function runContract(name: string, make: Factory, caps: Capabilities = {}): void {
  const order = caps.insertionOrder !== false;
  const stats = caps.globalStats !== false;
  describe(`SearchIndex contract: ${name}`, () => {
    const ids = async (b: SearchIndex<Product>, req: SearchRequest) => (await b.search(req)).hits.map((h) => h.id);

    it.skipIf(!stats)('ranks name > title > tags > description', async () => {
      const b = await make(schema, products);
      const r = await ids(b, { q: 'avatar' });
      expect(r[0]).toBe('avatar-studio');
      expect(r.at(-1)).toBe('descript');
      expect((await ids(b, { q: 'synthesia' }))[0]).toBe('synthesia');
    });

    it('tolerates typos, suggests corrections and completes the last word', async () => {
      const b = await make(schema, products);
      const typo = await b.search({ q: 'synthsia' });
      expect(typo.hits[0]?.id).toBe('synthesia');
      expect(typo.suggestion).toBe('synthesia');
      expect(await ids(b, { q: 'runwya' })).toContain('runway');
      expect((await ids(b, { q: 'desc' }))[0]).toBe('descript');
      expect(await ids(b, { q: 'desc', prefix: false })).toEqual([]);
      expect(await ids(b, { q: 'desc ' })).toEqual([]); // trailing space: the word is complete
      expect(await ids(b, { q: 'synthsia', fuzzy: false })).toEqual([]);
    });

    it('corrects a typo in the first letter when nothing with the right first letter fits', async () => {
      const b = await make(schema, products);
      // Swapped first two letters, and an extra first letter: candidates keyed by the typed second letter.
      const swap = await b.search({ q: 'ysnthesia' });
      expect(swap.hits[0]?.id).toBe('synthesia');
      expect(swap.suggestion).toBe('synthesia');
      expect((await b.search({ q: 'xsynthesia' })).hits[0]?.id).toBe('synthesia');
      // Words under 5 letters never get a first-letter correction; fuzzy: false turns typos off.
      expect(await ids(b, { q: 'xkling', fuzzy: false })).toEqual([]);
      expect(await ids(b, { q: 'ilng' })).toEqual([]);
    });

    it('requires every word, falls back to partial matches only when nothing matches all', async () => {
      const b = await make(schema, products);
      expect(await ids(b, { q: 'avatar podcast' })).toEqual(['descript']);
      const partial = await ids(b, { q: 'podcast zebra' });
      expect(partial).toEqual(['descript']);
      // Cursor paging stays in partial-match mode.
      const all = await ids(b, { q: 'avatar zebra', limit: 100 });
      expect(all.length).toBeGreaterThan(2);
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const r: Awaited<ReturnType<typeof b.search>> = await b.search({ q: 'avatar zebra', limit: 2, cursor });
        seen.push(...r.hits.map((h) => h.id));
        if (!r.cursor) break;
        cursor = r.cursor;
      }
      expect(seen.sort()).toEqual([...all].sort());
    });

    it('matches phrases in order and excludes words', async () => {
      const b = await make(schema, products);
      expect(await ids(b, { q: '"text to video"' })).toEqual(expect.arrayContaining(['runway', 'synthesia']));
      expect(await ids(b, { q: '"video text"' })).toEqual([]);
      const r = await ids(b, { q: 'avatar -photo' });
      expect(r).not.toContain('avatar-studio');
      expect(r).toContain('synthesia');
      expect(await ids(b, { q: '-video', filters: { category: ['generator'] } })).toEqual(['avatar-studio']);
    });

    it('applies synonyms and ignores stop-word-only queries', async () => {
      const b = await make(schema, products);
      expect(await ids(b, { q: 'film generation' })).toContain('synthesia');
      expect((await b.search({ q: 'the of' })).total).toBe(0);
    });

    it('segments CJK text', async () => {
      const b = await make(schema, products);
      expect(await ids(b, { q: '视频生成' })).toEqual(['kling']);
      expect(await ids(b, { q: '人工智能' })).toEqual(['kling']);
    });

    it('highlights matched words and reports matched terms', async () => {
      const b = await make(schema, products);
      const r = await b.search({ q: 'avatar', highlight: true, matches: true });
      const h = r.hits.find((x) => x.id === 'synthesia')!;
      expect(h.highlights?.description).toBe('Create videos with AI <mark>avatars</mark> in 120 languages.');
      expect(h.matches?.description).toEqual(['avatar']);
      const plain = (await b.search({ q: 'avatar' })).hits[0]!;
      expect(plain.highlights).toBeUndefined();
      expect(plain.matches).toBeUndefined();
      const pre = await b.search({ q: 'synth', highlight: { pre: '[', post: ']', fields: ['name'] } });
      expect(pre.hits[0]?.highlights).toEqual({ name: '[Synthesia]' });
    });

    it('filters (all / any / not / range) and counts facets over the whole match', async () => {
      const b = await make(schema, products);
      const r = await b.search({ filters: { tags: ['AI Avatars'] }, facets: ['tags', 'category'], limit: 1 });
      expect(r.hits).toHaveLength(1);
      // Counts must be exact whenever the response claims so (window-limited backends may extrapolate).
      if (r.totalExact) expect(r.total).toBe(3);
      if (r.facetsExact) {
        expect(Object.entries(r.facets.tags!)[0]).toEqual(['AI Avatars', 3]);
        expect(r.facets.category).toEqual({ generator: 3 });
      } else expect(Object.keys(r.facets.tags!)[0]).toBe('AI Avatars');
      expect(await ids(b, { q: 'video', filters: { tags: ['AI Avatars', 'Text to Video'] } })).toEqual(['synthesia']);
      expect(await ids(b, { filters: { category: 'editor' } })).toEqual(['descript']);
      expect((await ids(b, { filters: { tags: { any: ['Editing', 'Transcription'] } } })).sort()).toEqual([
        'descript',
        'runway',
      ]);
      expect(await ids(b, { filters: { category: { not: ['generator'] } } })).toEqual(['descript']);
      expect((await ids(b, { filters: { price: { gte: 12, lt: 25 } } })).sort()).toEqual([
        'descript',
        'heygen',
        'runway',
      ]);
      expect(await ids(b, { filters: { tags: { any: [] } } })).toHaveLength(products.length);
    });

    it('counts disjunctive facets without their own filter, in the same request', async () => {
      const b = await make(schema, products);
      const r = await b.search({
        filters: { category: 'editor' },
        facets: ['category', 'tags'],
        disjunctiveFacets: ['category'],
      });
      expect(r.hits.map((h) => h.id)).toEqual(['descript']);
      if (r.facetsExact) {
        expect(r.facets.category).toEqual({ generator: 5, editor: 1 }); // ignores category = editor
        expect(r.facets.tags).toEqual({ Editing: 1, Transcription: 1 }); // conjunctive: under every filter
      } else expect(Object.keys(r.facets.category!)).toEqual(['generator', 'editor']);
      // Two disjunctive facets with text: each is counted under the query and the other facet's filter.
      const t = await b.search({
        q: 'video',
        filters: { category: 'generator', tags: { any: ['Editing'] } },
        facets: ['tags', 'category'],
        disjunctiveFacets: true,
      });
      expect(t.hits.map((h) => h.id)).toEqual(['runway']);
      expect(Object.keys(t.facets)).toEqual(['tags', 'category']);
      if (t.facetsExact) {
        expect(t.facets.tags).toEqual({ 'Text to Video': 3, 'AI Avatars': 2, Editing: 1 });
        expect(t.facets.category).toEqual({ editor: 1, generator: 1 });
      } else expect(Object.keys(t.facets.tags!)).toContain('Editing');
      // Without a filter on its field, a disjunctive facet counts like a normal one.
      const plain = await b.search({ q: 'video', facets: ['category'] });
      const same = await b.search({ q: 'video', facets: ['category'], disjunctiveFacets: true });
      expect(same.facets).toEqual(plain.facets);
      await expect(b.search({ facets: ['tags'], disjunctiveFacets: ['category'] })).rejects.toThrow(/disjunctive/);
    });

    it('collapses results by a field: best hit per value, with the group size', async () => {
      const b = await make(schema, products);
      const groupsOf = (r: Awaited<ReturnType<typeof b.search>>) =>
        Object.fromEntries(r.hits.map((h) => [h.group?.value, h.group?.count]));
      // Text query: video matches 4 generators and 1 editor.
      const r = await b.search({ q: 'video', collapse: { field: 'category' } });
      expect(r.hits).toHaveLength(2);
      expect(r.total).toBe(2);
      expect(r.collapseExact).toBe(true);
      expect(groupsOf(r)).toEqual({ generator: 4, editor: 1 });
      expect(r.meta?.matches).toBeGreaterThanOrEqual(2); // matching documents (an estimate beyond the window)
      // The best hit of each group is the one an uncollapsed search ranks first.
      const plain = await ids(b, { q: 'video' });
      expect(r.hits.find((h) => h.group?.value === 'generator')?.id).toBe(plain.find((id) => id !== 'descript'));
      // Sorted: the best per group in sort order; pages and cursors walk groups.
      const sorted = { sort: [{ field: 'rank' }], collapse: { field: 'category' } };
      expect(await ids(b, sorted)).toEqual(['heygen', 'descript']);
      expect(await ids(b, { ...sorted, limit: 1, page: 2 })).toEqual(['descript']);
      const p1 = await b.search({ ...sorted, limit: 1 });
      expect(p1.hits.map((h) => h.id)).toEqual(['heygen']);
      const p2 = await b.search({ ...sorted, limit: 1, cursor: p1.cursor! });
      expect(p2.hits.map((h) => h.id)).toEqual(['descript']);
      expect(p2.cursor).toBeNull();
      // Arrays collapse on their first value; every document once.
      const tags = await b.search({ collapse: { field: 'tags' } });
      expect(groupsOf(tags)).toEqual({ 'AI Avatars': 3, 'Text to Video': 2, Editing: 1 });
      // Facets still count documents.
      const f = await b.search({ q: 'video', collapse: { field: 'category' }, facets: ['category'] });
      if (f.facetsExact) expect(f.facets.category).toEqual({ generator: 4, editor: 1 });
      // A cursor of an uncollapsed search does not fit a collapsed one.
      await expect(
        b.search({ ...sorted, cursor: (await b.search({ sort: [{ field: 'rank' }], limit: 1 })).cursor! }),
      ).rejects.toThrow(/cursor/);
      await expect(b.search({ collapse: { field: 'name' } })).rejects.toThrow(/filterable or a facet/);
      await expect(b.search({ collapse: { field: 'category', depth: 0 } })).rejects.toThrow(/depth/);
    });

    it('sorts (nulls last), pages and clamps', async () => {
      const b = await make(schema, products);
      expect(await ids(b, { sort: [{ field: 'rank' }] })).toEqual([
        'heygen',
        'runway',
        'synthesia',
        'avatar-studio',
        'descript',
        'kling',
      ]);
      expect(await ids(b, { sort: [{ field: 'name', dir: 'desc' }], limit: 2, page: 2 })).toEqual(['kling', 'heygen']);
      expect((await ids(b, { sort: [{ field: 'price', dir: 'desc' }] })).at(-1)).toBe('avatar-studio');
      expect((await ids(b, { sort: [{ field: 'price' }] })).at(-1)).toBe('avatar-studio');
      const sorted = await b.search({ sort: [{ field: 'rank' }], limit: 1 });
      expect(sorted.hits[0]?.sort).toEqual([1]);
      const last = await b.search({ limit: 2, page: 99 });
      expect(last).toMatchObject({ total: 6, pages: 3, page: 3, limit: 2 });
      expect(typeof last.took).toBe('number');
      expect(typeof last.version).toBe('string');
      await expect(b.search({ sort: [{ field: 'description' }] })).rejects.toThrow(/not sortable/);
    });

    it('pages with stable cursors', async () => {
      const b = await make(schema, products);
      for (const req of [{ q: 'video' }, { sort: [{ field: 'rank', dir: 'desc' as const }] }, {}]) {
        const all = await ids(b, { ...req, limit: 100 });
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 10; i++) {
          const r: Awaited<ReturnType<typeof b.search>> = await b.search({ ...req, limit: 2, cursor });
          seen.push(...r.hits.map((h) => h.id));
          if (!r.cursor) break;
          cursor = r.cursor;
        }
        expect(seen).toEqual(all);
      }
      const first = await b.search({ q: 'video', limit: 1 });
      await expect(b.search({ q: 'avatar', cursor: first.cursor! })).rejects.toThrow(/cursor/);
      await expect(b.search({ cursor: 'garbage' })).rejects.toThrow(/cursor/);
    });

    it('a cursor survives an insert before it', async () => {
      const b = await make(schema, products);
      const p1 = await b.search({ sort: [{ field: 'rank' }], limit: 2 });
      await b.upsert([{ ...products[0]!, id: 'early', name: 'Early', rank: 0 }]);
      const p2 = await b.search({ sort: [{ field: 'rank' }], limit: 2, cursor: p1.cursor! });
      expect(p2.hits.map((h) => h.id)).toEqual(['synthesia', 'avatar-studio']);
    });

    it('returns stored docs, projects fields and gets by id', async () => {
      const b = await make(schema, products);
      const r = await b.search({ q: 'heygen', fields: ['title'] });
      expect(r.hits[0]?.doc).toEqual({ title: 'AI spokesperson videos' });
      expect((await b.search({ q: 'heygen', fields: [] })).hits[0]?.doc).toBeUndefined();
      expect((await b.search({ q: 'heygen' })).hits[0]?.doc?.rank).toBe(1);
      expect((await b.get(['runway', 'nope'])).map((d) => d.name)).toEqual(['Runway']);
    });

    it('upserts replace by id and deletes remove', async () => {
      const b = await make(schema, products);
      await b.upsert([{ ...products[2]!, name: 'Runway ML', tags: ['Editing'] }]);
      expect(await b.count()).toBe(6);
      const t2v = await ids(b, { filters: { tags: ['Text to Video'] } });
      expect(order ? t2v : t2v.sort()).toEqual(['synthesia', 'kling'].sort((a, z) => (order ? 0 : a < z ? -1 : 1)));
      expect(await ids(b, { q: 'runway ml' })).toEqual(['runway']);
      const del = await b.remove(['synthesia', 'nope']);
      expect(del.count).toBe(1);
      expect(await b.count()).toBe(5);
      expect(await ids(b, { q: 'synthesia' })).toEqual(['heygen']);
    });

    it('handles repeated ids, empty writes and removed documents consistently', async () => {
      const b = await make(schema, products);
      expect((await b.upsert([])).count).toBe(0);
      expect((await b.remove([])).count).toBe(0);
      expect(await b.count()).toBe(6);
      // the same id twice in one batch: the last one wins and the document exists once
      await b.upsert([
        { ...products[1]!, name: 'Alphaone' },
        { ...products[1]!, name: 'Betatwo' },
      ]);
      expect(await b.count()).toBe(6);
      expect((await b.get(['heygen'])).map((d) => d.name)).toEqual(['Betatwo']);
      expect(await ids(b, { q: 'alphaone' })).toEqual([]);
      expect(await ids(b, { q: 'betatwo' })).toEqual(['heygen']);
      // a removed document leaves no trace in search, facets, totals or get
      await b.remove(['heygen', 'heygen']);
      expect(await b.get(['heygen'])).toEqual([]);
      const r = await b.search({ q: 'betatwo', facets: ['category'] });
      expect(r.hits).toEqual([]);
      expect(await b.count()).toBe(5);
      const all = await b.search({ facets: ['category'], limit: 1000 });
      expect(all.hits.map((h) => h.id)).not.toContain('heygen');
      if (all.totalExact) expect(all.total).toBe(5);
      if (all.facetsExact) expect(Object.values(all.facets.category ?? {}).reduce((a, c) => a + c, 0)).toBe(5);
      // and it can come back
      await b.upsert([products[1]!]);
      expect(await ids(b, { q: 'heygen' })).toEqual(['heygen']);
    });

    it('rejects a document without an id and keeps the index unchanged', async () => {
      const b = await make(schema, products);
      await expect(b.upsert([{ ...products[0]!, id: '' }])).rejects.toThrow();
      expect(await b.count()).toBe(6);
    });

    it('boosts recency with a bounded decay, and only reorders text queries', async () => {
      const b = await make(schema, products);
      const recency = { field: 'updated', origin: 300, scale: 10, decay: 0.1, weight: 1 };
      const boosted = await ids(b, { q: 'video', boost: { recency } });
      expect(boosted.slice(0, 2)).toEqual(['heygen', 'kling']);
      expect((await ids(b, { q: 'video', boost: false })).sort()).toEqual([...boosted].sort());
      // A moderate weight (0.3): an old exact name match still beats a fresh passing mention. (FTS5's BM25 saturates
      // field weights — the name match scores ≈ 1.7× the mention — so weights ≥ 0.5 can flip such pairs.)
      expect((await ids(b, { q: 'synthesia', boost: { recency: { ...recency, weight: 0.3 } } }))[0]).toBe('synthesia');
      // Sorted and empty queries ignore boosts.
      expect(await ids(b, { sort: [{ field: 'rank' }], boost: { recency } })).toEqual(
        await ids(b, { sort: [{ field: 'rank' }] }),
      );
      const scores = (await b.search({ q: 'video', boost: { recency } })).hits.map((h) => h.score);
      expect([...scores].sort((x, y) => y - x)).toEqual(scores);
    });

    it('boosts by a numeric field with a cap', async () => {
      const b = await make(schema, products);
      const plain = await ids(b, { q: 'video' });
      expect(await ids(b, { q: 'video', boost: { numeric: [{ field: 'stars', max: 0 }] } })).toEqual(plain);
      const r = await ids(b, { q: 'video', boost: { numeric: [{ field: 'stars', modifier: 'log1p', max: 3 }] } });
      if (stats) expect(r[0]).toBe('runway');
      // The cap bounds the effect: a tiny cap can't lift runway over a much better text match.
      const capped = await b.search({
        q: 'synthesia',
        boost: { numeric: [{ field: 'stars', modifier: 'log1p', max: 0.1 }] },
      });
      expect(capped.hits[0]?.id).toBe('synthesia');
      await expect(b.search({ q: 'video', boost: { numeric: [{ field: 'category' }] } })).rejects.toThrow(/sortable/);
    });

    it('pages boosted results with cursors', async () => {
      const b = await make(schema, products);
      const boost = {
        recency: { field: 'updated', origin: 300, scale: 50, weight: 0.8 },
        numeric: [{ field: 'stars', modifier: 'log1p' as const }],
      };
      const all = await ids(b, { q: 'video', boost, limit: 100 });
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const r: Awaited<ReturnType<typeof b.search>> = await b.search({ q: 'video', boost, limit: 2, cursor });
        seen.push(...r.hits.map((h) => h.id));
        if (!r.cursor) break;
        cursor = r.cursor;
      }
      expect(seen).toEqual(all);
    });

    it('pages boosted results with the default "now" origin: no repeats, no gaps, stable order', async () => {
      const b = await make(schema, products);
      // Origin defaults to the current time, which moves between pages; cursors must pin it.
      const boost = {
        recency: { field: 'touched', scale: 3_600_000, weight: 0.5 },
        numeric: [{ field: 'stars', modifier: 'log1p' as const, max: 0.3 }],
      };
      const seen: string[] = [];
      const scores: number[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 15));
        const r: Awaited<ReturnType<typeof b.search>> = await b.search({ q: 'video', boost, limit: 2, cursor });
        seen.push(...r.hits.map((h) => h.id));
        scores.push(...r.hits.map((h) => h.score));
        if (!r.cursor) break;
        cursor = r.cursor;
      }
      expect(new Set(seen).size).toBe(seen.length);
      expect([...seen].sort()).toEqual((await ids(b, { q: 'video', limit: 100 })).sort());
      expect(seen.length).toBeGreaterThanOrEqual(5); // ≥ 3 pages of 2
      expect([...scores].sort((x, y) => y - x)).toEqual(scores);
    });

    it('filters by radius and sorts by distance', async () => {
      const b = await make(schema, products);
      const nyc = { lat: 40.7128, lng: -74.006 };
      expect((await ids(b, { near: { ...nyc, radiusKm: 50 } })).sort()).toEqual(['avatar-studio', 'runway']);
      const r = await b.search({ near: { ...nyc, radiusKm: 1000 }, sort: [{ field: '_distance' }] });
      expect(r.hits.map((h) => h.id)).toEqual(['runway', 'avatar-studio']);
      expect(r.hits[0]?.distanceKm).toBe(0);
      expect(r.hits[1]?.distanceKm).toBeGreaterThan(5);
      expect(r.hits[1]?.distanceKm).toBeLessThan(10);
      expect(await ids(b, { q: 'video', near: { lat: 34.05, lng: -118.25, radiusKm: 100 } })).toEqual(['heygen']);
      const world = await b.search({ near: { ...nyc, radiusKm: 20000 }, sort: [{ field: '_distance', dir: 'desc' }] });
      expect(world.total).toBe(6);
      expect(world.hits[0]?.id).toBe('kling');
      await expect(b.search({ sort: [{ field: '_distance' }] })).rejects.toThrow(/near/);
      await expect(b.search({ near: { ...nyc, radiusKm: -1 } })).rejects.toThrow(/radius/);
    });

    it('rejects filters, facets and sorts on undeclared fields', async () => {
      const b = await make(schema, products);
      await expect(b.search({ filters: { description: ['x'] } })).rejects.toThrow(/not filterable/);
      await expect(b.search({ facets: ['name'] })).rejects.toThrow(/not a facet/);
      await expect(b.search({ filters: { tags: { gte: 1 } } })).rejects.toThrow(/not sortable/);
    });
  });
}
