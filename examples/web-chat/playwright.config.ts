import { defineConfig } from '@playwright/test';
import type { RuntimeKind } from './e2e/stack.ts';

/**
 * The browser end-to-end suite: server.ts (test mode, in-memory PGlite) on a fixed port, a real
 * Chromium, and in each test a real `@uncage/agent` paired through the loopback pair page.
 *
 * - `fake` (`pnpm --filter web-chat e2e`): the testkit fake runtime; runs anywhere, CI included.
 * - `live` (`UNCAGE_LIVE=1 pnpm --filter web-chat e2e:live`): the real Claude Code under the real OS
 *   sandbox (Seatbelt on macOS). Without UNCAGE_LIVE=1 every live test is skipped with the reason.
 */
const PORT = Number(process.env.WEB_CHAT_E2E_PORT ?? 4317);
const live = process.env.UNCAGE_LIVE === '1';
if (!live && process.argv.some((a) => a === '--project=live' || a === 'live')) {
  console.info('web-chat e2e:live: every test is skipped: set UNCAGE_LIVE=1 to run against the real Claude Code (and the real OS sandbox).');
}

export default defineConfig<{ runtimeKind: RuntimeKind }>({
  testDir: './e2e',
  // One server, one user per test; agents (and live model turns) one at a time.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [['list']],
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: { baseURL: `http://127.0.0.1:${PORT}`, headless: true, trace: 'retain-on-failure' },
  projects: [
    { name: 'fake', use: { runtimeKind: 'fake' } },
    // Real model turns take tens of seconds each.
    { name: 'live', use: { runtimeKind: 'claude' }, timeout: 360_000, expect: { timeout: live ? 180_000 : 15_000 } },
  ],
  webServer: {
    command: 'node server.ts',
    url: `http://127.0.0.1:${PORT}/login`,
    env: { PORT: String(PORT), DATA_DIR: 'memory', WEB_CHAT_TEST_MODE: '1' },
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'ignore',
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
  },
});
