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

/** A site's workspace (the cwd of its runs): `<home>/Uncage/<key>`. */
export function workspaceDir(home: string, key: string): string {
  return join(home, 'Uncage', key);
}

/** A runtime's per-site native state (isolated runs): `<home>/.uncage/runtime-state/<key>/<runtimeId>`. */
export function runtimeStateDir(home: string, key: string, runtimeId: string): string {
  return join(agentDir(home), 'runtime-state', key, runtimeId);
}

/** The file fallback of the secret store (no OS keychain): `<home>/.uncage/secrets`. */
export function secretsDir(home: string): string {
  return join(agentDir(home), 'secrets');
}

/** Signed grants and pending manifests: `<home>/.uncage/grants` (dir 0700, files 0600). */
export function grantsDir(home: string): string {
  return join(agentDir(home), 'grants');
}

/** A site's signed grant: `<home>/.uncage/grants/<key>.json`. */
export function grantFile(home: string, key: string): string {
  return join(grantsDir(home), `${key}.json`);
}
