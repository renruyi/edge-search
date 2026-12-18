/**
 * Backend `sharded`: N shards (any SearchIndex — D1-backed SqliteIndex, Durable Object stubs, memory indexes), documents
 * routed by `hash(id) mod N`. A search is scattered to every shard in parallel and gathered:
 *
 * - **Ranking**: shards score with their own BM25 statistics. With hash routing every shard is a uniform random sample
 *   of the corpus, so document frequencies per shard are ≈ global / N and scores are directly comparable (error
 *   shrinks with shard size; see docs/sharding.md). `merge: 'rrf'` (reciprocal rank fusion) is available for shards
 *   that are not statistically alike.
 * - **Totals / facets**: summed. Each shard is asked for more facet values than requested so merged top values are
 *   right; when a shard's list was cut, `facetsExact` is false.
 * - **Paging**: page N asks every shard for its first N × limit hits (deep pages get expensive — use cursors). A
 *   cursor stores one resume point per shard, so cursor paging costs `limit` hits per shard per page, at any depth.
 * - **Failures**: a shard that errors or exceeds `timeoutMs` is skipped and the response says `partial: true`, with
 *   `meta.shards[i]` telling why (`timedOut`, `retried`, `error`); the search throws with `allowPartial: false`, or
 *   when every shard failed. A fast failure is retried once while at least half of the shard's time is left.
 *
 * @module
 */
import {
  checkNear,
  pinRanking,
  resolveRanking,
  checkCollapse,
  checkFacets,
  disjunctiveFields,
  checkSort,
  normalizeFilters,
  compareValues,
  decodeCursor,
  encodeCursor,
  mergeFacets,
  ms,
  now,
  paging,
  queryKey,
  reciprocalRankFusion,
  resolveSchema,
  SearchError,
  shardOf,
  DEFAULT_FACET_LIMIT,
  MAX_LIMIT,
  type Doc,
  type ResolvedSchema,
  type SearchHit,
  type SearchIndex,
  type SearchRequest,
  type SearchResponse,
  type SearchSchema,
  type ShardStatus,
  type SortKey,
  type WriteResult,
} from '@edge-search/core';

/** A shard: anything with the SearchIndex methods (a local index or an RPC stub). */
export type Shard<D extends Doc = Doc> = Pick<SearchIndex<D>, 'upsert' | 'remove' | 'get' | 'search' | 'count'>;

export interface ShardedIndexOptions<D extends Doc = Doc> {
  name: string;
  schema: SearchSchema<D>;
  /** The shards, in routing order. Never reorder: shard i holds the documents with hash(id) mod N = i. */
  shards: readonly Shard<D>[];
  /** Per-shard time limit for searches, in ms (default 5,000; a request's `timeoutMs` overrides it). */
  timeoutMs?: number;
  /** How hit lists are merged: `'score'` (default) or `'rrf'`. */
  merge?: 'score' | 'rrf';
  /** Return partial results when a shard fails (default true); false = throw. */
  allowPartial?: boolean;
  /** Concurrent shard writes (default: all shards at once). */
  writeConcurrency?: number;
}

/** Per-shard resume cursors (null = nothing consumed yet, 0 = exhausted) + the last merged hit's key. */
type ShardCursor = {
  c: Array<string | null | 0>;
  t?: number[];
  /** Pinned time for recency boosts (every page and shard scores with the same origin). */
  n?: number;
  l?: { s: number; v?: Array<number | string | null>; h: number };
};

const CALLER_ERRORS = new Set([
  'invalid_request',
  'not_filterable',
  'not_sortable',
  'not_facetable',
  'invalid_cursor',
  'too_large',
]);

export class ShardedIndex<D extends Doc = Doc> implements SearchIndex<D> {
  readonly backend = 'sharded' as const;
  readonly name: string;
  readonly schema: SearchSchema<D>;
  readonly resolved: ResolvedSchema<D>;
  version = '0';
  private readonly shards: readonly Shard<D>[];
  private readonly o: Required<Omit<ShardedIndexOptions<D>, 'name' | 'schema' | 'shards'>>;

