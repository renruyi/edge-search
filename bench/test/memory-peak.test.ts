// Memory regression guard: a 20k-job memory index (≈ 56 MB of heap once loaded) must load from and save to a
// snapshot under an 80 MB heap with format v3, where the v2 (buffered JSON) path needs ≈ 94 MB. Each case runs in a
// child process with --max-old-space-size (bench/local/memory-peak.ts); a few seconds each.
// Only the v3 side is asserted: whether the v2 path exhausts the heap depends on the V8 version (it fits on Node 24),
// so its outcome is logged for comparison instead.
import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prepare, run } from '../local/memory-peak.ts';

const LIMIT_MB = 80;

describe(`memory snapshots under a ${LIMIT_MB} MB heap (20k job postings)`, () => {
  let p: Awaited<ReturnType<typeof prepare>>;
  beforeAll(async () => {
    p = await prepare(20_000);
  }, 120_000);
  afterAll(() => rmSync(p.dir, { recursive: true, force: true }));

  it('v3 loads', () => {
    const v3 = run('v3-load', p.v3, LIMIT_MB);
    expect(v3).not.toBeNull();
    expect(v3!.indexMB).toBeGreaterThan(40); // the index itself is most of the budget
    console.log('v2 load under the same limit:', run('v2-load', p.v2, LIMIT_MB) ?? 'out of memory');
  }, 120_000);

  it('v3 saves', () => {
    expect(run('v3-save', p.v3, LIMIT_MB)).not.toBeNull();
    console.log('v2 save under the same limit:', run('v2-save', p.v3, LIMIT_MB) ?? 'out of memory');
  }, 120_000);
});
