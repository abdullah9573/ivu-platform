import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.spec.ts'],
    // Integration tests need Docker and run with vitest.integration.config.ts;
    // the load test runs only on purpose (vitest.load.config.ts).
    exclude: ['src/**/*.int.spec.ts', 'src/**/*.load.spec.ts', 'node_modules/**'],
  },
  plugins: [
    // SWC emits decorator metadata, which NestJS dependency injection needs.
    swc.vite({ module: { type: 'es6' } }),
  ],
});