  constructor(o: ShardedIndexOptions<D>) {
    if (!o.shards.length) throw new SearchError('invalid_schema', 'a sharded index needs at least one shard');
    this.name = o.name;
    this.schema = o.schema;
    this.resolved = resolveSchema(o.schema);
    this.shards = o.shards;
    this.o = {
      timeoutMs: o.timeoutMs ?? 5000,
      merge: o.merge ?? 'score',
      allowPartial: o.allowPartial ?? true,
      writeConcurrency: o.writeConcurrency ?? o.shards.length,
    };
  }

  get size(): number {
    return this.shards.length;
  }

  /** The shard a document id lives on. */
  shardOf(id: string): number {
    return shardOf(String(id), this.shards.length);
  }

  async upsert(docs: Iterable<D>): Promise<WriteResult> {
    const groups = this.shards.map(() => [] as D[]);
    for (const d of docs) {
      const v = d[this.resolved.id];
      if (v === undefined || v === null || v === '')
        throw new SearchError('invalid_request', `document without ${this.resolved.id}`);
      groups[this.shardOf(String(v))]!.push(d);
    }
    return this.writeAll(groups, (s, g) => s.upsert(g));
  }

  async remove(ids: Iterable<string>): Promise<WriteResult> {
    const groups = this.shards.map(() => [] as string[]);
    for (const id of ids) groups[this.shardOf(String(id))]!.push(String(id));
    return this.writeAll(groups, (s, g) => s.remove(g));
  }

  private async writeAll<T>(groups: T[][], fn: (s: Shard<D>, g: T[]) => Promise<WriteResult>): Promise<WriteResult> {
    const out: WriteResult = { count: 0, rowsWritten: 0, rowsRead: 0 };
    const jobs = groups.map((g, i) => [i, g] as const).filter(([, g]) => g.length);
    for (let i = 0; i < jobs.length; i += this.o.writeConcurrency) {
      const res = await Promise.all(jobs.slice(i, i + this.o.writeConcurrency).map(([s, g]) => fn(this.shards[s]!, g)));
      for (const r of res) {
        out.count += r.count;
        out.rowsWritten! += r.rowsWritten ?? 0;
        out.rowsRead! += r.rowsRead ?? 0;
      }
    }
    return out;
  }

  async get(ids: readonly string[]): Promise<D[]> {
    const groups = this.shards.map(() => [] as string[]);
    for (const id of ids) groups[this.shardOf(String(id))]!.push(String(id));
    const found = new Map<string, D>();
    await Promise.all(
      groups.map(async (g, i) => {
        if (!g.length) return;
        for (const d of await this.shards[i]!.get(g)) found.set(String(d[this.resolved.id]), d);
      }),
    );
    return ids.map((id) => found.get(String(id))).filter((d): d is D => !!d);
  }

  async count(): Promise<number> {
    const n = await Promise.all(this.shards.map((s) => s.count()));
    return n.reduce((a, b) => a + b, 0);
  }

