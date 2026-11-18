import { permissionWithin, type CapabilityManifest, type GrantStatus } from '@uncage/protocol';
import type { GrantAction, GrantDecision, GrantGuard, RuntimeActionRequest } from '../grants.js';
import { fileStamp, type Grant, type GrantStore, type PendingManifest } from './grant-store.js';
import { DEFAULT_PORT, effectiveAllow, hostAllowed, splitAuthority } from './hosts.js';
import { pathInWorkspace } from './paths-check.js';

/** The grant-backed guard: `GrantGuard` plus re-reading and reporting a site's grant state. */
export type SiteGrantGuard = GrantGuard & {
  refresh(site: string): Promise<void>;
  /** What `hello.grant` reports: the pending manifest when one awaits confirmation, else the accepted one. */
  status(site: string): Promise<GrantStatus>;
};

export type GrantGuardOptions = {
  store: GrantStore;
  /** The grant store key of a guard `site` (the host's site name). */
  siteKeyOf: (site: string) => string;
  /** The site's workspace directory (`~/Uncage/<key>`). */
  workspaceOf: (site: string) => string;
  /** The model API hosts of a runtime (`RuntimeMeta.modelHosts`), allowed besides the manifest's hosts. */
  runtimeHostsOf?: (runtime: string) => string[];
};

type Loaded = { stamp: string; grant: Grant | null; pending: PendingManifest | null };

/** Commands that never need a grant: they only take access away or bring a new manifest. */
const UNGATED_COMMANDS: ReadonlySet<string> = new Set(['revoke', 'grantUpdate']);
/** Commands an accepted grant always allows (they start nothing the grant does not cover). */
const GRANTED_COMMANDS: ReadonlySet<string> = new Set(['createSession', 'cancelRun', 'toolResult', 'updateSettings']);

/**
 * The real guard (I4): checks every command, site tool call, approval decision and runtime action
 * against the site's locally stored, signature-verified grant.
 *
 * - No accepted grant: every action is `grant_pending`, except the `revoke` and `grantUpdate`
 *   commands; a `deny` approval decision is always allowed (denying never widens anything).
 * - With a grant: `startRun` needs the runtime in `manifest.runtimes` (when set), a permission
 *   within `maxPermission` and every skill in `manifest.skills`; site tools must be in
 *   `manifest.tools`; runtime actions follow the shell, file (real paths inside the workspace),
 *   network (site origin, `network.allow`, runtime model hosts) and permission rules; an `allow`
 *   approval decision is re-checked as the runtime action it answers.
 * - Refused by the accepted grant but allowed by a pending manifest: `grant_pending`, naming the
 *   accept command; refused by both: `grant_denied`. `grantRef` is the accepted manifest hash.
 *
 * The guard sees only actions a runtime asks about; the OS sandbox and the egress proxy are the file
 * and network boundary for everything else (ledger C5).
 *
 * Grant files are re-read whenever they change on disk (and on `refresh`).
 */
