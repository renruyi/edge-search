/**
 * A {@link SegmentStore} on a local directory (offline builds, tests). Single writer: `putIf` compares content hashes
 * without a lock.
 *
 * @module
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { SearchError } from '@edge-search/core';
import type { SegmentStore } from '../src/store.js';

const etagOf = (b: Uint8Array) => createHash('md5').update(b).digest('hex');

/** @internal Resolves on 'drain', or once the stream errors or closes (the caller then checks for the error). */
export const drained = (ws: NodeJS.WritableStream): Promise<void> =>
  new Promise((r) => {
    const done = () => {
      ws.off('drain', done);
      ws.off('error', done);
      ws.off('close', done);
      r();
    };
    ws.once('drain', done);
    ws.once('error', done);
    ws.once('close', done);
  });

/** A {@link SegmentStore} on a local directory: keys map to files below `root`; `..` segments are rejected. */
export function fsStore(root: string): SegmentStore {
  const path = (key: string) => {
    if (key.split('/').includes('..')) throw new SearchError('invalid_request', `bad key ${key}`);
    return join(root, ...key.split('/'));
  };
  const write = async (key: string, data: Uint8Array | string) => {
    await mkdir(dirname(path(key)), { recursive: true });
    await writeFile(path(key), data);
  };
  return {
    async read(key, offset, length) {
      const fh = await open(path(key), 'r').catch(() => {
        throw new SearchError('backend_error', `missing object ${key}`);
      });
      try {
        const buf = new Uint8Array(length);
        const { bytesRead } = await fh.read(buf, 0, length, offset);
        return buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    },
    async getSmall(key, max) {
      let st;
      try {
        st = await stat(path(key));
      } catch {
        return null;
      }
      if (st.size > max) throw new SearchError('too_large', `${key} is larger than ${max} bytes`);
      const bytes = new Uint8Array(await readFile(path(key)));
      return { bytes, etag: etagOf(bytes) };
    },
    put: write,
    async putIf(key, data, etag) {
      let cur: string | null;
      try {
        cur = etagOf(new Uint8Array(await readFile(path(key))));
      } catch {
        cur = null;
      }
      if (cur !== etag) return false;
      await write(key, data);
      return true;
    },
    async *list(prefix) {
      const out: Array<{ key: string; size: number; uploaded: number }> = [];
      const walk = async (dir: string) => {
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const p = join(dir, e.name);
          if (e.isDirectory()) await walk(p);
          else {
            const key = relative(root, p).split(sep).join('/');
            if (key.startsWith(prefix)) {
              const st = await stat(p);
              out.push({ key, size: st.size, uploaded: st.mtimeMs });
            }
          }
        }
      };
      await walk(root);
      out.sort((a, b) => (a.key < b.key ? -1 : 1));
      yield* out;
    },
    async delete(keys) {
      for (const k of keys) await rm(path(k), { force: true });
    },
    async writer(key) {
      await mkdir(dirname(path(key)), { recursive: true });
      const ws = createWriteStream(path(key));
      let size = 0;
      // Stream errors (EISDIR, ENOSPC, …) surface from the next write / close instead of crashing the process as an
      // unhandled 'error' event.
      let failed: Error | null = null;
      ws.on('error', (e) => (failed ??= e));
      const check = () => {
        if (failed) throw failed;
      };
      return {
        async write(c) {
          check();
          size += c.length;
          if (!ws.write(c)) await drained(ws);
          check();
        },
        async close() {
          check();
          await new Promise<void>((res, rej) => ws.end((e?: Error | null) => (e ? rej(e) : res())));
          check();
          return size;
        },
        async abort() {
          ws.destroy();
          await rm(path(key), { force: true });
        },
      };
    },
  };
}
