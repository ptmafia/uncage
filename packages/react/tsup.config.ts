import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/index.ts', 'web/index': 'src/web/index.ts', 'native/index': 'src/native/index.ts' },
  format: ['esm'],
  dts: true,
  clean: true,
  target: 'es2022',
  external: ['react', '@uncage/client', '@uncage/protocol'],
});
