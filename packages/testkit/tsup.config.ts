import { defineConfig } from 'tsup';

export default defineConfig({
  // The scripted Codex app-server and ACP agent are standalone executables (`dist/fake-codex/server.js`,
  // `dist/fake-acp/server.js`); esbuild keeps their `#!/usr/bin/env node` line.
  entry: {
    index: 'src/index.ts',
    'fake-runtime-module': 'src/fake-runtime-module.ts',
    'fake-codex/server': 'src/fake-codex/server.ts',
    'fake-acp/server': 'src/fake-acp/server.ts',
    'skew/run-skew': 'src/skew/run-skew.ts',
  },
  format: ['esm'],
  dts: { entry: { index: 'src/index.ts', 'fake-runtime-module': 'src/fake-runtime-module.ts' } },
  clean: true,
  target: 'node22',
});
