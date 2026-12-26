/** The es-segments CLI (Format v1) driven in-process against temporary directories. */
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobs, jobSchema, type Job } from '../../../bench/generator/jobs.js';
import { cli, fsStore, ndjson, targetStore } from '../node/index.js';
import { SegmentsIndex, type SegmentMeta } from '../src/index.js';

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logs.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation(() => undefined); // progress lines
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** A temp dir with a schema file and an NDJSON input of `count` jobs. */
async function fixture(count = 300, seed = 41) {
  const dir = await mkdtemp(join(tmpdir(), 'es-seg-cli-'));
  dirs.push(dir);
  const docs = [...jobs({ seed, count })];
  const input = join(dir, 'docs.ndjson');
  await writeFile(input, docs.map((d) => JSON.stringify(d)).join('\n'));
  const schema = join(dir, 'schema.json');
  await writeFile(schema, JSON.stringify(jobSchema));
  const target = join(dir, 'ix');
  const base = ['--schema', schema, '--name', 'jobs', '--target', target];
  const open = () =>
    new SegmentsIndex<Job>({ store: fsStore(target), name: 'jobs', schema: jobSchema as never, manifestTtlMs: 0 });
  return { dir, docs, input, schema, target, base, open };
}

describe('es-segments (v1)', () => {
  it('build --no-attach writes metas; attach commits them (repeatable --metas files)', async () => {
    const f = await fixture(300);
    const a = join(f.dir, 'a.json');
    const b = join(f.dir, 'b.json');
    await writeFile(
      join(f.dir, 'one.ndjson'),
      f.docs
        .slice(0, 200)
        .map((d) => JSON.stringify(d))
        .join('\n'),
    );
    await writeFile(
      join(f.dir, 'two.ndjson'),
      f.docs
        .slice(200)
        .map((d) => JSON.stringify(d))
        .join('\n'),
    );
    await cli([
      'build',
      ...f.base,
      '--input',
      join(f.dir, 'one.ndjson'),
      '--segment-docs',
      '100',
      '--no-attach',
      '--metas',
      a,
    ]);
    await cli([
      'build',
      ...f.base,
      '--input',
      join(f.dir, 'two.ndjson'),
      '--no-attach',
      '--metas',
      b,
      '--stamp-base',
      '200',
    ]);
    const metasA = JSON.parse(await readFile(a, 'utf8')) as SegmentMeta[];
    expect(metasA.map((m) => m.docs)).toEqual([100, 100]);
    expect(await f.open().count()).toBe(0); // nothing attached yet
    await cli(['attach', ...f.base, '--metas', b, a]); // order on the command line does not matter
    const ix = f.open();
    expect(await ix.count()).toBe(300);
    expect((await ix.manifest(true)).segments).toHaveLength(3);
    const all = (await ix.search({ limit: 300 })).hits.map((h) => h.id);
    expect(all).toEqual(f.docs.map((d) => d.id).reverse()); // newest first across both builds
  });

  it('info prints generation, documents and segment sizes', async () => {
    const f = await fixture(150);
    await cli(['build', ...f.base, '--input', f.input, '--segment-docs', '100']);
    logs = [];
    await cli(['info', ...f.base]);
    const info = JSON.parse(logs.join('\n')) as {
      generation: number;
      docs: number;
      segments: Array<{ docs: number; deleted: number; stamps: number[]; bytes: number }>;
    };
    expect(info.docs).toBe(150);
    expect(info.segments.map((s) => s.docs)).toEqual([50, 100]);
    expect(info.segments.every((s) => s.bytes > 0 && s.deleted === 0)).toBe(true);
    expect(info.segments[1]!.stamps).toEqual([0, 99]);
  });

  it('compact merges by tier; merge --max-segment-docs groups adjacent segments; --rewrite drops deletes', async () => {
    const f = await fixture(400);
    await cli(['build', ...f.base, '--input', f.input, '--segment-docs', '50']);
    const ix = f.open();
    expect((await ix.manifest(true)).segments).toHaveLength(8);
    await cli(['compact', ...f.base, '--merge-factor', '4']);
    expect((await ix.manifest(true)).segments.length).toBeLessThan(8);
    expect(await ix.count()).toBe(400);

    const g = await fixture(400, 42);
    await cli(['build', ...g.base, '--input', g.input, '--segment-docs', '100']);
    const gx = g.open();
    await cli(['merge', ...g.base, '--max-segment-docs', '200']);
    expect((await gx.manifest(true)).segments.map((s) => s.docs)).toEqual([200, 200]);
    await gx.remove(g.docs.slice(0, 10).map((d) => d.id));
    await cli(['merge', ...g.base, '--max-segment-docs', '200']); // single groups: left alone
    expect((await gx.manifest(true)).segments.map((s) => s.deleted)).toEqual([0, 10]);
    await cli(['merge', ...g.base, '--max-segment-docs', '200', '--rewrite']);
    expect((await gx.manifest(true)).segments.map((s) => [s.docs, s.deleted])).toEqual([
      [200, 0],
      [190, 0],
    ]);
    expect(await gx.count()).toBe(390);
  });

  it('builds from gzip input and stdin-style blank lines', async () => {
    const f = await fixture(40);
    const gz = join(f.dir, 'docs.ndjson.gz');
    await writeFile(gz, gzipSync(f.docs.map((d) => JSON.stringify(d)).join('\n\n') + '\n'));
    await cli(['build', ...f.base, '--input', gz]);
    expect(await f.open().count()).toBe(40);
  });

  it('fails fast on bad usage', async () => {
    const f = await fixture(5);
    await expect(cli(['info', '--name', 'jobs', '--target', f.target])).rejects.toThrow('--schema is required');
    await expect(cli(['info', '--schema', f.schema, '--target', f.target])).rejects.toThrow('--name is required');
    await expect(cli(['frobnicate', ...f.base])).rejects.toThrow('unknown command frobnicate');
    await expect(cli(['info', ...f.base, '--format', 'v3'])).rejects.toThrow(/--format must be v1 or v2/);
    await expect(cli(['attach', ...f.base, '--format', 'v2'])).rejects.toThrow(/not supported for --format v2/);
    await expect(cli(['attach', ...f.base])).rejects.toThrow('--metas is required');
    await expect(cli(['build', ...f.base, '--input', f.input, '--segment-docs', 'lots'])).rejects.toThrow(
      '--segment-docs: expected an integer ≥ 1, got lots',
    );
    await expect(cli(['build', ...f.base, '--input', f.input, '--segment-docs', '0'])).rejects.toThrow(
      /--segment-docs/,
    );
    await expect(cli(['gc', ...f.base, '--keep', 'all'])).rejects.toThrow(/--keep/);
    await expect(cli(['gc', ...f.base, '--grace-ms', 'soon'])).rejects.toThrow(/--grace-ms: expected a number/);
    await expect(cli(['compact', ...f.base, '--merge-factor', '2.5'])).rejects.toThrow(/--merge-factor/);
    // --metas without a file name fails before building anything
    await expect(cli(['build', ...f.base, '--input', f.input, '--no-attach', '--metas'])).rejects.toThrow(
      '--metas is required',
    );
    await expect(readdir(f.target)).rejects.toThrow(/ENOENT/); // no segment objects were written
    await expect(cli(['build', ...f.base])).rejects.toThrow('--input is required');
  });

  it('prints usage for help', async () => {
    for (const h of [[], ['help'], ['-h']]) {
      logs = [];
      await cli(h);
      expect(logs.join('\n')).toMatch(/^usage: es-segments/);
    }
    expect(logs.join('\n')).toContain('--rewrite');
  });
});

