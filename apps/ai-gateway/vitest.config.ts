import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.spec.ts'],
    exclude: ['node_modules/**'],
  },
  plugins: [
    // SWC emits decorator metadata, which NestJS dependency injection needs.
    swc.vite({ module: { type: 'es6' } }),
  ],
});