export function createGrantGuard(o: GrantGuardOptions): SiteGrantGuard {
  const cache = new Map<string, Loaded>();

  const load = async (site: string, force = false): Promise<Loaded> => {
    const key = o.siteKeyOf(site);
    const stamp = `${await fileStamp(o.store.grantPath(key))}|${await fileStamp(o.store.pendingPath(key))}`;
    const hit = cache.get(key);
    if (!force && hit && hit.stamp === stamp) return hit;
    const [grant, pending] = await Promise.all([o.store.get(key), o.store.getPending(key)]);
    const loaded = { stamp, grant, pending };
    cache.set(key, loaded);
    return loaded;
  };

  /** Why `manifest` refuses `action`, or null when it allows it. */
  const refusal = async (site: string, origin: string, m: CapabilityManifest, a: GrantAction): Promise<string | null> => {
    switch (a.kind) {
      case 'command':
        if (a.op === 'startRun') {
          if (m.runtimes !== undefined && (a.runtime === undefined || !m.runtimes.includes(a.runtime))) {
            return a.runtime === undefined ? "the run names no runtime, and this site's grant lists them" : `runtime "${a.runtime}" is not in this site's grant`;
          }
          if (a.permission === undefined || !permissionWithin(a.permission, m.maxPermission)) {
            return `permission "${a.permission ?? '(none)'}" is above this site's maximum "${m.maxPermission}"`;
          }
          const skill = (a.skills ?? []).find((s) => !m.skills.includes(s));
          return skill === undefined ? null : `skill "${skill}" is not in this site's grant`;
        }
        return GRANTED_COMMANDS.has(a.op) ? null : `command "${a.op}" is not allowed`;
      case 'siteTool':
        return m.tools.includes(a.name) ? null : `site tool "${a.name}" is not in this site's grant`;
      case 'approval':
        if (a.decision === 'deny') return null;
        if (!a.request) return 'the approval names no request to check';
        return actionRefusal(site, origin, m, a.request);
      case 'runtimeAction':
        return actionRefusal(site, origin, m, a);
    }
  };

  const actionRefusal = async (site: string, origin: string, m: CapabilityManifest, r: RuntimeActionRequest): Promise<string | null> => {
    const t = r.target ?? {};
    const readOnly = m.maxPermission === 'read';
    switch (r.category) {
      case 'read':
        return t.path === undefined || (await pathInWorkspace(o.workspaceOf(site), t.path)) ? null : 'path is outside the site workspace';
      case 'edit':
        if (readOnly) return 'this site may only read';
        return t.path === undefined || (await pathInWorkspace(o.workspaceOf(site), t.path)) ? null : 'path is outside the site workspace';
      case 'shell':
        if (m.shell !== 'workspace') return 'this site may not run commands';
        return readOnly ? 'this site may only read' : null;
      case 'network':
        return networkRefusal(origin, m, r.runtime, t);
      case 'site':
        return t.tool !== undefined && m.tools.includes(t.tool) ? null : 'site tool is not in this site\'s grant';
      case 'mcp':
      case 'other':
        return readOnly ? 'this site may only read' : null;
      default:
        return `unknown action kind "${String(r.category).slice(0, 64)}"`;
    }
  };

  const networkRefusal = (origin: string, m: CapabilityManifest, runtime: string, t: { host?: string; url?: string }): string | null => {
    if (t.host === undefined && t.url === undefined) {
      return m.maxPermission === 'grant' ? null : 'network request names no host';
    }
    const rules = effectiveAllow({ origin, manifest: m, meta: { modelHosts: o.runtimeHostsOf?.(runtime) ?? [] } });
    if (t.host !== undefined) {
      const a = splitAuthority(t.host);
      if (!a || !hostAllowed(a.host, rules, a.port)) return 'host is not in this site\'s grant';
    }
    if (t.url !== undefined) {
      let u: URL;
      try {
        u = new URL(t.url);
      } catch {
        return 'url is not valid';
      }
      // Only the schemes the network rules speak about, even with an explicit port (review A8).
      const scheme = DEFAULT_PORT[u.protocol];
      if (scheme === undefined) return 'url is not in this site\'s grant';
      const port = u.port ? Number(u.port) : scheme;
      if (!hostAllowed(u.hostname, rules, port)) return 'url is not in this site\'s grant';
    }
    return null;
  };

  const nameOf = (site: string, origin: string | undefined): string => {
    if (origin === undefined) return site;
    try {
      return new URL(origin).host;
    } catch {
      return site;
    }
  };

  const check = async (site: string, action: GrantAction, ctx?: { origin?: string }): Promise<GrantDecision> => {
    if (action.kind === 'command' && UNGATED_COMMANDS.has(action.op)) {
      // Never blocked, not even by an unreadable grant directory: they only take access away or bring news.
      const grant = await load(site).then((l) => l.grant, () => null);
      return { allow: true, grantRef: grant?.manifestHash ?? null };
    }
    const { grant, pending } = await load(site);
    const name = nameOf(site, grant?.siteOrigin ?? ctx?.origin);
    const accept = `run \`uncage sites accept ${name}\` on this computer`;
    if (action.kind === 'approval' && action.decision === 'deny') return { allow: true, grantRef: grant?.manifestHash ?? null };
    if (!grant) {
      return {
        allow: false,
        grantRef: null,
        code: 'grant_pending',
        message: pending
          ? `this site's capabilities await local confirmation: ${accept}`
          : 'this site has no accepted grant on this computer',
      };
    }
    const why = await refusal(site, grant.siteOrigin, grant.manifest, action);
    if (why === null) return { allow: true, grantRef: grant.manifestHash };
    if (pending && pending.manifestHash !== grant.manifestHash && (await refusal(site, grant.siteOrigin, pending.manifest, action)) === null) {
      return { allow: false, grantRef: grant.manifestHash, code: 'grant_pending', message: `${why}; the site's new capabilities await local confirmation: ${accept}` };
    }
    return { allow: false, grantRef: grant.manifestHash, code: 'grant_denied', message: why };
  };

  return {
    check,
    async refresh(site) {
      await load(site, true);
    },
    async status(site) {
      const { grant, pending } = await load(site);
      if (pending && pending.manifestHash !== grant?.manifestHash) {
        return { state: 'pending', version: pending.manifest.version, hash: pending.manifestHash };
      }
      if (grant) return { state: 'accepted', version: grant.manifest.version, hash: grant.manifestHash };
      return { state: 'none', version: null, hash: null };
    },
  };
}