  async search(req: SearchRequest = {}): Promise<SearchResponse<D>> {
    const t0 = now();
    // Validate here: a caller error must not look like a failing shard.
    const filters = normalizeFilters(this.resolved, req.filters);
    checkSort(this.resolved, req.sort, checkNear(this.resolved, req.near));
    resolveRanking(this.resolved, req);
    disjunctiveFields(req, checkFacets(this.resolved, req.facets), filters);
    if (checkCollapse(this.resolved, req)) return this.searchCollapsed(req, t0);
    const { limit, page, offset } = paging(req);
    const key = queryKey(req);
    const after = req.cursor ? decodeCursor<ShardCursor>(key, req.cursor) : null;
    if (after && (!Array.isArray(after.c) || after.c.length !== this.shards.length))
      throw new SearchError('invalid_cursor', 'cursor belongs to a different shard layout');
    const pinnedAt = after?.n ?? Date.now();
    const pinnedBoost = pinRanking(this.resolved, req, pinnedAt);
    if (!after && offset + limit > MAX_LIMIT)
      throw new SearchError(
        'invalid_request',
        `page × limit may not exceed ${MAX_LIMIT} on a sharded index; page with cursors`,
      );
    const facetLimit = req.facetLimit ?? DEFAULT_FACET_LIMIT;
    const shardFacetLimit = Math.ceil(facetLimit * 1.5) + 10;
    const timeout = req.timeoutMs ?? this.o.timeoutMs;
    const sort = req.sort ?? [];

    const statuses: ShardStatus[] = [];
    const results = await Promise.all(
      this.shards.map(async (s, i) => {
        const st = now();
        const sc = after ? after.c[i] : undefined;
        if (sc === 0) {
          statuses[i] = { shard: i, ok: true, took: 0 };
          return null; // exhausted on an earlier page
        }
        const sub: SearchRequest = {
          ...req,
          boost: pinnedBoost,
          facetLimit: shardFacetLimit,
          hitCursors: true,
          ...(after
            ? { cursor: sc ?? undefined, page: 1, limit }
            : { cursor: undefined, page: 1, limit: offset + limit }),
        };
        if (after && sc === null) delete sub.cursor;
        // One deadline per shard: a fast failure (e.g. an overloaded database) is retried once if at least half of
        // the time is left; a timeout is not.
        const deadline = st + (timeout > 0 && Number.isFinite(timeout) ? timeout : Infinity);
        let retried = false;
        for (;;) {
          try {
            const r = await withTimeout(s.search(sub), deadline - now(), `shard ${i}`);
            statuses[i] = {
              shard: i,
              ok: true,
              took: ms(now() - st),
              ...shardMeta(r),
              ...(retried ? { retried } : {}),
            };
            return r;
          } catch (e) {
            if (e instanceof SearchError && CALLER_ERRORS.has(e.code)) throw e;
            const timedOut = e instanceof ShardTimeout;
            if (!timedOut && !retried && deadline - now() > (deadline - st) / 2) {
              retried = true;
              await new Promise((res) => setTimeout(res, Math.min(50, (deadline - now()) / 4)));
              continue;
            }
            statuses[i] = {
              shard: i,
              ok: false,
              took: ms(now() - st),
              error: String((e as Error)?.message ?? e),
              ...(timedOut ? { timedOut } : {}),
              ...(retried ? { retried } : {}),
            };
            if (!this.o.allowPartial)
              throw new SearchError('backend_error', `shard ${i} failed: ${statuses[i]!.error}`, { cause: e });
            return null;
          }
        }
      }),
    );
    const partial = statuses.some((s) => !s.ok);
    if (statuses.every((s) => !s.ok))
      throw new SearchError(
        'backend_error',
        `every shard failed: ${statuses.map((s) => `shard ${s.shard}: ${s.error}`).join('; ')}`,
      );
    let ok = results.map((r, i) => (r ? ([i, r] as const) : null)).filter((x) => !!x) as Array<
      readonly [number, SearchResponse<D>]
    >;
    // "All words" semantics are global: if any shard has documents matching every word, drop other shards'
    // partial-match fallbacks.
    const isFallback = (r: SearchResponse<D>) => r.meta?.fallback === true;
    if (ok.some(([, r]) => !isFallback(r) && r.total > 0)) {
      for (const [i, r] of ok) if (isFallback(r)) results[i] = { ...r, hits: [], total: 0, facets: {}, cursor: null };
      ok = ok.map(([i, r]) => [i, isFallback(r) ? results[i]! : r] as const);
    }

    // Merge hits.
    type Tagged = SearchHit<D> & { shard: number; pos: number };
    const cmpHits = compareHits(sort);
    const last = after?.l;
    const lists: Tagged[][] = ok.map(([i, r]) =>
      r.hits
        .map((h, pos) => ({ ...h, shard: i, pos }))
        // Shards resuming from their own cursor are already past the last hit; others restart and must skip
        // anything (e.g. a document inserted since) that sorts before the previous page's last hit.
        .filter((h) => !last || typeof after!.c[i] === 'string' || afterKey(sort, h, last) > 0),
    );
    let merged: Tagged[];
    const skip = after ? 0 : offset;
    if (this.o.merge === 'rrf' && !sort.length) {
      const fused = reciprocalRankFusion(lists.map((l) => l.map((h) => `${h.shard}:${h.pos}`)));
      const byKey = new Map(lists.flat().map((h) => [`${h.shard}:${h.pos}`, h]));
      merged = fused
        .slice(skip, skip + limit)
        .map((f) => ({ ...byKey.get(f.id)!, score: Math.round(f.score * 1e6) / 1e6 }));
    } else merged = kWayMerge(lists, cmpHits, skip, limit);

    // Next cursor: per shard, the cursor of its last consumed hit; untouched shards keep theirs; 0 = exhausted.
    let cursor: string | null = null;
    const consumed = new Map<number, Tagged>();
    for (const h of merged) consumed.set(h.shard, h);
    const next: ShardCursor = {
      n: pinnedAt,
      c: this.shards.map(() => null),
      t: this.shards.map((_, i) => results[i]?.total ?? after?.t?.[i] ?? 0),
    };
    let anyMore = false;
    this.shards.forEach((_, i) => {
      const r = results[i];
      const prev = after ? after.c[i]! : null;
      if (prev === 0 || (!r && !statuses[i]?.ok)) {
        next.c[i] = prev === 0 ? 0 : prev; // failed shard: retry from where it was
        return;
      }
      if (!r) {
        next.c[i] = 0;
        return;
      }
      const last = consumed.get(i);
      const shardHasMore = r.hits.length > (last ? last.pos + 1 : 0) || !!r.cursor;
      next.c[i] = last ? (last.cursor ?? null) : prev;
      if (!shardHasMore) next.c[i] = 0;
      else anyMore = true;
    });
    const lastHit = merged.at(-1) ?? null;
    if (lastHit) next.l = { s: lastHit.score, h: lastHit.shard, ...(sort.length ? { v: lastHit.sort ?? [] } : {}) };
    else if (last) next.l = last;
    if (anyMore) cursor = encodeCursor(key, next);

    // Exhausted shards aren't queried again; their totals come from the cursor.
    const total = next.t!.reduce((a, b) => a + b, 0);
    const facets = mergeFacets(
      ok.map(([, r]) => r.facets),
      facetLimit,
    );
    const truncated = ok.some(([, r]) => Object.values(r.facets).some((v) => Object.keys(v).length >= shardFacetLimit));
    const versions = ok.map(([, r]) => r.version);
    const res: SearchResponse<D> = {
      hits: merged.map(({ shard: _s, pos: _p, cursor: c, ...h }) =>
        req.hitCursors ? { ...h, cursor: c } : h,
      ) as SearchHit<D>[],
      facets,
      total,
      totalExact: !partial && ok.every(([, r]) => r.totalExact),
      facetsExact: !partial && !truncated && ok.every(([, r]) => r.facetsExact),
      page: after ? 0 : page,
      pages: Math.max(1, Math.ceil(total / limit)),
      limit,
      cursor,
      took: ms(now() - t0),
      version: versions.join('.'),
      meta: {
        shards: statuses,
        rowsRead: ok.reduce((a, [, r]) => a + Number(r.meta?.rowsRead ?? 0), 0),
      },
    };
    if (!after && !res.hits.length && page > 1 && total > 0 && page > res.pages)
      return this.search({ ...req, page: res.pages });
    const sug = ok.map(([, r]) => r.suggestion).find(Boolean);
    if (sug) res.suggestion = sug;
    if (partial) res.partial = true;
    this.version = res.version;
    return res;
  }

