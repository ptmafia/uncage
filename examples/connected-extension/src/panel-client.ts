/**
 * The side panel's link to the site's hub. The panel is an extension page
 * (`chrome-extension://<id>/panel.html`): a real page with a streaming `fetch`, so events arrive
 * over SSE like on the site (the client still falls back to long-poll by itself if a proxy buffers).
 *
 * It signs in with the site's own cookie: the manifest's host permission for the site's origin lets
 * the page send that cookie with `credentials: 'include'`, so the hub's `getUser` sees the user who
 * is signed in on the site. The panel's `Origin` is the extension's, which the hub refuses unless
 * the site lists it: `createHub({ trustedOrigins: ['chrome-extension://<id>'] })`.
 */
import { createUncageClient, type UncageClient } from '@uncage/client';

export interface HubConfig {
  /** The site's origin, e.g. `https://app.example.com`. */
  origin: string;
  /** Where the site mounts the hub (`createHub({ basePath })`), default `/uncage`. */
  basePath: string;
}

export function createPanelClient(hub: HubConfig, fetchImpl?: typeof fetch): UncageClient {
  return createUncageClient({
    baseUrl: `${hub.origin}${hub.basePath}`,
    credentials: 'include',
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

/** `HUB_ORIGIN` (a bare origin; default the local demo) and `HUB_BASE_PATH` (default `/uncage`) from the build env. */
export function hubConfig(env: Record<string, string | undefined>): HubConfig {
  const raw = env.HUB_ORIGIN?.trim() || 'http://localhost:3200';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`HUB_ORIGIN must be an origin like https://example.com, got ${raw}`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error(`HUB_ORIGIN must be an origin like https://example.com, got ${raw}`);
  }
  const base = (env.HUB_BASE_PATH?.trim() || '/uncage').replace(/\/+$/, '');
  if (!/^\/[A-Za-z0-9._~\-/]*$/.test(base)) throw new Error(`HUB_BASE_PATH must be a path like /uncage, got ${env.HUB_BASE_PATH}`);
  return { origin: url.origin, basePath: base };
}

/** manifest.json with the hub's origin as the one host permission. */
export const manifestFor = (template: string, origin: string): string => template.replaceAll('__HUB_ORIGIN__', origin);
