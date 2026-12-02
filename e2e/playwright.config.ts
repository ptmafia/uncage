import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './v1',
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: 'list',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  use: { headless: true, trace: 'off' },
  projects: [
    { name: 'mock' },
    { name: 'live', timeout: 360_000, testIgnore: process.env.UNCAGE_LIVE === '1' ? [] : '**' },
  ],
});
