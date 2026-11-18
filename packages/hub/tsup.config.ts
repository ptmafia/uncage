import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/s3.ts', 'src/node/index.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  target: 'node22',
});
