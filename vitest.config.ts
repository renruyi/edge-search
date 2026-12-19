import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@edge-search/core/testing': src('./packages/core/testing/contract.ts'),
      '@edge-search/core': src('./packages/core/src/index.ts'),
      '@edge-search/memory': src('./packages/backend-memory/src/index.ts'),
      '@edge-search/sqlite/node': src('./packages/backend-sqlite/src/node.ts'),
      '@edge-search/sqlite': src('./packages/backend-sqlite/src/index.ts'),
      '@edge-search/sharded': src('./packages/backend-sharded/src/index.ts'),
      '@edge-search/hybrid': src('./packages/hybrid/src/index.ts'),
      '@edge-search/segments/node': src('./packages/backend-segments/node/index.ts'),
      '@edge-search/segments': src('./packages/backend-segments/src/index.ts'),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'bench/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'packages/worker/test/**'],
    // Coverage instrumentation on a busy CI runner makes the heavier index-building tests several times slower than
    // the 5 s default allows.
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      // The worker package is tested in Miniflare (`pnpm test:workers`), outside this run.
      include: ['packages/*/src/**', 'packages/backend-segments/node/**'],
      exclude: ['packages/worker/**'],
      reporter: ['text-summary', 'html', 'json-summary'],
      // Floors just under the measured totals, so coverage can only go up.
      thresholds: { lines: 94, branches: 85, functions: 92, statements: 93 },
    },
  },
});