  /**
   * Collapsed search: every shard collapses its own matches and returns its first (skipped + limit) groups; groups of
   * the same value from several shards merge into the best hit, with counts summed. Paging is by group count (the
   * cursor holds the groups already returned), so page N re-reads N pages of groups per shard: cost grows with depth.
   * Counts and totals are exact only when every shard returned all of its groups exactly.
   */
  private async searchCollapsed(req: SearchRequest, t0: number): Promise<SearchResponse<D>> {
    const { limit, page, offset } = paging(req);
    const key = queryKey(req);
    const after = req.cursor ? decodeCursor<CollapseCursor>(key, req.cursor) : null;
    if (after && !(Number.isInteger(after.g) && after.g >= 0))
      throw new SearchError('invalid_cursor', 'not a cursor of a collapsed search');
    const skip = after ? after.g : offset;
    if (skip + limit > MAX_LIMIT)
      throw new SearchError(
        'invalid_request',
        `collapsed results are limited to ${MAX_LIMIT} groups on a sharded index`,
      );
    const pinnedAt = after?.n ?? Date.now();
    const facetLimit = req.facetLimit ?? DEFAULT_FACET_LIMIT;
    const shardFacetLimit = Math.ceil(facetLimit * 1.5) + 10;
    const timeout = req.timeoutMs ?? this.o.timeoutMs;
    const statuses: ShardStatus[] = [];
    const sub: SearchRequest = {
      ...req,
      boost: pinRanking(this.resolved, req, pinnedAt),
      facetLimit: shardFacetLimit,
      hitCursors: false,
      cursor: undefined,
      page: 1,
      limit: skip + limit,
    };
    const results = await Promise.all(
      this.shards.map(async (s, i) => {
        const st = now();
        try {
          const r = await withTimeout(s.search(sub), timeout, `shard ${i}`);
          statuses[i] = { shard: i, ok: true, took: ms(now() - st) };
          return r;
        } catch (e) {
          if (e instanceof SearchError && CALLER_ERRORS.has(e.code)) throw e;
          statuses[i] = { shard: i, ok: false, took: ms(now() - st), error: String((e as Error)?.message ?? e) };
          if (!this.o.allowPartial)
            throw new SearchError('backend_error', `shard ${i} failed: ${statuses[i]!.error}`, { cause: e });
          return null;
        }
      }),
    );
    const partial = statuses.some((x) => !x.ok);
    if (statuses.every((x) => !x.ok))
      throw new SearchError(
        'backend_error',
        `every shard failed: ${statuses.map((x) => `shard ${x.shard}: ${x.error}`).join('; ')}`,
      );
    let ok = results.map((r, i) => (r ? ([i, r] as const) : null)).filter((x) => !!x) as Array<
      readonly [number, SearchResponse<D>]
    >;
    const isFallback = (r: SearchResponse<D>) => r.meta?.fallback === true;
    if (ok.some(([, r]) => !isFallback(r) && r.total > 0)) ok = ok.filter(([, r]) => !isFallback(r));
    type Tagged = SearchHit<D> & { shard: number; pos: number };
    const lists: Tagged[][] = ok.map(([i, r]) => r.hits.map((h, pos) => ({ ...h, shard: i, pos })));
    const all = kWayMerge(lists, compareHits(req.sort ?? []), 0, Infinity);
    const groups: Tagged[] = [];
    const byValue = new Map<string, Tagged>();
    for (const h of all) {
      const v = h.group?.value ?? null;
      const g = v === null ? undefined : byValue.get(v);
      if (g) g.group = { value: v, count: g.group!.count + (h.group?.count ?? 1) };
      else {
        const ng = { ...h, group: { value: v, count: h.group?.count ?? 1 } };
        groups.push(ng);
        if (v !== null) byValue.set(v, ng);
      }
    }
    // Exact when every shard returned all of its groups, exactly (no cursor = nothing beyond its list).
    const exact = !partial && ok.every(([, r]) => r.collapseExact !== false && r.cursor === null);
    const shown = groups.slice(skip, skip + limit);
    const more = skip + shown.length < groups.length || ok.some(([, r]) => r.cursor !== null);
    const total = exact ? groups.length : Math.max(groups.length, skip + shown.length + (more ? 1 : 0));
    const res: SearchResponse<D> = {
      hits: shown.map(({ shard: _s, pos: _p, cursor: _c, ...h }) => h) as SearchHit<D>[],
      facets: mergeFacets(
        ok.map(([, r]) => r.facets),
        facetLimit,
      ),
      total,
      totalExact: exact,
      facetsExact:
        !partial &&
        ok.every(([, r]) => r.facetsExact) &&
        !ok.some(([, r]) => Object.values(r.facets).some((v) => Object.keys(v).length >= shardFacetLimit)),
      collapseExact: exact,
      page: after ? 0 : page,
      pages: Math.max(1, Math.ceil(total / limit)),
      limit,
      cursor:
        more && shown.length
          ? encodeCursor(key, { g: skip + shown.length, n: pinnedAt } satisfies CollapseCursor)
          : null,
      took: ms(now() - t0),
      version: ok.map(([, r]) => r.version).join('.'),
      meta: {
        shards: statuses,
        rowsRead: ok.reduce((a, [, r]) => a + Number(r.meta?.rowsRead ?? 0), 0),
        matches: ok.reduce((a, [, r]) => a + Number(r.meta?.matches ?? r.total), 0),
      },
    };
    const sug = ok.map(([, r]) => r.suggestion).find(Boolean);
    if (sug) res.suggestion = sug;
    if (partial) res.partial = true;
    this.version = res.version;
    return res;
  }
}

