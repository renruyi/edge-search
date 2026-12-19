// Keys limited to some indexes share one R2 bucket with every other index (snapshots, segments, staging). /ingest and
// /export confine them to their own index's staging prefix and exports; keys for every index stay unrestricted.
import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { products, schema } from '@edge-search/core/testing';
import { checkConfig } from '../src/config.js';

const E = env as unknown as { DATA: R2Bucket };
const as = (key: string) => ({ authorization: `Bearer ${key}`, 'content-type': 'application/json' });
const post = (path: string, body: unknown, key: string) =>
  SELF.fetch(`https://search.test${path}`, { method: 'POST', headers: as(key), body: JSON.stringify(body) });
const ndjson = (ids: string[]) => ids.map((id) => JSON.stringify({ ...products[0]!, id })).join('\n') + '\n';

describe('bucket scope of index-limited keys', () => {
  it('ingests only from the index staging prefix and its exports', async () => {
    await E.DATA.put('staging/sharded/a.ndjson', ndjson(['scoped-1', 'scoped-2']));
    await E.DATA.put('staging/shardedx/b.ndjson', ndjson(['other-1']));
    await E.DATA.put('sources/catalog/secret.ndjson', ndjson(['other-2']));

    const ok = await post('/v1/indexes/sharded/ingest', { prefix: 'staging/sharded/' }, 'sharded-writer');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ingested: 2, objects: 1 });

    for (const body of [
      {}, // whole bucket
      { prefix: 'sources/catalog/' }, // another index's source
      { prefix: 'staging/sharded' }, // no trailing slash: would also list staging/shardedx/
      { keys: ['staging/sharded/a.ndjson', 'sources/catalog/secret.ndjson'] },
      { keys: ['staging/shardedx/b.ndjson'] },
    ]) {
      const r = await post('/v1/indexes/sharded/ingest', body, 'sharded-writer');
      expect(r.status, JSON.stringify(body)).toBe(403);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('forbidden');
    }
  });

  it('exports only under exports/<index>/ and re-ingests from there', async () => {
    const bad = await post('/v1/indexes/sharded/export', { prefix: 'catalog/' }, 'sharded-admin');
    expect(bad.status).toBe(403);
    const ex = await post('/v1/indexes/sharded/export', { prefix: 'exports/sharded/manual' }, 'sharded-admin');
    expect(ex.status).toBe(200);
    const { keys } = (await ex.json()) as { keys: string[] };
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => k.startsWith('exports/sharded/manual'))).toBe(true);
    // the default prefix (exports/<index>/<time>) is allowed too
    expect((await post('/v1/indexes/sharded/export', {}, 'sharded-admin')).status).toBe(200);
    const back = await post('/v1/indexes/sharded/ingest', { keys }, 'sharded-admin');
    expect(back.status).toBe(200);
  });

  it('leaves keys for every index unrestricted', async () => {
    await E.DATA.put('elsewhere/c.ndjson', ndjson(['admin-1']));
    const r = await post('/v1/indexes/sharded/ingest', { prefix: 'elsewhere/' }, 'admin-key-2');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ingested: 1 });
  });

  it('validates stagingPrefix in the config', () => {
    const base = { indexes: { a: { backend: 'd1' as const, d1: ['DB'], schema } } };
    expect(() => checkConfig({ indexes: { a: { ...base.indexes.a, stagingPrefix: 'in/a/' } } })).not.toThrow();
    expect(() => checkConfig({ indexes: { a: { ...base.indexes.a, stagingPrefix: 'in/a' } } })).toThrow(
      /stagingPrefix/,
    );
  });
});
