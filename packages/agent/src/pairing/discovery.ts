import { SiteDiscoverySchema } from '@uncage/protocol';
import { DEFAULT_HUB_PATH } from '../trust/identity.js';
import { PairError } from './errors.js';

/** Where a site's hub and pair page are. `hubUrl` has no trailing slash. */
export type DiscoveredSite = { origin: string; hubUrl: string; pairPage: string };

const LOOPBACK_HOST = /^(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;

/**
 * `url` parsed as a web address Uncage may pair with: `https:`, or `http:` only on this computer
 * (`localhost`, `127.x.x.x`, `[::1]`: local mode). A machine token must never travel in clear text
 * over a network. Else `pair_rejected`.
 */
export function webUrl(url: string, what: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new PairError('pair_rejected', `${what} is not a valid URL: ${JSON.stringify(url.slice(0, 200))}`);
  }
  if (u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOST.test(u.hostname))) return u;
  throw new PairError('pair_rejected', `${what} must be an https:// address (http:// only on this computer): ${u.origin}`);
}

/**
 * Finds the hub of the site at `url` (any page of it): `GET <origin>/.well-known/uncage`; a 404 means
 * the default mount (`<origin>/uncage`, pair page `<origin>/uncage/pair`). A hub on another origin
 * is refused with `pair_rejected` (ledger X9: the grant, token and workspace are keyed by the site
 * origin), as is a pair page that is not a web address.
 */
export async function discoverSite(url: string, fetchFn: typeof fetch = fetch): Promise<DiscoveredSite> {
  const origin = webUrl(url, 'The site address').origin;
  const res = await fetchFn(`${origin}/.well-known/uncage`, { headers: { accept: 'application/json' }, redirect: 'error' });
  if (res.status === 404) {
    await res.body?.cancel();
    return { origin, hubUrl: `${origin}${DEFAULT_HUB_PATH}`, pairPage: `${origin}${DEFAULT_HUB_PATH}/pair` };
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Could not read ${origin}/.well-known/uncage: HTTP ${res.status}`);
  }
  const parsed = SiteDiscoverySchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new PairError('pair_rejected', `${origin}/.well-known/uncage is not an Uncage site description`);
  const hub = webUrl(parsed.data.hub, 'The hub address');
  if (hub.origin !== origin) {
    throw new PairError('pair_rejected', `The hub of ${origin} is on another origin (${hub.origin}); Uncage pairs only with a hub on the site's own origin`);
  }
  const pairPage = webUrl(parsed.data.pairPage, 'The pair page address');
  return { origin, hubUrl: `${hub.origin}${hub.pathname.replace(/\/+$/, '')}`, pairPage: pairPage.href };
}
