/**
 * Merge policy and segment merging.
 *
 * Policy (tiered, adjacent only): a segment's tier is ⌊log_f(live / 1,000)⌋ for merge factor f (default 10). When f
 * adjacent segments share a tier they are merged into one; a segment whose deleted share exceeds `deleteRatio`
 * (default 0.3) is rewritten on its own. Only adjacent segments merge, so every segment covers a contiguous stamp
 * range and newest-first order is preserved.
 *
 * A merge streams the live stored documents of its inputs (oldest first, through a bounded page reader) into a new
 * segment, keeping each document's stamp, then commits a manifest that swaps the inputs for the output. Tombstones
 * added to the inputs while the merge ran are carried over to the output. Merges re-analyze stored documents, so the
 * schema must store every indexed field (`stored` unset, or listing them all).
 *
 * @module
 */
import { SearchError, type Doc } from '@edge-search/core';
import { ByteWriter } from './bytes.js';
import { pageFirsts, SegmentBuilder } from './builder.js';
import type { Compressor } from './deflate.js';
import { segName, type Manifest, type SegmentMeta } from './format.js';
import { commitManifest, loadManifest, nonce } from './manifest.js';
import { PageReader } from './pages.js';
import { SegmentReader } from './segment.js';
import type { SegmentsIndex } from './segments.js';

export interface MergeOptions {
  /** Segments per tier before they merge (default 10). */
  mergeFactor?: number;
  /** Rewrite a segment once this share of it is deleted (default 0.3). */
  deleteRatio?: number;
  /** Never produce segments above this many documents (default 16M). */
  maxSegmentDocs?: number;
}

const live = (s: SegmentMeta) => s.docs - s.deleted;

/** Groups of segment ids (oldest first) the policy wants merged, most urgent first. */
export function mergePlan(m: Manifest, o: MergeOptions = {}): string[][] {
  const f = Math.max(2, o.mergeFactor ?? 10);
  const ratio = o.deleteRatio ?? 0.3;
  const cap = o.maxSegmentDocs ?? 16_000_000;
  const oldest = [...m.segments].reverse();
  const tier = (s: SegmentMeta) => Math.max(0, Math.floor(Math.log(Math.max(1, live(s)) / 1000) / Math.log(f)));
  const out: string[][] = [];
  let i = 0;
  while (i < oldest.length) {
    let j = i;
    while (j + 1 < oldest.length && tier(oldest[j + 1]!) === tier(oldest[i]!)) j++;
    if (j - i + 1 >= f) {
      const group = oldest.slice(i, i + f);
      if (group.reduce((a, s) => a + live(s), 0) <= cap) out.push(group.map((s) => s.id));
    }
    i = j + 1;
  }
  for (const s of oldest)
    if (s.docs && s.deleted / s.docs > ratio && !out.some((g) => g.includes(s.id))) out.push([s.id]);
  return out;
}

/**
 * Merges adjacent segments `ids` (oldest first, at least one) of an index into one and commits. Returns the new
 * segment's id. Retries manifest conflicts; fails when an input was merged away meanwhile.
 */
