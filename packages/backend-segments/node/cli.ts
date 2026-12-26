#!/usr/bin/env node
/**
 * es-segments — offline builds and maintenance of a segments index (Format v1 and Format v2).
 *
 *   es-segments build   --schema schema.json --name jobs --target <dir|https://…> --input docs.ndjson[.gz]|-
 *                       [--format v1|v2] [--segment-docs 5000000] [--spill-dir /tmp/x] [--dedupe]
 *                       [--primary-sort field:dir,...] [--secondary-order field:dir,...] [--inline-docs]
 *                       [--no-attach --metas out.json]
 *   es-segments attach  --schema … --name … --target … --metas a.json [b.json …] [--dedupe]
 *   es-segments compact --schema … --name … --target … [--format v1|v2] [--all] [--merge-factor 4] [--max-docs N]
 *   es-segments merge   --schema … --name … --target … [--max-segment-docs 16000000] [--rewrite]
 *   es-segments gc      --schema … --name … --target … [--format v1|v2] [--keep 3] [--grace-ms 3600000]
 *   es-segments info    --schema … --name … --target … [--format v1|v2]
 *
 * Targets: a local directory, or the URL of a Worker mounting `handleStoreRequest` (token from ES_STORE_TOKEN).
 *
 * @module
 */
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { createGunzip, deflateRawSync } from 'node:zlib';
import { readLines, resolveSchema, type Doc, type SearchSchema, type SortKey } from '@edge-search/core';
import type { SegmentMeta } from '../src/format.js';
import { mergeSegments } from '../src/merge.js';
import { SegmentsIndex } from '../src/segments.js';
import type { SegmentStore } from '../src/store.js';
import { compactV2, gcV2, loadManifestV2, parseSortOrderKey } from '../src/v2/builder.js';
import { createStoreStatsV2, fsStoreV2, resetStoreStatsV2, type SegmentStoreV2 } from '../src/v2/store.js';
import { buildSegments, buildSegmentsV2 } from './build.js';
import { fsStore } from './fs-store.js';
import { httpStore } from './http-store.js';

function args(argv: string[]): { cmd: string; flags: Map<string, string[]> } {
  const flags = new Map<string, string[]>();
  let key = '';
  for (const a of argv.slice(1)) {
    if (a.startsWith('--')) {
      key = a.slice(2);
      if (!flags.has(key)) flags.set(key, []);
    } else if (key) flags.get(key)!.push(a);
  }
  return { cmd: argv[0] ?? 'help', flags };
}

export function targetStore(t: string): SegmentStore {
  if (/^https?:\/\//.test(t)) return httpStore({ url: t, token: process.env.ES_STORE_TOKEN });
  return fsStore(t);
}

/** Adapts a v1 {@link SegmentStore} (such as {@link httpStore}) to {@link SegmentStoreV2}. */
function adaptV1Store(inner: SegmentStore): SegmentStoreV2 {
  const stats = createStoreStatsV2();
  return {
    stats,
    resetStats: () => resetStoreStatsV2(stats),
    async getRange(key, offset, length) {
      const b = await inner.read(key, offset, length);
      stats.classB++;
      stats.originHits++;
      stats.bytesRead += b.byteLength;
      if (b.byteLength > stats.maxRead) stats.maxRead = b.byteLength;
      stats.rtts++;
      return b;
    },
    async getSmall(key, maxBytes = 16 << 20) {
      const o = await inner.getSmall(key, maxBytes);
      stats.classB++;
      stats.originHits++;
      stats.rtts++;
      if (!o) return null;
      stats.bytesRead += o.bytes.byteLength;
      if (o.bytes.byteLength > stats.maxRead) stats.maxRead = o.bytes.byteLength;
      return { bytes: o.bytes, etag: o.etag, size: o.bytes.byteLength };
    },
    async put(key, data) {
      stats.classA++;
      stats.bytesWritten += typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
      stats.rtts++;
      await inner.put(key, data);
    },
    async putIf(key, data, etag) {
      stats.classA++;
      stats.rtts++;
      const ok = await inner.putIf(key, data, etag);
      if (ok) stats.bytesWritten += typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
      return ok;
    },
    async *list(prefix) {
      stats.classA++;
      stats.rtts++;
      yield* inner.list(prefix);
    },
    async delete(keys) {
      if (keys.length === 0) return;
      stats.deletes++;
      stats.rtts++;
      await inner.delete(keys);
    },
    async writer(key) {
      const w = await inner.writer(key);
      return {
        write: async (c) => {
          stats.bytesWritten += c.byteLength;
          await w.write(c);
        },
        close: async () => {
          stats.classA++;
          stats.rtts++;
          return w.close();
        },
        abort: () => w.abort(),
      };
    },
  };
}

/** Opens a Format v2 target store: local directory (`fsStoreV2`) or Worker HTTP store URL (`httpStore`). */
export function targetStoreV2(t: string): SegmentStoreV2 {
  if (/^https?:\/\//.test(t)) return adaptV1Store(httpStore({ url: t, token: process.env.ES_STORE_TOKEN }));
  return fsStoreV2(t);
}

export async function* ndjson(path: string): AsyncGenerator<Doc> {
  let input: Readable = path === '-' ? process.stdin : createReadStream(path);
  if (path.endsWith('.gz')) input = input.pipe(createGunzip());
  let n = 0;
  // Not node:readline: it also splits on U+2028 / U+2029, which are valid unescaped inside JSON strings.
  const bytes = Readable.toWeb(input) as unknown as ReadableStream<Uint8Array>;
  for await (const line of readLines(bytes, { maxLineLength: Infinity })) {
    n++;
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line) as Doc;
    } catch (e) {
      throw new Error(`${path}:${n}: ${(e as Error).message}`, { cause: e });
    }
  }
}

