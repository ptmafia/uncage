import { defineConfig } from 'vitest/config';

// Live tests against the real backend (UNCAGE_LIVE=1, never in CI): one file at a time, long turns.
export default defineConfig({
  test: { include: ['src/**/*.live.test.ts'], testTimeout: 180_000, hookTimeout: 120_000, fileParallelism: false },
});
