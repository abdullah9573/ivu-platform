import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// Integration tests (*.int.spec.ts): run against a real PostgreSQL started by
// Testcontainers (src/platform/db/testing/global-setup.ts). Needs Docker.
// Run with `pnpm --filter @ivu/api test:integration`.
//
// Local runs set IVU_TEST_SHARED=1 (scripts/test-integration-local.sh;
// owner decision 2026-12-24): the global setup then uses the shared local
// services of docker/test-shared instead of starting containers, and the
// setup file below sends each connection to the run's own databases. CI
// never sets it and keeps fresh containers.
const shared = process.env.IVU_TEST_SHARED === '1';

// Ryuk (Testcontainers' clean-up container) is off: it is pulled by a
// movable tag and mounts the Docker socket (review S5). The global teardown
// stops our containers; after a crash, remove them with `docker ps`. In
// shared mode the next run removes what a crashed one left (labelled).
process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.int.spec.ts'],
    globalSetup: ['src/platform/db/testing/global-setup.ts'],
    ...(shared ? { setupFiles: ['src/platform/db/testing/shared-worker-setup.ts'] } : {}),
    // Roles are cluster-wide: some tests change a role's memberships for a
    // moment, so test files run one after another, not in parallel.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
  plugins: [swc.vite({ module: { type: 'es6' } })],
});
