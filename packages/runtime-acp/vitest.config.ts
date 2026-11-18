import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/*.live.test.ts'],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    globalSetup: ['./vitest.global-setup.ts'],
  },
});
