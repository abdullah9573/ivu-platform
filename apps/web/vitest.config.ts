import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  test: {
    globals: true,
    environment: 'jsdom',
    // jsdom needs a real origin for localStorage and sessionStorage.
    environmentOptions: { jsdom: { url: 'http://localhost:3100/' } },
    setupFiles: ['./src/test-setup.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'scripts/**/*.test.mjs'],
    // CI runs the web tests beside the API suite on a loaded container, where a screen test with
    // several clicks and mock-server delays can pass 5 s. A slow run should not fail the gate.
    testTimeout: 20_000,
  },
});
