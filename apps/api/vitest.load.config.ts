import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// The academic RLS load test (*.load.spec.ts; threat model Q-10, Milestone 1
// task 8). Heavy and slow (about 2 million rows, pgbench), so it is not part
// of `test`, `test:integration` or local CI. Run it on purpose with
// `pnpm --filter @ivu/api test:load`; it starts its own PostgreSQL container
// (needs Docker) and stops it at the end. Ryuk stays off as in
// vitest.integration.config.ts (review S5).
process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.load.spec.ts'],
    fileParallelism: false,
    testTimeout: 1_800_000,
    hookTimeout: 1_800_000,
  },
  plugins: [swc.vite({ module: { type: 'es6' } })],
});
