import { defineConfig } from 'vite';

// The UI is built once (`vite build` → dist/) and served by server.ts on the hub's origin: the hub
// refuses browser POSTs from any other origin, so there is no separate dev server to proxy.
export default defineConfig({
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
    rollupOptions: { onwarn: (w, next) => (w.code === 'MODULE_LEVEL_DIRECTIVE' ? undefined : next(w)) },
  },
});
