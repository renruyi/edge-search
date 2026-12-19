// The segments HTTP store protocol against a real (local) R2 binding: paged and full listings, HEAD, and what a
// retried multipart complete looks like after the first one landed.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { handleStoreRequest, type R2Multipart } from '@edge-search/segments';

const bucket = (env as unknown as { DATA: R2Bucket }).DATA as unknown as R2Multipart;
const BASE = 'https://search.test/store';
const send = async (method: string, path: string, body?: BodyInit) =>
  (await handleStoreRequest(new Request(BASE + path, { method, body }), path.split('?')[0]!, bucket))!;

describe('store protocol on R2', () => {
  it('pages listings with cursors and still answers a full listing without limit', async () => {
    const keys = Array.from({ length: 5 }, (_, i) => `proto/list/${i}`);
    for (const k of keys) await bucket.put(k, k);
    const paged: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const q = `/list?prefix=proto/list/&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = (await (await send('GET', q)).json()) as { objects: Array<{ key: string }>; cursor?: string };
      paged.push(...page.objects.map((o) => o.key));
      cursor = page.cursor;
      pages++;
    } while (cursor);
    expect(paged).toEqual(keys);
    expect(pages).toBe(3);

    const full = (await (await send('GET', '/list?prefix=proto/list/')).json()) as Array<{ key: string; size: number }>;
    expect(full.map((o) => o.key)).toEqual(keys);
    expect(full[0]!.size).toBe(keys[0]!.length);
  });

  it('HEAD reports the size; a repeated complete fails, which the client settles with HEAD', async () => {
    const created = (await (await send('POST', '/mpu/proto/mpu')).json()) as { uploadId: string };
    const id = encodeURIComponent(created.uploadId);
    const part = await (await send('PUT', `/mpu/proto/mpu?id=${id}&part=1`, new Uint8Array(300))).json();
    const done = () => send('POST', `/mpu/proto/mpu?id=${id}&done`, JSON.stringify([part]));
    expect((await done()).status).toBe(200);
    expect((await done()).status).toBe(502);
    const head = await send('HEAD', '/o/proto/mpu');
    expect(head.status).toBe(200);
    expect(head.headers.get('x-object-size')).toBe('300');
    expect((await send('HEAD', '/o/proto/none')).status).toBe(404);
  });
});
