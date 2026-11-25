import { parseArgs } from 'node:util';
import {
  acceptSite,
  agentLockHolder,
  grantText,
  listSites,
  revokeSite,
  siteIdentity,
  type ConfirmOutcome,
  type Grant,
  type GrantText,
  type PendingManifest,
  type SiteEntry,
  type SiteStatus,
} from '@uncage/agent';
import { manifestHash } from '@uncage/protocol';
import type { CliContext } from '../context.js';
import type { DaemonStatus } from '../daemon/agent-daemon.js';
import { controlClient } from '../daemon/control.js';
import { CliError, EXIT, errorMessage, usageError, type Io } from '../output.js';
import { parseAcceptHash } from './connect.js';
import {
  confirmRuntimes,
  ctxOf,
  findSite,
  knownDomains,
  makeConfirm,
  NOT_ANSWERING,
  pendingFollowUp,
  sandboxOf,
  terminalOf,
  withAgent,
  type CommandDeps,
} from './shared.js';
import type { Command } from './types.js';

/** A14: the sentence about the site folders (the sandbox reference says the same). */
export const SITE_FOLDER_NOTE =
  "Everything in ~/Uncage/<site> was written by that site's runs: treat it like a downloads folder from that website. Do not run, open with macros, or source files from it outside a sandbox.";

export const SITES_HELP = `uncage sites - the websites this computer is connected to

Usage:
  uncage sites [list] [--json]
  uncage sites accept <site> [--accept-grant <hash>]
  uncage sites revoke <site> [--yes]

  list     Each site with its status (connected, pending, offline, revoked), when it was connected
           and this computer's id on it. "pending": new permissions wait for "uncage sites accept".
  accept   Shows what the site now asks to do on this computer and asks you to accept it (a dialog,
           or type the site's domain in the terminal). Without a terminal, --accept-grant <hash>
           accepts exactly that manifest. Until you accept, the site keeps its old permissions.
  revoke   Disconnects this computer from the site: tells the site, deletes the permissions and the
           machine token here, and stops its runs. The site's folder ~/Uncage/<site> is kept.
           Asks you to type the site's domain; --yes skips that (required without a terminal).

<site> is the site's address (https://app.example.com), its host, or its name in "uncage sites".

${SITE_FOLDER_NOTE}

Options:
  --json                 list: print JSON.
  --accept-grant <hash>  accept: accept exactly this manifest without asking.
  --yes                  revoke: do not ask.
  -h, --help             Show this help.`;

export type SiteRow = {
  site: string;
  origin: string;
  status: 'connected' | 'pending' | 'offline' | 'revoked';
  connectedAt: string;
  machineId: string;
  /** The Local Mode site of `uncage serve` (linked only while serve runs). */
  local?: true;
};

/** The running agent's link states by site key, or null when no agent answers. */
async function linkStates(home: string, control: CommandDeps['control'] = {}): Promise<Map<string, SiteStatus['state']> | null> {
  const client = await controlClient(home, control).catch(() => null);
  if (!client) return null;
  try {
    const st = (await client.call('status')) as DaemonStatus;
    return new Map(st.sites.map((s) => [s.site, s.state] as const));
  } catch {
    return null;
  } finally {
    client.close();
  }
}

/** `pending` when a manifest other than the accepted one awaits confirmation, else what the agent's link says. */
export async function siteRows(ctx: CliContext, control: CommandDeps['control'] = {}): Promise<{ rows: SiteRow[]; agentRunning: boolean }> {
  const states = await linkStates(ctx.home, control);
  return { rows: await siteRowsFrom(ctx, states), agentRunning: states !== null };
}

/** The rows of `uncage sites` given the running agent's link states (null: no agent answers). */
export async function siteRowsFrom(ctx: CliContext, states: Map<string, SiteStatus['state']> | null): Promise<SiteRow[]> {
  const rows: SiteRow[] = [];
  for (const s of await listSites(ctx.home)) {
    const [grant, pending] = await Promise.all([ctx.grants.get(s.siteKey), ctx.grants.getPending(s.siteKey)]);
    const state = states?.get(s.siteKey);
    const status: SiteRow['status'] =
      (pending && pending.manifestHash !== grant?.manifestHash) || !grant
        ? 'pending'
        : state === 'online'
          ? 'connected'
          : state === 'revoked'
            ? 'revoked'
            : 'offline';
    rows.push({ site: s.siteKey, origin: s.origin, status, connectedAt: s.connectedAt, machineId: s.machineId, ...(s.local === true && { local: true as const }) });
  }
  return rows;
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join('  ')).join('\n');
}

