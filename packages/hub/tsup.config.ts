import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/s3.ts', 'src/push-expo.ts', 'src/app-tokens.ts', 'src/node/index.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  target: 'node22',
});
