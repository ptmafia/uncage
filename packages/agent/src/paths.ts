import { join } from 'node:path';

/**
 * Stable directory name for a hub: the URL host (with port), lowercased, every character outside
 * `[a-z0-9.-]` replaced by `_` (`http://localhost:3000` becomes `localhost_3000`).
 */
export function siteKey(hubUrl: string): string {
  return new URL(hubUrl).host.toLowerCase().replace(/[^a-z0-9.-]/g, '_');
}

/** The agent's state root: `<home>/.uncage`. */
export function agentDir(home: string): string {
  return join(home, '.uncage');
}

/** Per-site state directory: `<home>/.uncage/sites/<key>`. */
export function siteDir(home: string, key: string): string {
  return join(agentDir(home), 'sites', key);
}
