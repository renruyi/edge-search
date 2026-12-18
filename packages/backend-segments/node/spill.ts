/**
 * Postings spill runs in temporary files (bounded-memory offline builds).
 *
 * @module
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { SpillRun, SpillStore } from '../src/builder.js';
import { drained } from './fs-store.js';

/** A {@link SpillStore} writing each run to its own file in `dir` (created on first use). */
export function fileSpill(dir: string): SpillStore {
  let n = 0;
  return {
    async create() {
      await mkdir(dir, { recursive: true });
      const file = join(dir, `run-${process.pid}-${Date.now()}-${n++}.bin`);
      const ws = createWriteStream(file);
      let failed: Error | null = null;
      ws.on('error', (e) => (failed ??= e)); // reported by the next write / close, never an uncaught 'error'
      const check = () => {
        if (failed) throw failed;
      };
      return {
        async write(b) {
          check();
          if (!ws.write(b)) await drained(ws);
          check();
        },
        async close(): Promise<SpillRun> {
          check();
          await new Promise<void>((r, j) => ws.end((e?: Error | null) => (e ? j(e) : r())));
          check();
          return {
            async *read() {
              for await (const c of createReadStream(file, { highWaterMark: 1 << 20 }))
                yield new Uint8Array(c as Buffer);
            },
            remove: () => rm(file, { force: true }),
          };
        },
      };
    },
  };
}
