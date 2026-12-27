import { createHash, createHmac } from 'node:crypto';
import type { SearchSchema } from '@edge-search/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openCdnSearchIndex } from '../src/v2/client.js';
import { SegmentsV2Index } from '../src/v2/index.js';
import { s3FetchV2, type S3CredentialsV2 } from '../src/v2/s3.js';
import { httpChunkStore, memoryStoreV2, type FetchLike } from '../src/v2/store.js';

const bytes = (n: number, seed = 0) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);
const strict = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const REGION = 'eu-test-1';
const KEYS = { accessKeyId: 'test-key', secretAccessKey: 'test-secret/+key', sessionToken: 'test-session' };

/** The signature a server computes for a request, written against node:crypto independently of the store. */
function expectedSignature(req: Request, body: Uint8Array, secret: string): string {
  const [, day, region, signedHeaders] =
    /Credential=[^/]+\/(\d+)\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+)/.exec(
      req.headers.get('authorization')!,
    )!;
  const url = new URL(req.url);
  const query = [...url.searchParams].map(([k, v]) => [strict(k), strict(v)] as const);
  query.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonical = [
    req.method,
    strict(decodeURIComponent(url.pathname)).replaceAll('%2F', '/'),
    query.map((q) => q.join('=')).join('&'),
    ...signedHeaders!.split(';').map((h) => `${h}:${h === 'host' ? url.host : req.headers.get(h)}`),
    '',
    signedHeaders,
    createHash('sha256').update(body).digest('hex'),
  ].join('\n');
  const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();
  const key = [day!, region!, 's3', 'aws4_request'].reduce<string | Buffer>(hmac, `AWS4${secret}`);
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = `AWS4-HMAC-SHA256\n${req.headers.get('x-amz-date')}\n${scope}\n${createHash('sha256').update(canonical).digest('hex')}`;
  return hmac(key as Buffer, toSign).toString('hex');
}

type S3Options = S3CredentialsV2 & { url: string };

/** An S3 server behind `fetch`: one path-style bucket named `bucket`, which refuses requests with a bad signature. */
function fakeS3() {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');
  const error = (status: number, code: string) =>
    new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status });

  const fetch: FetchLike = async (input, init) => {
    const req = new Request(input, init);
    const body = new Uint8Array(await req.clone().arrayBuffer());
    const [, bucket, ...rest] = new URL(req.url).pathname.split('/');
    const key = decodeURIComponent(rest.join('/'));
    if (!req.headers.get('authorization')?.endsWith(`Signature=${expectedSignature(req, body, KEYS.secretAccessKey)}`))
      return error(403, 'SignatureDoesNotMatch');
    if (bucket !== 'bucket') return error(404, 'NoSuchBucket');

    if (req.method === 'PUT') {
      objects.set(key, { bytes: body, etag: md5(body) });
      return new Response(null, { headers: { etag: `"${md5(body)}"` } });
    }
    if (req.method === 'DELETE') {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    const cur = objects.get(key);
    if (!cur) return error(404, 'NoSuchKey');
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
    if (range && Number(range[1]) >= cur.bytes.length) return error(416, 'InvalidRange');
    const data = range ? cur.bytes.slice(Number(range[1]), Number(range[2]) + 1) : cur.bytes.slice();
    const headers = { etag: `"${cur.etag}"`, 'content-length': String(data.length) };
    return new Response(data, { status: range ? 206 : 200, headers });
  };
  const options: S3Options = { ...KEYS, region: REGION, url: 'https://s3.test/bucket', fetch };
  return { options };
}

/**
 * The tests run against the fake, and also against a real server when `S3_TEST_URL` (bucket URL), `S3_TEST_REGION`,
 * `S3_TEST_ACCESS_KEY_ID` and `S3_TEST_SECRET_ACCESS_KEY` are set. Use a throwaway bucket.
 */
const env = process.env;
const servers: Array<[string, () => S3Options]> = [['a fake server', () => fakeS3().options]];
if (env.S3_TEST_URL) {
  servers.push([
    env.S3_TEST_URL,
    () => ({
      url: env.S3_TEST_URL!,
      region: env.S3_TEST_REGION ?? 'us-east-1',
      accessKeyId: env.S3_TEST_ACCESS_KEY_ID!,
      secretAccessKey: env.S3_TEST_SECRET_ACCESS_KEY!,
    }),
  ]);
}
const run = `t${Date.now().toString(36)}`;
let seq = 0;
const prefix = () => `${run}-${seq++}`;

afterEach(() => {
  vi.useRealTimers();
});