async function list(d: CommandDeps, io: Io, json: boolean): Promise<number> {
  const ctx = await ctxOf(d);
  const { rows, agentRunning } = await siteRows(ctx, d.control);
  if (json) {
    io.out(JSON.stringify({ agentRunning, sites: rows }, null, 2));
    return EXIT.ok;
  }
  if (rows.length === 0) {
    io.out('This computer is not connected to any site. Connect one with: uncage connect <site>');
    return EXIT.ok;
  }
  io.out(table([['ORIGIN', 'STATUS', 'CONNECTED AT', 'MACHINE'], ...rows.map((r) => [r.origin, r.local ? `${r.status === 'connected' || r.status === 'pending' ? `${r.status}, ` : ''}local (uncage serve)` : r.status, r.connectedAt, r.machineId])]));
  if (!agentRunning) {
    io.out(
      (await agentLockHolder(ctx.home)) !== null
        ? `\n${NOT_ANSWERING}`
        : '\nThe agent is not running, so no site can use this computer now. Start it with: uncage agent',
    );
  }
  if (rows.some((r) => r.status === 'pending')) io.out('\nPending sites wait for: uncage sites accept <site>');
  return EXIT.ok;
}

/** Disconnects `entry` through the running agent, or here under the agent lock (`uncage sites revoke`, the dashboard). */
export async function revokeEntry(ctx: CliContext, entry: SiteEntry, d: CommandDeps): Promise<void> {
  await withAgent(ctx.home, {
    daemon: async (c) => void (await c.call('revoke', { siteKey: entry.siteKey })),
    local: () => revokeSite({ home: ctx.home, siteKey: entry.siteKey, secrets: ctx.secrets, grants: ctx.grants, ...(d.fetch && { fetch: d.fetch }) }),
    ...(d.control && { control: d.control }),
  });
}

async function revoke(d: CommandDeps, io: Io, arg: string, yes: boolean): Promise<number> {
  const ctx = await ctxOf(d);
  const entry = findSite(arg, await listSites(ctx.home));
  const host = new URL(entry.origin).hostname;
  if (!yes) {
    const term = terminalOf(d);
    if (!term.stdinIsTTY) throw usageError(`Without a terminal, add --yes to disconnect: uncage sites revoke ${arg} --yes`);
    const answer = await term.ask(`Disconnect this computer from ${entry.origin}? Its permissions and machine token are deleted.\nType the site's domain to disconnect (${host}): `);
    if (answer.trim().toLowerCase() !== host.toLowerCase()) {
      io.err('Not disconnected.');
      return EXIT.error;
    }
  }
  await revokeEntry(ctx, entry, d);
  io.out(`Disconnected this computer from ${entry.origin}. Its folder ~/Uncage/${entry.siteKey} is kept.`);
  return EXIT.ok;
}

/**
 * Accepts exactly `hash` (undefined: re-checks the accepted grant) where the agent lives: through the
 * running agent, or here under the agent lock (`uncage sites accept`, the dashboard).
 */
export function applyAccept(ctx: CliContext, entry: SiteEntry, hash: string | undefined, d: CommandDeps): Promise<ConfirmOutcome> {
  const key = entry.siteKey;
  return withAgent(ctx.home, {
    daemon: async (c) => ((await c.call('accept', { siteKey: key, ...(hash !== undefined && { acceptHash: hash }) })) as { outcome: ConfirmOutcome }).outcome,
    local: () =>
      acceptSite({
        home: ctx.home,
        siteKey: key,
        secrets: ctx.secrets,
        grants: ctx.grants,
        ...(hash !== undefined && { acceptHash: hash }),
        // Nothing is shown here (the hash decides): the runtimes and sandbox only shape the text.
        runtimes: [],
        sandbox: 'weak',
        ...(d.fetch && { fetch: d.fetch }),
      }),
    ...(d.control && { control: d.control }),
  });
}

/**
 * What the site's waiting permissions ask for, as the agent's confirmation shows it ("New:" marks
 * what widens the accepted grant). A pending manifest that does not match its hash is refused.
 */
export async function pendingGrantText(
  ctx: CliContext,
  entry: SiteEntry,
  d: CommandDeps,
  g: { current: Grant | null; pending: PendingManifest },
): Promise<GrantText> {
  if ((await manifestHash(g.pending.manifest)) !== g.pending.manifestHash) {
    throw new CliError('manifest_mismatch', `The waiting permissions of ${entry.origin} do not match their hash; nothing was accepted. Ask the site to send them again.`);
  }
  const sandbox = await sandboxOf(d);
  return grantText(
    {
      identity: siteIdentity(entry.origin, await knownDomains(ctx.home), new URL(entry.hubUrl).pathname),
      manifest: g.pending.manifest,
      manifestHash: g.pending.manifestHash,
      runtimes: await confirmRuntimes(ctx, sandbox, d.env ?? process.env, { platform: d.platform ?? process.platform }),
      sandbox,
      ...(g.current && { previous: g.current.manifest }),
    },
    'en',
  );
}

