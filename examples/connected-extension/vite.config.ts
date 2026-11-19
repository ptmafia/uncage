import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import { hubConfig, manifestFor } from './src/panel-client.ts';

/** `HUB_ORIGIN` / `HUB_BASE_PATH` (build env): the site's origin and hub mount. Default: the local demo. */
const hub = hubConfig(process.env);

/** Emits manifest.json with the hub's origin as the one host permission. */
function manifest(): Plugin {
  return {
    name: 'uncage-extension-manifest',
    generateBundle() {
      const source = manifestFor(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'), hub.origin);
      this.emitFile({ type: 'asset', fileName: 'manifest.json', source });
    },
  };
}

export default defineConfig({
  base: './',
  define: { __HUB__: JSON.stringify(hub) },
  plugins: [manifest()],
  build: {
    target: 'chrome116',
    chunkSizeWarningLimit: 1500,
    rollupOptions: { input: 'panel.html', onwarn: (w, next) => (w.code === 'MODULE_LEVEL_DIRECTIVE' ? undefined : next(w)) },
  },
});
