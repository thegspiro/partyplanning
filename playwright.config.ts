import { defineConfig, devices } from '@playwright/test';

const PORT = 3100;

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '*.spec.ts',
  // Many accessibility checks in each test add up on a slow machine.
  timeout: 60_000,
  // The tests share one server and one database.
  workers: 1,
  forbidOnly: Boolean(process.env['CI']),
  reporter: 'list',
  use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${PORT}` },
  webServer: {
    command: `node tests/e2e/server.ts ${PORT}`,
    url: `http://localhost:${PORT}/healthz`,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
  },
});
