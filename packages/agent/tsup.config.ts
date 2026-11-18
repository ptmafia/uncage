import { defineConfig } from 'tsup';

export default defineConfig({
  // `sandbox/bridge-main` runs inside the bubblewrap sandbox, which binds only that one file: it
  // must be self-contained, so no chunks are shared between entries.
  entry: { index: 'src/index.ts', 'sandbox/bridge-main': 'src/sandbox/bridge-main.ts' },
  format: ['esm'],
  dts: { entry: { index: 'src/index.ts' } },
  splitting: false,
  clean: true,
  target: 'node22',
});