/** Cursor of a collapsed search: groups returned so far and the pinned recency origin. */
type CollapseCursor = { g: number; n: number };

function compareHits(sort: readonly SortKey[]) {
  return (a: SearchHit & { shard: number; pos: number }, b: SearchHit & { shard: number; pos: number }) => {
    for (let i = 0; i < sort.length; i++) {
      const x = a.sort?.[i] ?? null;
      const y = b.sort?.[i] ?? null;
      const c = compareValues(x, y);
      if (c) return sort[i]!.dir === 'desc' && x !== null && y !== null ? -c : c;
    }
    if (!sort.length && a.score !== b.score) return b.score - a.score;
    return a.shard - b.shard || a.pos - b.pos;
  };
}

/** Orders hit `h` relative to a previous page's last hit: > 0 when h comes after it. */
function afterKey(
  sort: readonly SortKey[],
  h: SearchHit & { shard: number },
  last: NonNullable<ShardCursor['l']>,
): number {
  for (let i = 0; i < sort.length; i++) {
    const x = h.sort?.[i] ?? null;
    const y = last.v?.[i] ?? null;
    const c = compareValues(x, y);
    if (c) return sort[i]!.dir === 'desc' && x !== null && y !== null ? -c : c;
  }
  if (!sort.length && h.score !== last.s) return last.s - h.score;
  return h.shard - last.h || 1;
}

