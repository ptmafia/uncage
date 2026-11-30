import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/.turbo/**', '**/.next/**', '**/.wrangler/**', '**/next-env.d.ts', '**/test-results/**', '**/playwright-report/**', 'e2e/live/results/**', 'e2e/connected/results/**', 'apps/docs/.astro/**', 'apps/docs/.snippets/**', 'apps/site/.astro/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { files: ['scripts/**/*.mjs', 'packages/*/scripts/**/*.mjs'], languageOptions: { globals: { process: 'readonly', console: 'readonly', URL: 'readonly', fetch: 'readonly', AbortSignal: 'readonly' } } },
  // The sandbox attack probe runs as plain Node inside the sandbox under test.
  { files: ['packages/agent/src/sandbox/probe.mjs'], languageOptions: { globals: { process: 'readonly', console: 'readonly', URL: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly' } } },
  // Astro configs and the docs' nav run in Node at build time (they read SITE_URL from process.env).
  { files: ['apps/*/*.mjs', 'apps/*/src/**/*.mjs'], languageOptions: { globals: { process: 'readonly' } } },
);
