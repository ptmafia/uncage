import { grantText, listSites, siteIdentity, type AuditEntry, type SandboxKind, type SiteEntry, type SiteStatus } from '@uncage/agent';
import type { CliContext } from '../context.js';
import { CliError, errorMessage } from '../output.js';
import { probeRuntimes, whyText } from '../runtime-status.js';
import { auditEntries, siteKeys } from '../commands/activity.js';
import { daemonStatus, SANDBOX_LABEL } from '../commands/doctor.js';
import { knownDomains, sandboxOf, type CommandDeps } from '../commands/shared.js';
import { applyAccept, pendingGrantText, revokeEntry, siteRowsFrom, type SiteRow } from '../commands/sites.js';

/** How many audit entries the page shows (newest first), as `uncage activity`'s default. */
export const ACTIVITY_LIMIT = 50;

export type AgentView = {
  /** An agent answers on the control socket. */
  running: boolean;
  /** The process holding the agent lock (running, or holding it without answering). */
  pid: number | null;
  /** An agent holds the lock and does not answer. */
  silent: boolean;
  version?: string;
  minimalEnv?: boolean;
};

export type SiteView = SiteRow & {
  /** The site's host: what the person types to accept or disconnect. */
  domain: string;
  /** The running agent's link (absent when no agent answers). */
  link?: { state: SiteStatus['state']; transport?: string; lastError?: string; activeRuns: number };
  /** The accepted permissions, as the confirmation words them. */
  grant: { manifestHash: string; acceptedAt: string; lines: string[] } | null;
  /** New permissions waiting for "Accept" (their text: `GET /api/sites/<site>/pending`). */
  pending: { manifestHash: string } | null;
};

export type DashboardState = {
  agent: AgentView;
  sandbox: { kind: SandboxKind; label: string };
  sites: SiteView[];
  /** The newest audit entries of every site, newest first. */
  activity: AuditEntry[];
};

export type RuntimeView = { id: string; name: string; available: boolean; version?: string; login?: string; why?: string };

export type PendingView = { site: string; origin: string; manifestHash: string; title: string; warnings: string[]; lines: string[]; domain: string; refused?: string };

/** An action the page asked for that was refused: answered with this HTTP status and `{error: {code, message}}`. */
export class ActionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The site whose key is exactly `key` (the page only sends keys it was given). */
async function entryOf(home: string, key: string): Promise<SiteEntry> {
  const entry = (await listSites(home)).find((s) => s.siteKey === key);
  if (!entry) throw new ActionError(404, 'not_connected', `This computer is not connected to ${key} (any more).`);
  return entry;
}

const hostOf = (origin: string): string => new URL(origin).hostname;

/** `GET /api/state`: the agent, the sandbox, every site with its permissions, and recent activity. Detects nothing slow. */
export async function dashboardState(ctx: CliContext, d: CommandDeps): Promise<DashboardState> {
  const [daemon, sandbox, entries] = await Promise.all([daemonStatus(ctx.home, d.control), sandboxOf(d), listSites(ctx.home)]);
  const st = daemon.status;
  const states = st ? new Map(st.sites.map((s) => [s.site, s.state] as const)) : null;
  const rows = await siteRowsFrom(ctx, states);
  const known = await knownDomains(ctx.home);
  const sites = await Promise.all(
    rows.map(async (row): Promise<SiteView> => {
      const entry = entries.find((e) => e.siteKey === row.site)!;
      const [grant, pending] = await Promise.all([ctx.grants.get(row.site), ctx.grants.getPending(row.site)]);
      const link = st?.sites.find((s) => s.site === row.site);
      const lines = grant
        ? grantText(
            { identity: siteIdentity(entry.origin, known, new URL(entry.hubUrl).pathname), manifest: grant.manifest, manifestHash: grant.manifestHash, runtimes: [], sandbox },
            'en',
          ).lines
        : [];
      return {
        ...row,
        domain: hostOf(row.origin),
        ...(link && {
          link: {
            state: link.state,
            ...(link.transport !== undefined && { transport: link.transport }),
            ...(link.lastError !== undefined && { lastError: link.lastError }),
            activeRuns: link.activeRuns,
          },
        }),
        grant: grant ? { manifestHash: grant.manifestHash, acceptedAt: grant.acceptedAt, lines } : null,
        pending: pending && pending.manifestHash !== grant?.manifestHash ? { manifestHash: pending.manifestHash } : null,
      };
    }),
  );
  const activity = (await auditEntries(ctx.home, await siteKeys(ctx.home))).slice(-ACTIVITY_LIMIT).reverse();
  return {
    agent: {
      running: st !== null,
      pid: st?.pid ?? daemon.holder,
      silent: daemon.silent,
      ...(st && { version: st.version, minimalEnv: st.minimalEnv }),
    },
    sandbox: { kind: sandbox, label: SANDBOX_LABEL[sandbox] },
    sites,
    activity,
  };
}

