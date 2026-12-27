/**
 * Request signing (AWS Signature Version 4) for private S3-compatible buckets: AWS S3, Hetzner, Ceph, MinIO, R2's S3
 * API, … It uses Web Crypto, so there is no SDK dependency.
 *
 * Keep the credentials on a server: anything that can sign can read the whole bucket.
 *
 * @module
 */
import { utf8 } from '../bytes.js';
import type { FetchLike } from './store.js';

export interface S3CredentialsV2 {
  accessKeyId: string;
  secretAccessKey: string;
  /** For temporary credentials. */
  sessionToken?: string;
  /** Region the bucket is in, e.g. `eu-central-1`, `fsn1`, or `auto` on R2. */
  region: string;
  /** Underlying fetch implementation (default `globalThis.fetch`). */
  fetch?: FetchLike;
}

const hex = (b: ArrayBuffer): string => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const sha256 = async (b: Uint8Array): Promise<string> => hex(await crypto.subtle.digest('SHA-256', b as BufferSource));
/** Percent-encodes everything but RFC 3986 unreserved characters, as SigV4 canonical requests require. */
const encode = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

async function hmac(key: BufferSource, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, utf8(data) as BufferSource);
}

/**
 * A `fetch` that signs every request for S3 (AWS Signature Version 4, payload included). With it, the read-only stores
 * work on a private bucket:
 *
 * ```ts
 * const jobs = openCdnSearchIndex('https://my-bucket.fsn1.your-objectstorage.com', schema, {
 *   name: 'jobs',
 *   fetch: s3FetchV2({ region: 'fsn1', accessKeyId, secretAccessKey }),
 * });
 * ```
 */
export function s3FetchV2(o: S3CredentialsV2): FetchLike {
  const send: FetchLike = o.fetch ?? globalThis.fetch.bind(globalThis);
  let signingKey: { day: string; key: Promise<ArrayBuffer> } | undefined;

  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const body = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
    const now = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
    const day = now.slice(0, 8);
    const scope = `${day}/${o.region}/s3/aws4_request`;

    const headers = new Headers(req.headers);
    headers.delete('host');
    headers.delete('authorization');
    headers.set('x-amz-date', now);
    headers.set('x-amz-content-sha256', await sha256(body ?? new Uint8Array(0)));
    if (o.sessionToken) headers.set('x-amz-security-token', o.sessionToken);

    const signed = [['host', url.host], ...headers].sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
    const names = signed.map(([k]) => k).join(';');
    const query = [...url.searchParams]
      .map(([k, v]) => [encode(k), encode(v)] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join('&');
    const canonical = [
      req.method,
      url.pathname
        .split('/')
        .map((p) => encode(decodeURIComponent(p)))
        .join('/'),
      query,
      ...signed.map(([k, v]) => `${k}:${v!.trim().replace(/[ \t]+/g, ' ')}`),
      '',
      names,
      headers.get('x-amz-content-sha256'),
    ].join('\n');

    if (signingKey?.day !== day) {
      const key = hmac(utf8(`AWS4${o.secretAccessKey}`) as BufferSource, day)
        .then((k) => hmac(k, o.region))
        .then((k) => hmac(k, 's3'))
        .then((k) => hmac(k, 'aws4_request'));
      signingKey = { day, key };
    }
    const toSign = `AWS4-HMAC-SHA256\n${now}\n${scope}\n${await sha256(utf8(canonical))}`;
    const signature = hex(await hmac(await signingKey.key, toSign));
    headers.set(
      'authorization',
      `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}`,
    );
    return send(url.href, { method: req.method, headers, body: body as BodyInit | undefined, signal: req.signal });
  };
}
