// Malformed input, oversized bodies and bad configuration: the API answers with a 4xx error body, never a 500, and
// never echoes internals.
import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { products } from '@edge-search/core/testing';
import { checkConfig } from '../src/config.js';
import { enqueue, listObjects, type QueueLike } from '../src/ingest.js';

const admin = { authorization: 'Bearer admin-key-2', 'content-type': 'application/json' };
const reader = { authorization: 'Bearer search-key', 'content-type': 'application/json' };
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`https://search.test${path}`, init);
const post = (path: string, body: string, headers: Record<string, string> = admin) =>
  call(path, { method: 'POST', headers, body });
const errorOf = async (r: Response) => ((await r.json()) as { error: { code: string; message: string } }).error;

describe('HTTP input handling', () => {
  it('answers a malformed percent-encoded document id with 400, not 500', async () => {
    const r = await call('/v1/indexes/products/documents/%E0%A4%A', { headers: reader });
    expect(r.status).toBe(400);
    expect((await errorOf(r)).code).toBe('invalid_request');
  });

  it('rejects JSON bodies that are not objects with 400', async () => {
    for (const bad of ['null', '42', '"text"', '[1,2]', 'true']) {
      for (const path of ['/documents/delete', '/search']) {
        const r = await post(`/v1/indexes/products${path}`, bad);
        expect(r.status, `${path} ${bad}`).toBe(400);
        expect((await errorOf(r)).code).toBe('invalid_request');
      }
    }
    expect((await post('/v1/indexes/products/documents/delete', '{"ids": "x"}')).status).toBe(400);
    expect((await post('/v1/indexes/products/search', '{oops')).status).toBe(400);
  });

  it('tolerates optional bodies that are not objects', async () => {
    expect((await post('/v1/indexes/products/maintenance', 'null')).status).toBe(200);
    expect((await post('/v1/indexes/products/maintenance', '')).status).toBe(200);
  });

  it('rejects malformed document uploads', async () => {
    for (const bad of ['{"id":"x"}', 'not json', '']) {
      const r = await post('/v1/indexes/products/documents', bad);
      expect(r.status, bad).toBe(400);
    }
    const nd = await post('/v1/indexes/products/documents', '{"id":"a"}\n{broken', {
      ...admin,
      'content-type': 'application/x-ndjson',
    });
    expect(nd.status).toBe(400);
  });

  it('rejects oversized bodies with 413 whether or not Content-Length is honest', async () => {
    const big = JSON.stringify([{ id: 'x', name: 'y'.repeat(300 * 1024) }]);
    const r = await post('/v1/indexes/products/documents', big);
    expect(r.status).toBe(413);
    expect((await errorOf(r)).code).toBe('too_large');
    // chunked upload: no Content-Length to check, the limit is enforced on the bytes read
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new TextEncoder().encode('[' + ' '.repeat(64 * 1024)));
      },
    });
    const s = await call('/v1/indexes/products/documents', {
      method: 'POST',
      headers: admin,
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(s.status).toBe(413);
  });

  it('rejects invalid query strings with 400', async () => {
    for (const q of [
      'filters=%7Bnot-json',
      'near=1,2',
      'near=a,b,c',
      'hybrid=bogus',
      'limit=abc',
      'sort=nosuchfield',
      'facets=nosuchfield',
    ]) {
      const r = await call(`/v1/indexes/products/search?q=video&${q}`, { headers: reader });
      expect(r.status, q).toBe(400);
    }
  });

  it('does not leak internals in error bodies', async () => {
    const r = await call('/v1/indexes/products/search?q=a&sort=nosuchfield', { headers: reader });
    const text = JSON.stringify(await errorOf(r));
    expect(text).not.toMatch(/SELECT|sqlite|stack|at .*\.ts/i);
    const unknown = await call('/v1/indexes/products/nonsense', { headers: admin });
    expect(unknown.status).toBe(404);
    expect((await call('/v1/indexes/products/stats', { headers: reader })).status).toBe(403);
  });

  it('validates /ingest and /vectors parameters', async () => {
    for (const bad of ['{}', '{"keys": "a.ndjson"}', '{"keys": [1]}', '{"prefix": 5}', '{"keys": []}']) {
      const r = await post('/v1/indexes/products/ingest', bad);
      expect(r.status, bad).toBe(400);
    }
    expect((await post('/v1/indexes/products/vectors?space=text', '')).status).toBe(400); // not hybrid
    expect((await post('/v1/indexes/hybrid/vectors', '')).status).toBe(400); // no space
    const noSpace = await post('/v1/indexes/hybrid/vectors?space=nope', '{"id":"a","values":[1]}');
    expect(noSpace.status).toBeGreaterThanOrEqual(400);
    expect(noSpace.status).toBeLessThan(500);
    const bad = await post('/v1/indexes/hybrid/vectors?space=image', '{"id":"a"}');
    expect(bad.status).toBe(400);
  });

  it('answers preflight requests only for configured origins', async () => {
    const r = await call('/v1/indexes/products/search', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.test' },
    });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('stores nothing for rejected writes', async () => {
    await post('/v1/indexes/products/documents', JSON.stringify(products));
    const before = (await (await call('/v1/indexes/products/stats', { headers: admin })).json()) as { docs: number };
    await post('/v1/indexes/products/documents', '[{"id":"ok1","name":"fine"}, 7]');
    const after = (await (await call('/v1/indexes/products/stats', { headers: admin })).json()) as { docs: number };
    expect(after.docs).toBe(before.docs);
  });
});