/** `GET /api/runtimes`: each configured runtime, detected as `uncage doctor` does (ACP agents are never started). */
export async function dashboardRuntimes(ctx: CliContext, d: CommandDeps): Promise<RuntimeView[]> {
  const { rows } = await probeRuntimes({ config: ctx.config, home: ctx.home, ...(d.env && { env: d.env }), ...(d.platform && { platform: d.platform }) });
  return rows.map((r) => ({
    id: r.id,
    name: r.displayName ?? r.id,
    available: r.available,
    ...(r.version !== undefined && { version: r.version }),
    ...(r.login !== undefined && { login: r.login }),
    ...(!r.available && { why: whyText(r) }),
  }));
}

/** The site's waiting permissions (null: nothing waits), with their confirmation text. */
async function waiting(ctx: CliContext, entry: SiteEntry, d: CommandDeps): Promise<PendingView | null> {
  const [current, pending] = await Promise.all([ctx.grants.get(entry.siteKey), ctx.grants.getPending(entry.siteKey)]);
  if (!pending || pending.manifestHash === current?.manifestHash) return null;
  let text;
  try {
    text = await pendingGrantText(ctx, entry, d, { current, pending });
  } catch (e) {
    if (e instanceof CliError) throw new ActionError(409, e.code, e.message);
    throw e;
  }
  return {
    site: entry.siteKey,
    origin: entry.origin,
    manifestHash: pending.manifestHash,
    title: text.title,
    warnings: text.warnings,
    lines: text.lines,
    domain: text.domain,
    ...(text.refused !== undefined && { refused: text.refused }),
  };
}

/** `GET /api/sites/<site>/pending`: what the site's new permissions ask for, as the terminal shows them. */
export async function pendingView(ctx: CliContext, d: CommandDeps, key: string): Promise<PendingView> {
  const view = await waiting(ctx, await entryOf(ctx.home, key), d);
  if (!view) throw new ActionError(409, 'nothing_pending', `No new permissions of ${key} wait for you.`);
  return view;
}

const typed = (body: Record<string, unknown>, field: string): string => (typeof body[field] === 'string' ? body[field] : '').trim().toLowerCase();

/** The control-socket and lock failures as page errors (503: try again once the agent answers). */
function agentFailure(e: unknown, what: string): never {
  if (e instanceof ActionError) throw e;
  const code = (e as { code?: unknown }).code;
  if (code === 'agent_not_answering' || code === 'agent_lock_busy') throw new ActionError(503, code, errorMessage(e));
  throw new ActionError(502, `${what}_failed`, errorMessage(e));
}

/**
 * `POST /api/sites/<site>/accept` `{manifestHash, domain}`: the terminal's rule (spec §6.5): the
 * person typed the site's domain after reading exactly this manifest. Accepted exactly by hash,
 * through the running agent or here under the agent lock (`uncage sites accept`).
 */
export async function acceptPending(ctx: CliContext, d: CommandDeps, key: string, body: Record<string, unknown>): Promise<{ outcome: 'accepted'; origin: string }> {
  const entry = await entryOf(ctx.home, key);
  const view = await waiting(ctx, entry, d);
  if (!view) throw new ActionError(409, 'nothing_pending', `No new permissions of ${entry.origin} wait for you.`);
  if (typeof body.manifestHash !== 'string' || body.manifestHash !== view.manifestHash) {
    throw new ActionError(409, 'changed', `${entry.origin} changed its permissions while you were reading them; review them again.`);
  }
  if (view.refused !== undefined) throw new ActionError(409, 'refused', view.refused);
  if (typed(body, 'domain') !== view.domain.toLowerCase()) {
    throw new ActionError(400, 'domain_mismatch', `Type ${view.domain} to accept; nothing was accepted.`);
  }
  let outcome;
  try {
    outcome = await applyAccept(ctx, entry, view.manifestHash, d);
  } catch (e) {
    agentFailure(e, 'accept');
  }
  if (outcome !== 'accepted') throw new ActionError(409, 'changed', `${entry.origin} changed its permissions again while you were deciding; review them again.`);
  return { outcome: 'accepted', origin: entry.origin };
}

/**
 * `POST /api/sites/<site>/revoke` `{domain}`: `uncage sites revoke` (type the site's domain): tells
 * the site, deletes the permissions and the machine token, stops its runs; through the running
 * agent, or here under the agent lock.
 */
export async function revokeFromPage(ctx: CliContext, d: CommandDeps, key: string, body: Record<string, unknown>): Promise<{ revoked: string; origin: string }> {
  const entry = await entryOf(ctx.home, key);
  const host = hostOf(entry.origin);
  if (typed(body, 'domain') !== host.toLowerCase()) throw new ActionError(400, 'domain_mismatch', `Type ${host} to disconnect; nothing was changed.`);
  try {
    await revokeEntry(ctx, entry, d);
  } catch (e) {
    agentFailure(e, 'revoke');
  }
  return { revoked: entry.siteKey, origin: entry.origin };
}
