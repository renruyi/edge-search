/**
 * Merging ranked lists from several sources (shards, or keyword + vector search).
 *
 * @module
 */
import { compareValues } from './filters.js';
import type { Doc, SearchHit, SortKey } from './types.js';

/** A hit tagged with the source it came from (for deterministic tie-breaks and per-source cursors). */
export interface SourcedHit<D extends Doc = Doc> extends SearchHit<D> {
  source: number;
  /** Position within its source's list. */
  rank: number;
  /** Sort values when the request had `sort`. */
  sortValues?: unknown[];
}

/**
 * Orders hits from several sources the way a single index would: by sort keys (if any), else by score desc; ties by
 * source then position. Each source's list must already be in that order.
 */
export function compareMerged(sort: readonly SortKey[]) {
  return (a: SourcedHit, b: SourcedHit): number => {
    if (sort.length) {
      for (let i = 0; i < sort.length; i++) {
        const c = compareValues(a.sortValues?.[i], b.sortValues?.[i]);
        if (c) return sort[i]!.dir === 'desc' ? (a.sortValues?.[i] == null || b.sortValues?.[i] == null ? c : -c) : c;
      }
    } else if (a.score !== b.score) return b.score - a.score;
    return a.source - b.source || a.rank - b.rank;
  };
}

/** k-way merge of pre-sorted lists, returning the first `limit` after skipping `offset`. */
export function mergeSorted<T>(lists: readonly T[][], cmp: (a: T, b: T) => number, offset: number, limit: number): T[] {
  const out: T[] = [];
  if (!(limit > 0)) return out;
  const idx = lists.map(() => 0);
  let skipped = 0;
  for (;;) {
    let best = -1;
    for (let i = 0; i < lists.length; i++) {
      const v = lists[i]![idx[i]!];
      if (v === undefined) continue;
      if (best < 0 || cmp(v, lists[best]![idx[best]!]!) < 0) best = i;
    }
    if (best < 0) break;
    const v = lists[best]![idx[best]!++]!;
    if (skipped < offset) skipped++;
    else {
      out.push(v);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** Reciprocal rank fusion: score(d) = Σ 1 / (k + rank_i(d)), rank 1-based. Returns ids best first. */
export function reciprocalRankFusion(
  lists: readonly (readonly string[])[],
  k = 60,
): Array<{ id: string; score: number }> {
  const s = new Map<string, number>();
  for (const list of lists) list.forEach((id, i) => s.set(id, (s.get(id) ?? 0) + 1 / (k + i + 1)));
  return [...s].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}