function parseBoolFlag(flags: Map<string, string[]>, key: string): boolean | undefined {
  if (!flags.has(key)) return undefined;
  const val = flags.get(key)?.[0];
  if (val === undefined || val === '' || val === 'true' || val === '1') return true;
  if (val === 'false' || val === '0') return false;
  throw new Error(`--${key}: expected true or false, got ${val}`);
}

export async function main(argv: string[]): Promise<void> {
  const { cmd, flags } = args(argv);
  const one = (k: string, d?: string) => flags.get(k)?.[0] ?? d;
  const need = (k: string) => {
    const v = one(k);
    if (!v) throw new Error(`--${k} is required`);
    return v;
  };
  /** A numeric flag: an integer ≥ `min` (any finite number when `min` is null). Garbage fails instead of becoming NaN. */
  const num = (k: string, d: string, min: number | null = 1): number => {
    const raw = one(k, d)!;
    const v = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(v) || (min !== null && (!Number.isSafeInteger(v) || v < min)))
      throw new Error(`--${k}: expected ${min === null ? 'a number' : `an integer ≥ ${min}`}, got ${raw}`);
    return v;
  };
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(
      [
        'usage: es-segments build|attach|compact|merge|gc|info --schema s.json --name n --target dir|url [options]',
        '  --format v1|v2                  segment format version (default: v1)',
        '  --prefix <prefix>               key prefix inside target store (default: --name)',
        '  --input <path.ndjson[.gz]|->    NDJSON input file or stdin (for build)',
        '  --segment-docs <N>              docs per segment batch',
        '  --primary-sort <field:dir,...>  v2 primary sort order (or "none" for stamp DESC)',
        '  --secondary-order <f:dir,...>   v2 precomputed secondary sort order (repeatable)',
        '  --inline-docs [true|false]      v2 force inline/standalone .docs',
        '  --all                           v2 compact: merge all segments into one base segment',
        '  --max-segment-docs <N>          merge: largest merged segment (v1 merges every adjacent group up to N)',
        '  --rewrite                       merge: also rewrite single-segment groups (drops deleted documents)',
        '  --grace-ms <ms>                 minimum object age before gc deletion',
      ].join('\n'),
    );
    return;
  }

  const format = (one('format', 'v1') ?? 'v1').toLowerCase();
  const isV2 = format === 'v2' || format === '2';
  if (!isV2 && format !== 'v1' && format !== '1') {
    throw new Error(`--format must be v1 or v2 (got ${format})`);
  }

  const schema = JSON.parse(await readFile(need('schema'), 'utf8')) as SearchSchema;
  const name = need('name');
  const target = need('target');
  const prefix = one('prefix', name)!;
  const t0 = Date.now();
  const log = (...a: unknown[]) => console.error(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

  if (isV2) {
    const resolved = resolveSchema(schema);
    const store = targetStoreV2(target);

    if (cmd === 'build') {
      const primaryRaw = one('primary-sort');
      const primarySort: SortKey[] | undefined =
        primaryRaw === undefined ? undefined : primaryRaw === 'none' ? [] : parseSortOrderKey(primaryRaw);
      const secFlags = flags.get('secondary-order') ?? [];
      const secondaryOrders: SortKey[][] | undefined =
        secFlags.length > 0 ? secFlags.map((s) => parseSortOrderKey(s)) : undefined;
      const inlineDocs = parseBoolFlag(flags, 'inline-docs');
      const segmentDocs = one('segment-docs') ? num('segment-docs', '') : undefined;

      const m = await buildSegmentsV2(ndjson(need('input')), {
        schema,
        store,
        name,
        prefix,
        segmentDocs,
        primarySort,
        secondaryOrders,
        inlineDocs,
        onProgress: (d, s) => log(`[v2] ${d} documents, batch ${s}`),
      });
      const bytes = m.segments.reduce((a, s) => a + s.esegSize + s.docsSize, 0);
      log(`[v2] built: generation ${m.generation}, ${m.docs} live docs in ${m.segments.length} segments (${bytes} B)`);
      return;
    }

    if (cmd === 'compact') {
      const res = await compactV2({
        schema: resolved,
        store,
        prefix,
        name,
        forceAll: flags.has('all'),
        inlineDocs: parseBoolFlag(flags, 'inline-docs'),
        compress: (d) => deflateRawSync(d),
        policy: {
          mergeFactor: num('merge-factor', '4'),
          maxSegmentDocs: num('max-segment-docs', '16000000'),
        },
      });
      log(
        JSON.stringify({
          compacted: res.compacted,
          generation: res.manifest.generation,
          docs: res.manifest.docs,
          segments: res.manifest.segments.length,
          removed: res.removedSegmentIds,
        }),
      );
      return;
    }

    if (cmd === 'gc') {
      const res = await gcV2({
        store,
        prefix,
        name,
        fingerprint: resolved.fingerprint,
        minAgeMs: num('grace-ms', '0', null),
      });
      log(JSON.stringify(res));
      return;
    }

    if (cmd === 'info') {
      const { manifest: m } = await loadManifestV2(store, prefix, name, resolved.fingerprint);
      console.log(
        JSON.stringify(
          {
            format: m.format,
            generation: m.generation,
            docs: m.docs,
            segments: m.segments.map((s) => ({
              id: s.id,
              docs: s.docs,
              deleted: s.deleted,
              inlineDocs: s.inlineDocs,
              esegSize: s.esegSize,
              docsSize: s.docsSize,
              bytes: s.esegSize + s.docsSize,
              hotHeaderLen: s.hotHeaderLen,
              primarySort: s.primarySort,
              secondaryOrders: s.secondaryOrders,
              stamps: [s.stampMin, s.stampMax],
            })),
          },
          null,
          2,
        ),
      );
      return;
    }

    throw new Error(`command ${cmd} is not supported for --format v2 (use build|compact|gc|info)`);
  }

  // Format v1 (default, 100% backwards-compatible)
  const store = targetStore(target);
  const ix = new SegmentsIndex({ store, name, schema, prefix, manifestTtlMs: 0, compress: (d) => deflateRawSync(d) });

  if (cmd === 'build') {
    const metasFile = flags.has('metas') ? need('metas') : undefined; // fail before a long build, not after
    const metas = await buildSegments(ndjson(need('input')), {
      schema,
      store,
      prefix,
      segmentDocs: num('segment-docs', '5000000'),
      spillDir: one('spill-dir'),
      stampBase: num('stamp-base', '0', 0),
      onProgress: (d, s) => log(`${d} documents, segment ${s}`),
    });
    log(`built ${metas.length} segments, ${metas.reduce((a, m) => a + m.docs, 0)} documents`);
    if (metasFile) await writeFile(metasFile, JSON.stringify(metas));
    if (!flags.has('no-attach')) {
      const m = await ix.attach(metas, { dedupe: flags.has('dedupe') });
      log(`attached: generation ${m.generation}, ${m.docs} documents in ${m.segments.length} segments`);
    }
    return;
  }
  if (cmd === 'attach') {
    need('metas');
    const metas: SegmentMeta[] = [];
    for (const f of flags.get('metas')!) metas.push(...(JSON.parse(await readFile(f, 'utf8')) as SegmentMeta[]));
    metas.sort((a, b) => a.stampMin - b.stampMin);
    const m = await ix.attach(metas, { dedupe: flags.has('dedupe') });
    log(`attached: generation ${m.generation}, ${m.docs} documents in ${m.segments.length} segments`);
    return;
  }
  if (cmd === 'compact') {
    const r = await ix.compact({
      mergeFactor: num('merge-factor', '10'),
      maxDocs: num('max-docs', String(Number.MAX_SAFE_INTEGER)),
    });
    log(JSON.stringify(r));
    return;
  }
  if (cmd === 'merge') {
    // Merge everything into as few adjacent groups of ≤ max-segment-docs as possible.
    const cap = num('max-segment-docs', '16000000');
    const m = await ix.manifest(true);
    const oldest = [...m.segments].reverse();
    const groups: string[][] = [];
    let cur: string[] = [];
    let docs = 0;
    for (const s of oldest) {
      const live = s.docs - s.deleted;
      if (cur.length && docs + live > cap) {
        groups.push(cur);
        cur = [];
        docs = 0;
      }
      cur.push(s.id);
      docs += live;
    }
    if (cur.length) groups.push(cur);
    for (const g of groups) {
      if (g.length < 2 && !flags.has('rewrite')) continue;
      log(`merging ${g.length} segments…`);
      log(`→ ${await mergeSegments(ix, g, { compress: (d) => deflateRawSync(d), budget: 64 << 20 })}`);
    }
    return;
  }
  if (cmd === 'gc') {
    log(JSON.stringify(await ix.gc({ keep: num('keep', '3', 0), graceMs: num('grace-ms', '3600000', null) })));
    return;
  }
  if (cmd === 'info') {
    const m = await ix.manifest(true);
    console.log(
      JSON.stringify(
        {
          generation: m.generation,
          docs: m.docs,
          segments: m.segments.map((s) => ({
            id: s.id,
            docs: s.docs,
            deleted: s.deleted,
            stamps: [s.stampMin, s.stampMax],
            bytes: Object.values(s.sizes).reduce((a, b) => a + b, 0),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }
  throw new Error(`unknown command ${cmd}`);
}

const argv1 = process.argv[1];
const isMain =
  Boolean(argv1) && (import.meta.url === pathToFileURL(resolve(argv1!)).href || argv1!.endsWith('/es-segments'));
if (isMain)
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
