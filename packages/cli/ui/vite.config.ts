import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// The built-in page of `uncage serve`, built into dist/ui at CLI build time (react, react-dom and
// @uncage/react-ui are bundled here: they are devDependencies of the CLI, not runtime ones).
// No inline script or style in the output: the page is served with a strict CSP ('self' only).
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: '/',
  build: {
    outDir: fileURLToPath(new URL('../dist/ui', import.meta.url)),
    emptyOutDir: true,
    target: 'es2022',
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 1500,
    rollupOptions: { onwarn: (w, next) => (w.code === 'MODULE_LEVEL_DIRECTIVE' ? undefined : next(w)) },
  },
});
