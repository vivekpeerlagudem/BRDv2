import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

// Secrets (the seeded demo password) come from .env.local, never from source.
if (existsSync('.env.local')) process.loadEnvFile('.env.local');

/**
 * End-to-end tests drive the real web app, API, PostgreSQL and the Edge PDF renderer.
 * They use the system Microsoft Edge (no browser download) and run against the DEVELOPMENT database:
 * every record they create has a unique "E2E <timestamp>" name and nothing existing is changed or deleted.
 */
// E2E_API_PORT / E2E_WEB_PORT run the flows against servers on other ports (defaults: 3000 and 5273).
const apiPort = process.env.E2E_API_PORT ?? '3000';
const webPort = process.env.E2E_WEB_PORT ?? '5273';

export default defineConfig({
  testDir: 'e2e',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: `http://localhost:${webPort}`, channel: 'msedge', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: [
    { command: 'pnpm dev:server', url: `http://localhost:${apiPort}/readyz`, reuseExistingServer: true, timeout: 60_000 },
    { command: 'pnpm dev:web', url: `http://localhost:${webPort}`, reuseExistingServer: true, timeout: 60_000 },
  ],
});
