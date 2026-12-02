/// <reference types="vite/client" />

/** The site's hub (origin and base path), injected by vite.config.ts from HUB_ORIGIN / HUB_BASE_PATH. */
declare const __HUB__: { origin: string; basePath: string };
