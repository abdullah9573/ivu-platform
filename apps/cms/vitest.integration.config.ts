import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Integration tests of the CMS (Milestone 1 task 33): Payload against a real
// PostgreSQL database of the run's own (src/testing/global-setup.ts; the
// shared local server when IVU_TEST_SHARED=1, a fresh container in CI).
process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';

export default defineConfig({
  resolve: {
    alias: {
      '@payload-config': path.resolve(import.meta.dirname, 'src/payload.config.ts'),
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
  test: {
    globals: true,
    include: ['src/**/*.int.spec.ts'],
    globalSetup: ['src/testing/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
