import { defineConfig } from 'vitest/config';

// The end-to-end suites start PGlite-backed multi-node hubs; under `turbo --concurrency=4` that
// setup alone can take several seconds, so the 5 s default is too tight.
export default defineConfig({
  test: { include: ['src/**/*.test.ts'], testTimeout: 20_000, hookTimeout: 20_000, globalSetup: ['./vitest.global-setup.ts'] },
});
