import { defineConfig } from 'vitest/config';

/**
 * `unit` always runs in-process. `docker` runs only with UNCAGE_DOCKER_TESTS=1 (real Postgres
 * started with `docker run`; its global setup returns with the store contract in a later task).
 */
const docker = process.env.UNCAGE_DOCKER_TESTS === '1';

export default defineConfig({
  test: {
    maxWorkers: 3,
    passWithNoTests: true,
    projects: [
      {
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts'],
          exclude: ['src/**/*.docker.test.ts'],
          testTimeout: 20_000,
          hookTimeout: 20_000,
        },
      },
      ...(docker
        ? [{ test: { name: 'docker', include: ['src/**/*.docker.test.ts'], testTimeout: 60_000, hookTimeout: 240_000 } }]
        : []),
    ],
  },
});