describe('s3FetchV2', () => {
  // Published examples: https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
  const sign = async (url: string, init: RequestInit) => {
    vi.useFakeTimers({ now: Date.UTC(2013, 4, 24) });
    let sent: Request | undefined;
    const fetch = s3FetchV2({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      fetch: async (input, i) => {
        sent = new Request(input, i);
        return new Response();
      },
    });
    await fetch(url, init);
    return sent!.headers.get('authorization')!.split('Signature=')[1];
  };
  const host = 'https://examplebucket.s3.amazonaws.com';

  it('matches the signatures in the AWS documentation', async () => {
    expect(await sign(`${host}/test.txt`, { headers: { range: 'bytes=0-9' } })).toBe(
      'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
    expect(
      await sign(`${host}/test$file.text`, {
        method: 'PUT',
        body: new TextEncoder().encode('Welcome to Amazon S3.'),
        headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
      }),
    ).toBe('98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
    expect(await sign(`${host}/?lifecycle`, {})).toBe(
      'fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543',
    );
    expect(await sign(`${host}/?max-keys=2&prefix=J`, {})).toBe(
      '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7',
    );
  });

  it('sorts canonical query parameters by key then value and strips stale authorization headers', async () => {
    vi.useFakeTimers({ now: Date.UTC(2013, 4, 24) });
    let sent: Request | undefined;
    const fetch = s3FetchV2({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      fetch: async (input, i) => {
        sent = new Request(input, i);
        return new Response();
      },
    });
    // Hyphen (ASCII 45) sorts before '=' (ASCII 61), so sorting raw "k=v" strings would put "a-b=1" before "a=2".
    await fetch(`${host}/?a-b=1&a=2&a=1`, { headers: { authorization: 'Bearer stale' } });
    const sig = sent!.headers.get('authorization')!.split('Signature=')[1];
    expect(sent!.headers.get('authorization')).not.toContain('SignedHeaders=authorization');
    expect(sig).toBe(expectedSignature(sent!, new Uint8Array(0), 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'));
  });
});

describe.each(servers)('signed reads from %s', (_, options) => {
  /** Puts objects with signed requests and returns their cleanup. */
  const upload = async (o: S3Options, objects: Iterable<[string, Uint8Array]>) => {
    const signed = s3FetchV2(o);
    const urls: string[] = [];
    for (const [key, data] of objects) {
      const url = `${o.url}/${key.split('/').map(encodeURIComponent).join('/')}`;
      expect((await signed(url, { method: 'PUT', body: data as BodyInit })).status).toBe(200);
      urls.push(url);
    }
    return () => Promise.all(urls.map((url) => signed(url, { method: 'DELETE' })));
  };

  it('httpChunkStore reads ranges and small objects', async () => {
    const o = options();
    const key = `${prefix()}/h!'()*~ é%20&+`; // characters that URL and SigV4 encoding treat differently
    const data = bytes(150_000);
    const cleanup = await upload(o, [[key, data]]);
    const store = httpChunkStore(o.url, { fetch: s3FetchV2(o) });
    expect(await store.getRange(key, 65_000, 70_000)).toEqual(data.slice(65_000, 135_000));
    expect(await store.getSmall(key)).toMatchObject({ bytes: data, size: data.length });
    expect(await store.getSmall(`${key}-missing`)).toBeNull();
    await cleanup();
  });

  it('refuses unsigned and wrongly signed reads', async () => {
    const o = options();
    const unsigned = httpChunkStore(o.url, { fetch: o.fetch });
    await expect(unsigned.getSmall('a')).rejects.toThrow('HTTP 403');
    const wrong = httpChunkStore(o.url, { fetch: s3FetchV2({ ...o, secretAccessKey: 'other' }) });
    await expect(wrong.getSmall('a')).rejects.toThrow('HTTP 403');
  });

  it('openCdnSearchIndex searches an index in a private bucket', async () => {
    type Doc = { id: string; title: string; year: number };
    const schema: SearchSchema<Doc> = { id: 'id', fields: { title: {} }, facets: ['year'], sortable: ['year'] };
    const o = options();
    const name = prefix();
    const local = memoryStoreV2();
    const docs = Array.from({ length: 3000 }, (_, i) => ({
      id: `d${i}`,
      title: i % 1000 === 0 ? 'railroad strike' : `county fair ${i}`,
      year: 1900 + (i % 7),
    }));
    await new SegmentsV2Index<Doc>({ store: local, name, schema }).upsert(docs);
    const cleanup = await upload(
      o,
      [...local.objects].map(([key, v]) => [key, v.bytes]),
    );

    const ix = openCdnSearchIndex<Doc>(o.url, schema, { name, fetch: s3FetchV2(o) });
    const res = await ix.search({ q: '"railroad strike"', facets: ['year'], sort: [{ field: 'year', dir: 'desc' }] });
    expect(res.hits.map((h) => h.id)).toEqual(['d1000', 'd2000', 'd0']);
    expect(await ix.get(['d7'])).toEqual([docs[7]]);
    await cleanup();
  });
});
