import { defineConfig } from '@playwright/test';

const PORT = 4417;

/** Runs against the production build served by `astro preview`, in the system Chrome (no browser download). */
export default defineConfig({
  testDir: 'tests',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL: `http://127.0.0.1:${PORT}`, channel: 'chrome' },
  webServer: {
    // --ignore-lock keeps `astro preview` in the foreground (it backgrounds itself when it detects an agent).
    command: `pnpm build && pnpm preview --host 127.0.0.1 --port ${PORT} --ignore-lock`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