describe('ndjson', () => {
  it('splits on newlines only, not on U+2028 / U+2029 inside JSON strings', async () => {
    const f = await fixture();
    const docs = [
      { id: '1', text: 'line\u2028separator' },
      { id: '2', text: 'paragraph\u2029separator' },
      { id: '3', text: 'plain' },
    ];
    const lines = docs.map((d) => JSON.stringify(d));
    expect(lines[0]).toContain('\u2028'); // JSON.stringify leaves it unescaped, which is valid JSON
    for (const [name, eol] of [
      ['lf', '\n'],
      ['crlf', '\r\n'],
    ] as const) {
      const path = join(f.dir, `separators-${name}.ndjson`);
      await writeFile(path, lines.join(eol) + eol);
      const seen: unknown[] = [];
      for await (const d of ndjson(path)) seen.push(d);
      expect(seen).toEqual(docs);
    }
  });

  it('reports the file and line of malformed JSON', async () => {
    const f = await fixture(1);
    const bad = join(f.dir, 'bad.ndjson');
    await writeFile(bad, '{"id":"a"}\n\n{"id":\n');
    const seen: unknown[] = [];
    await expect(
      (async () => {
        for await (const d of ndjson(bad)) seen.push(d);
      })(),
    ).rejects.toThrow(`${bad}:3:`);
    expect(seen).toEqual([{ id: 'a' }]);
  });
});

describe('targetStore', () => {
  it('opens an HTTP store for URLs and a directory store otherwise', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url} ${(init?.headers as Record<string, string>)?.authorization}`);
      return new Response('nope', { status: 404 });
    });
    vi.stubEnv('ES_STORE_TOKEN', 't0ken');
    try {
      expect(await targetStore('https://search.example.com/v1/store/').getSmall('ix/CURRENT', 10)).toBeNull();
      expect(calls).toEqual(['GET https://search.example.com/v1/store/o/ix/CURRENT?small=10 Bearer t0ken']);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
    const f = await fixture(1);
    const local = targetStore(join(f.dir, 'plain'));
    await local.put('a/b', 'x');
    expect((await local.getSmall('a/b', 10))!.bytes).toEqual(new TextEncoder().encode('x'));
  });
});
