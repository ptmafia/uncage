import { defineConfig } from 'vitest/config';

// Live tests against real runtimes (UNCAGE_LIVE=1, never in CI): one file at a time, long turns.
// The adversarial suite also needs UNCAGE_SANDBOX_TESTS=1 (the real OS sandbox).
export default defineConfig({
  test: { include: ['src/**/*.live.test.ts'], testTimeout: 240_000, hookTimeout: 120_000, fileParallelism: false },
});