async function accept(d: CommandDeps, io: Io, arg: string, acceptHash: string | undefined): Promise<number> {
  const ctx = await ctxOf(d);
  const sites = await listSites(ctx.home);
  const entry = findSite(arg, sites);
  const key = entry.siteKey;
  const [current, pending] = await Promise.all([ctx.grants.get(key), ctx.grants.getPending(key)]);

  const apply = (hash: string | undefined): Promise<ConfirmOutcome> => applyAccept(ctx, entry, hash, d);

  if (!pending || pending.manifestHash === current?.manifestHash) {
    if (!current) throw new CliError('nothing_pending', `No permissions of ${entry.origin} await confirmation, and none were accepted; connect it again.`);
    await apply(undefined);
    io.out(`Nothing to accept: ${entry.origin} has no new permissions waiting.`);
    return EXIT.ok;
  }
  const text = await pendingGrantText(ctx, entry, d, { current, pending });
  const outcome = await (await makeConfirm(d, io, acceptHash))(text, pending.manifestHash);
  if (outcome === 'pending') {
    io.out(`${entry.origin} asks for new permissions.\n${pendingFollowUp(entry.origin, pending.manifestHash)}`);
    return EXIT.pending;
  }
  if (outcome === 'declined') {
    if (current) {
      io.err(`Not accepted. ${entry.origin} keeps the permissions you accepted before; the new ones keep waiting.`);
      return EXIT.error;
    }
    // A site that never had permissions is disconnected when you refuse them (as at connect).
    await revokeEntry(ctx, entry, d);
    io.err(`Not allowed: this computer is disconnected from ${entry.origin}.`);
    return EXIT.error;
  }
  let applied: ConfirmOutcome;
  try {
    applied = await apply(pending.manifestHash);
  } catch (e) {
    throw new CliError('accept_failed', `Could not accept the permissions of ${entry.origin}: ${errorMessage(e)}`);
  }
  if (applied !== 'accepted') {
    io.err(`${entry.origin} changed its permissions again while you were deciding; run "uncage sites accept ${entry.origin}" again.`);
    return EXIT.pending;
  }
  io.out(`Accepted. ${entry.origin} can now use this computer with these permissions.`);
  return EXIT.ok;
}

export function sitesCommand(d: CommandDeps = {}): Command {
  return {
    name: 'sites',
    summary: 'List the connected websites; accept new permissions; disconnect a site.',
    help: SITES_HELP,
    async run(argv: string[], io: Io) {
      let parsed;
      try {
        parsed = parseArgs({
          args: argv,
          options: { json: { type: 'boolean' }, 'accept-grant': { type: 'string' }, yes: { type: 'boolean', short: 'y' }, help: { type: 'boolean', short: 'h' } },
          allowPositionals: true,
          strict: true,
        });
      } catch (e) {
        throw usageError(`${errorMessage(e)}\n\n${SITES_HELP}`);
      }
      const { values, positionals } = parsed;
      if (values.help) {
        io.out(SITES_HELP);
        return EXIT.ok;
      }
      const [sub = 'list', site, ...extra] = positionals;
      const only = (allowed: string[]) => {
        const bad = (['json', 'accept-grant', 'yes'] as const).find((k) => values[k] !== undefined && !allowed.includes(k));
        if (bad) throw usageError(`--${bad} does not apply to "uncage sites ${sub}".\n\n${SITES_HELP}`);
        if (extra.length > 0) throw usageError(`Unexpected argument "${extra[0]}".\n\n${SITES_HELP}`);
      };
      switch (sub) {
        case 'list':
          only(['json']);
          if (site !== undefined) throw usageError(`"uncage sites list" takes no site.\n\n${SITES_HELP}`);
          return list(d, io, values.json === true);
        case 'accept':
          only(['accept-grant']);
          if (site === undefined) throw usageError(`Which site? uncage sites accept <site>\n\n${SITES_HELP}`);
          return accept(d, io, site, parseAcceptHash(values['accept-grant']));
        case 'revoke':
          only(['yes']);
          if (site === undefined) throw usageError(`Which site? uncage sites revoke <site>\n\n${SITES_HELP}`);
          return revoke(d, io, site, values.yes === true);
        default:
          throw usageError(`Unknown subcommand "${sub}".\n\n${SITES_HELP}`);
      }
    },
  };
}
