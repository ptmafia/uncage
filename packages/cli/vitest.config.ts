import { defineConfig } from 'vitest/config';

/**
 * Cold PGlite (WASM) starts and spawned daemons can take several seconds on a loaded machine:
 * generous timeouts so they do not flake. The global setup builds `dist/bin.js` (the spawned
 * daemon tests run it) and the workspace packages it needs when stale.
 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    globalSetup: ['./vitest.global-setup.ts'],
  },
});