function kWayMerge<T>(lists: T[][], cmp: (a: T, b: T) => number, skip: number, limit: number): T[] {
  const idx = lists.map(() => 0);
  const out: T[] = [];
  let skipped = 0;
  for (;;) {
    let best = -1;
    for (let i = 0; i < lists.length; i++) {
      const v = lists[i]![idx[i]!];
      if (v !== undefined && (best < 0 || cmp(v, lists[best]![idx[best]!]!) < 0)) best = i;
    }
    if (best < 0) return out;
    const v = lists[best]![idx[best]!++]!;
    if (skipped < skip) skipped++;
    else if (out.push(v) >= limit) return out;
  }
}

class ShardTimeout extends Error {}

/** Per-shard diagnostics copied from a shard's response meta (cost and plan flags). */
function shardMeta(r: SearchResponse): Partial<ShardStatus> {
  const m = r.meta ?? {};
  const out: Partial<ShardStatus> = {};
  for (const k of ['rowsRead', 'statements', 'roundTrips'] as const) if (typeof m[k] === 'number') out[k] = m[k];
  for (const k of ['sortExact', 'rankWindowed', 'fallback'] as const) if (m[k] !== undefined) out[k] = m[k] as boolean;
  return out;
}

function withTimeout<T>(p: Promise<T>, ms_: number, what: string): Promise<T> {
  if (!Number.isFinite(ms_)) return p;
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, rej) => {
      timer = setTimeout(
        () => rej(new ShardTimeout(`${what} timed out after ${Math.round(ms_)} ms`)),
        Math.max(0, ms_),
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