describe('ingest helpers', () => {
  it('lists given keys as is and rejects buckets that cannot list', async () => {
    expect(await listObjects({} as never, { keys: ['a.ndjson'] })).toEqual(['a.ndjson']);
    await expect(listObjects({} as never, { prefix: 'p/' })).rejects.toThrow(/cannot list/);
  });

  it('lists only ndjson objects across pages, sorted', async () => {
    const pages = [
      { objects: [{ key: 'p/b.ndjson' }, { key: 'p/readme.txt' }], truncated: true, cursor: 'c1' },
      { objects: [{ key: 'p/a.ndjson.gz' }, { key: 'p/c.ndjson.bak' }], truncated: false },
    ];
    let i = 0;
    const bucket = { list: async () => pages[i++]! } as never;
    expect(await listObjects(bucket, { prefix: 'p/' })).toEqual(['p/a.ndjson.gz', 'p/b.ndjson']);
  });

  it('enqueues in batches of at most 100', async () => {
    const sizes: number[] = [];
    const queue: QueueLike = { sendBatch: async (m) => void sizes.push(m.length) };
    const keys = Array.from({ length: 250 }, (_, i) => `k${i}`);
    expect(await enqueue(queue, 'ix', keys)).toBe(250);
    expect(sizes).toEqual([100, 100, 50]);
    expect(await enqueue(queue, 'ix', [])).toBe(0);
  });
});

describe('checkConfig', () => {
  const schema = { fields: { name: { type: 'text' } } } as never;
  const ok = { indexes: { a: { backend: 'd1', d1: ['DB'], schema } } } as never;

  it('accepts a minimal config and returns it', () => {
    expect(checkConfig(ok)).toBe(ok);
  });

  it('rejects structurally wrong configs with a precise message', () => {
    const cases: Array<[unknown, RegExp]> = [
      [null, /indexes/],
      [{}, /indexes/],
      [{ indexes: { a: null } }, /index a/],
      [{ indexes: { '1bad': { backend: 'd1', d1: ['DB'], schema } } }, /index name/],
      [{ indexes: { a: { backend: 'd1', d1: ['DB'] } } }, /missing schema/],
      [{ indexes: { a: { backend: 'd1', d1: [], schema } } }, /binding names/],
      [{ indexes: { a: { backend: 'durable-object', binding: 'B', shards: 0, schema } } }, /shards/],
      [{ indexes: { a: { backend: 'durable-object', binding: 'B', shards: 1.5, schema } } }, /shards/],
      [{ indexes: { a: { backend: 'memory', bucket: 'B', schema } } }, /source/],
      [{ indexes: { a: { backend: 'segments', schema } } }, /bucket/],
      [{ indexes: { a: { backend: 'nope', schema } } }, /unknown backend/],
      [
        { indexes: { a: { backend: 'd1', d1: ['A', 'B'], schema, move: { d1: ['A', 'B', 'C'], mode: 'off' } } } },
        /multiple/,
      ],
      [{ indexes: { a: { backend: 'd1', d1: ['A'], schema, move: { d1: ['A'], mode: 'later' } } } }, /move.mode/],
      [
        { indexes: { a: { backend: 'd1', d1: ['A'], schema, move: { d1: ['A'], mode: 'dual', readFrom: 'x' } } } },
        /readFrom/,
      ],
      [
        { indexes: { a: { backend: 'segments', bucket: 'B', schema, move: { d1: ['A'], mode: 'off' } } } },
        /d1 backend/,
      ],
      [{ indexes: { a: { backend: 'd1', d1: ['A'], schema, hybrid: { spaces: [] } } } }, /at least one space/],
      [{ indexes: { a: { backend: 'd1', d1: ['A'], schema, hybrid: { spaces: [{ name: 'x' }] } } } }, /space needs/],
      [
        {
          indexes: {
            a: {
              backend: 'd1',
              d1: ['A'],
              schema,
              hybrid: { spaces: [{ name: 'Bad Name', vectorize: 'V', ai: 'AI' }] },
            },
          },
        },
        /invalid hybrid space name/,
      ],
      [
        {
          indexes: {
            a: {
              backend: 'd1',
              d1: ['A'],
              schema,
              hybrid: {
                spaces: [
                  { name: 'x', vectorize: 'V', ai: 'AI' },
                  { name: 'x', vectorize: 'W', ai: 'AI' },
                ],
              },
            },
          },
        },
        /duplicate/,
      ],
      [{ indexes: {}, maxBodyBytes: 0 }, /maxBodyBytes/],
      [{ indexes: {}, maxBodyBytes: 1.5 }, /maxBodyBytes/],
      [{ indexes: { a: { backend: 'd1', d1: ['A'], schema, cacheTtl: -1 } } }, /cacheTtl/],
      [{ indexes: {}, corsOrigins: 'https://a.test' }, /corsOrigins/],
    ];
    for (const [c, re] of cases) expect(() => checkConfig(c as never), JSON.stringify(c)).toThrow(re);
  });
});