export async function mergeSegments(
  ix: SegmentsIndex,
  ids: readonly string[],
  o: { compress?: Compressor; budget?: number } = {},
): Promise<string> {
  if (!ids.length) throw new SearchError('invalid_request', 'merge needs at least one segment');
  const s = ix.resolved;
  if (s.stored) {
    const needed = [
      ...s.textFields,
      ...s.filterable,
      ...s.facets,
      ...s.sortable,
      ...(s.source.geo ? [s.source.geo.lat, s.source.geo.lng] : []),
    ];
    const missing = needed.filter((f) => !s.stored!.includes(f));
    if (missing.length)
      throw new SearchError(
        'invalid_schema',
        `merging needs every indexed field stored; missing ${missing.join(', ')}`,
      );
  }
  const first = await loadManifest(ix.store, ix.prefix, ix.name, s.fingerprint);
  const m0 = first.manifest;
  const inputs = ids.map((id) => {
    const meta = m0.segments.find((x) => x.id === id);
    if (!meta) throw new SearchError('invalid_request', `no segment ${id}`);
    return meta;
  });
  checkAdjacent(m0, ids);
  const sizes = new Map<string, number>();
  const pages = new PageReader(ix.store, (k) => sizes.get(k) ?? 0, { budget: o.budget ?? 16 << 20 });
  const readers = inputs.map((meta) => {
    const r = new SegmentReader(meta, ix.prefix, pages);
    for (const [obj, size] of Object.entries(meta.sizes)) sizes.set(r.key(obj), size);
    if (meta.deletes) sizes.set(r.key(meta.deletes.key), meta.deletes.count * 4);
    return r;
  });
  const id = `${segName(m0.nextSegment)}-${nonce()}`;
  const stampBase = Math.min(...inputs.map((x) => x.stampMin));
  const b = new SegmentBuilder(s, ix.store, ix.prefix, id, { stampBase, compress: o.compress });
  // Deleted insertion indexes per input (sorted), and the output index each input starts at.
  const usedDeletes: number[][] = [];
  const bases: number[] = [];
  for (const r of readers) {
    const del = (await r.allDeletes()).map((l) => r.n - 1 - l).sort((x, y) => x - y);
    usedDeletes.push(del);
    bases.push(b.size);
    const gone = new Set(del);
    for (let a = 0; a < r.n; a += 256) {
      const is: number[] = [];
      for (let i = a; i < Math.min(r.n, a + 256); i++) if (!gone.has(i)) is.push(i);
      if (!is.length) continue;
      const docs = await r.docs(is);
      const stamps = r.meta.dense ? null : await r.rows(is, ['_stamp']);
      for (const i of is) await b.add(docs.get(i) as Doc, r.meta.stampMin + (stamps ? stamps.stamp(i) : i));
    }
  }
  const meta = await b.finish();

  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = attempt === 0 ? first : await loadManifest(ix.store, ix.prefix, ix.name, s.fingerprint);
    const m = cur.manifest;
    checkAdjacent(m, ids);
    // Tombstones added to the inputs since we read them → map into the merged segment.
    const extra: number[] = [];
    for (let k = 0; k < ids.length; k++) {
      const now = m.segments.find((x) => x.id === ids[k])!;
      if (now.deletes?.key === inputs[k]!.deletes?.key) continue;
      for (const [obj, size] of Object.entries(now.sizes)) sizes.set(`${ix.prefix}/seg/${now.id}/${obj}`, size);
      const r = new SegmentReader(now, ix.prefix, pages);
      if (now.deletes) sizes.set(r.key(now.deletes.key), now.deletes.count * 4);
      const used = usedDeletes[k]!;
      const usedSet = new Set(used);
      for (const l of await r.allDeletes()) {
        const i = r.n - 1 - l;
        if (usedSet.has(i)) continue;
        // output index = base + i − (deleted inputs before i)
        let lo = 0;
        let hi = used.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (used[mid]! < i) lo = mid + 1;
          else hi = mid;
        }
        extra.push(meta.docs - 1 - (bases[k]! + i - lo));
      }
    }
    let out = meta;
    if (extra.length) {
      const all = [...new Set([...(await deletesOf(ix, meta, pages, sizes)), ...extra])].sort((x, y) => x - y);
      const key = `del.${m.generation + 1}-${nonce()}`;
      const w = new ByteWriter(all.length * 4);
      for (const x of all) w.u32(x);
      await ix.store.put(`${ix.prefix}/seg/${meta.id}/${key}`, w.finish());
      out = { ...meta, deleted: all.length, deletes: { key, count: all.length, pages: pageFirsts(all) } };
    }
    const at = m.segments.findIndex((x) => ids.includes(x.id));
    const segments = m.segments.filter((x) => !ids.includes(x.id));
    segments.splice(at, 0, out);
    const next: Manifest = {
      ...m,
      generation: m.generation + 1,
      nextSegment: Math.max(m.nextSegment, m0.nextSegment + 1),
      segments,
      updated: Date.now(),
    };
    const r = await commitManifest(ix.store, ix.prefix, next, cur.etag);
    if (r.ok) {
      await ix.manifest(true);
      return out.id;
    }
  }
  throw new SearchError('backend_error', 'merge: too many concurrent writers (manifest conflicts)');
}

async function deletesOf(
  ix: SegmentsIndex,
  meta: SegmentMeta,
  pages: PageReader,
  sizes: Map<string, number>,
): Promise<number[]> {
  if (!meta.deletes) return [];
  const r = new SegmentReader(meta, ix.prefix, pages);
  sizes.set(r.key(meta.deletes.key), meta.deletes.count * 4);
  return r.allDeletes();
}

function checkAdjacent(m: Manifest, ids: readonly string[]): void {
  const pos = ids.map((id) => m.segments.findIndex((x) => x.id === id));
  if (pos.some((p) => p < 0)) throw new SearchError('backend_error', 'merge inputs changed (a concurrent merge?)');
  // ids are oldest first; in the manifest (newest first) they must be consecutive descending positions.
  for (let k = 1; k < pos.length; k++)
    if (pos[k] !== pos[k - 1]! - 1) throw new SearchError('invalid_request', 'only adjacent segments can be merged');
}
