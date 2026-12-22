import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end accessibility checks (milestone 1 task 38): Playwright drives the key journeys in a
 * real browser and axe checks each screen against WCAG 2.2 AA (architecture 01 section 2.2).
 *
 * The app runs as the development server with mock data: a production build never has mocks
 * (next.config.ts), and these checks need no backend. The server gets its own port and is never
 * reused, so a run never tests another branch's server that happens to be running.
 */
const PORT = Number(process.env.E2E_PORT ?? 3199);
const BASE_URL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  // One browser at a time: the machine and the CI runner are shared, and the development server
  // compiles each route on its first visit.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  // No retries: a flaky accessibility check is a bug to fix, not to hide.
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  // The first visit to a route compiles it, which can take many seconds on a loaded machine.
  timeout: 120_000,
  expect: { timeout: 30_000 },
  use: {
    baseURL: BASE_URL,
    navigationTimeout: 90_000,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    // A phone-sized screen (WCAG 1.4.10 reflow, 2.5.8 target size) in the same browser engine.
    { name: 'phone', use: { ...devices['Pixel 7'] } },
    // People who ask for less motion get a still page that must pass the same checks (WCAG 2.3.3).
    {
      name: 'reduced-motion',
      use: { ...devices['Desktop Chrome'], contextOptions: { reducedMotion: 'reduce' } },
    },
  ],
  webServer: {
    command: `pnpm exec next dev --port ${PORT}`,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 180_000,
    env: { NEXT_PUBLIC_USE_MOCKS: 'true', NEXT_TELEMETRY_DISABLED: '1' },
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
