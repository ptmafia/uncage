import { mkdir, realpath } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AuditLog,
  PairError,
  agentLockHolder,
  checkWorkspaceDir,
  connectTicket,
  listSites,
  markSiteLocal,
  removeSite,
  siteDir,
  siteKey as siteKeyOf,
  tokenAccount,
  workspaceDir,
  type AgentLogger,
} from '@uncage/agent';
import { hashToken } from '@uncage/hub';
import { CapabilityManifestSchema, manifestHash, type CapabilityManifest, type RunPermission, type TicketIssueResponse } from '@uncage/protocol';
import { loadConfig } from '../config.js';
import { resolveHome, type CliContext } from '../context.js';
import { reexecDaemon, startDaemon, type Daemon, type DaemonTestOptions } from '../daemon/agent-daemon.js';
import { CliError, EXIT, createLogger, errorMessage, usageError, type Io } from '../output.js';
import { LOCAL_HUB_PATH, ensureLocalToken, startLocalHub, type LocalHub } from '../serve/local-hub.js';
import { ctxOf, sandboxOf, systemOpenBrowser, type CommandDeps } from './shared.js';
import type { Command } from './types.js';

export const DEFAULT_SERVE_PORT = 7357;

export const SERVE_HELP = `uncage serve - Local Mode: a site and its agent on this computer only

Usage:
  uncage serve [--port 7357] [--workspace <dir>] [--max-permission read|write|grant]
               [--shell none|workspace] [--allow-host <host>]... [--only-local]
               [--data-dir <dir>] [--print-token] [--no-open]

Runs an Uncage hub on http://127.0.0.1:<port> (its data in a local database) and this computer's
agent, already connected to it: nothing leaves this computer except what the AI runtime itself
sends to its model. It opens a chat page in your browser (unless --no-open); your own app can use
the hub at http://127.0.0.1:<port>/uncage with the token (Authorization: Bearer <token>, shown
with --print-token). A sign-in link works once, for 2 minutes; press Enter for a new one.

The local site gets exactly the permissions these options describe, accepted for you because you
chose them here; changing an option accepts the new set on the next start. Runs stay inside the
sandbox and work in the workspace folder. Stop with Ctrl-C (runs in progress end as incomplete).

Options:
  --port <n>              Listen on this port (default 7357).
  --host <h>              127.0.0.1 (the default) or localhost. Local Mode never listens on a network.
  --workspace <dir>       The folder runs work in (default ~/Uncage/127.0.0.1_<port>). Not your home
                          folder, one that contains it, or a protected folder (~/.ssh, ~/Documents, ...).
  --max-permission <p>    The highest tier a run may ask for: read, write (default) or grant.
  --shell <s>             workspace (default): runs may use commands inside the sandbox; none: no commands.
  --allow-host <host>     A host runs may reach besides the model's API (repeatable; *.example.com allowed).
  --only-local            Connect only to this local site, not to your other connected sites.
  --data-dir <dir>        Where the local database and the token live (default ~/.uncage/local).
  --print-token           Also print the token, for your own app (UNCAGE_TOKEN=...).
  --no-open               Only print the sign-in link; do not open the browser.
  -h, --help              Show this help.

Runs its own agent: when the background agent runs (uncage service), stop it first with
uncage service stop. Env: UNCAGE_HOME, UNCAGE_LOG_LEVEL.`;

const PERMISSIONS: readonly RunPermission[] = ['read', 'write', 'grant'];

export type ServeDeps = CommandDeps & {
  /** Resolves when serve should stop (default: SIGINT or SIGTERM). */
  untilStopped?: () => Promise<void>;
  /** Called once the hub and the agent run (tests). */
  onStart?: (s: { hub: LocalHub; daemon: Daemon; token: string; siteKey: string; workspace: string }) => void;
  /** Re-exec with the minimal environment first (D-17; default true). Tests run in-process. */
  reexec?: boolean;
  /** The built page (default: next to the bundle). */
  uiDir?: string;
  /** Daemon test seams (sandbox, link backoff, notices). */
  daemon?: DaemonTestOptions;
  /** Hub timing (tests). */
  hubTiming?: { longPollMs?: number; pollIntervalMs?: number };
  /** Where Enter asks for a new sign-in link (default: stdin when it is a terminal). */
  stdin?: NodeJS.ReadableStream | null;
};

const untilSignal = (): Promise<void> =>
  new Promise((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });

/** The Local Mode manifest the flags describe (spec §6.1). */
export function localManifest(o: { allowHosts: string[]; shell: 'none' | 'workspace'; maxPermission: RunPermission }): CapabilityManifest {
  return { version: 1, files: 'workspace', network: { allow: o.allowHosts }, shell: o.shell, tools: [], skills: [], maxPermission: o.maxPermission };
}

type ServeFlags = {
  port: number;
  workspace?: string;
  dataDir?: string;
  manifest: CapabilityManifest;
  printToken: boolean;
  open: boolean;
  onlyLocal: boolean;
};

function parseFlags(argv: string[]): ServeFlags | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        workspace: { type: 'string' },
        'data-dir': { type: 'string' },
        'allow-host': { type: 'string', multiple: true },
        'max-permission': { type: 'string' },
        shell: { type: 'string' },
        'print-token': { type: 'boolean' },
        'no-open': { type: 'boolean' },
        'only-local': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (e) {
    throw usageError(`${errorMessage(e)}\n\n${SERVE_HELP}`);
  }
  const v = parsed.values;
  if (v.help) return 'help';
  const port = v.port === undefined ? DEFAULT_SERVE_PORT : Number(v.port);
  if (v.port !== undefined && (!/^\d+$/.test(v.port) || port < 1 || port > 65535)) throw usageError('--port must be a whole number from 1 to 65535.');
  if (v.host !== undefined && !['127.0.0.1', 'localhost'].includes(v.host.trim().toLowerCase())) {
    throw usageError(`Local Mode listens on 127.0.0.1 only; --host ${v.host} is refused. To share a site with other computers, run your own hub (see the @uncage/hub docs).`);
  }
  const maxPermission = (v['max-permission'] ?? 'write') as RunPermission;
  if (!PERMISSIONS.includes(maxPermission)) throw usageError('--max-permission must be read, write or grant.');
  const shell = v.shell ?? 'workspace';
  if (shell !== 'none' && shell !== 'workspace') throw usageError('--shell must be none or workspace.');
  const allowHosts = [...new Set((v['allow-host'] ?? []).map((h) => h.trim().toLowerCase()))];
  const manifest = localManifest({ allowHosts, shell, maxPermission });
  const checked = CapabilityManifestSchema.safeParse(manifest);
  if (!checked.success) {
    const bad = allowHosts.find((h) => !CapabilityManifestSchema.safeParse(localManifest({ allowHosts: [h], shell, maxPermission })).success);
    throw usageError(`--allow-host ${bad ?? ''} is not a host name. Use a host (api.example.com), *.example.com, or an IP address, optionally with :port.`);
  }
  if (v.workspace !== undefined && v.workspace.trim() === '') throw usageError('--workspace needs a folder.');
  if (v['data-dir'] !== undefined && v['data-dir'].trim() === '') throw usageError('--data-dir needs a folder.');
  return {
    port,
    ...(v.workspace !== undefined && { workspace: v.workspace }),
    ...(v['data-dir'] !== undefined && { dataDir: v['data-dir'] }),
    manifest,
    printToken: v['print-token'] === true,
    open: v['no-open'] !== true,
    onlyLocal: v['only-local'] === true,
  };
}

const workspaceRefused = (dir: string, why: string): CliError =>
  new CliError('workspace_refused', `Cannot use ${dir} as the workspace: ${why.replace(/^the workspace "[^"]*" /, '')}. Pick a project folder, for example: uncage serve --workspace ~/code/my-project`);

/**
 * The workspace `--workspace` names, created if missing, as its real path: refused when it is the
 * home (`UNCAGE_HOME` or the user's) or an ancestor of it, or contains or lies inside a tree no run
 * may use (the agent's `checkWorkspaceDir`). Without the flag: the agent's default for the site.
 */
async function resolveWorkspace(ctx: CliContext, key: string, arg: string | undefined, env: NodeJS.ProcessEnv): Promise<{ dir: string; custom: boolean }> {
  if (arg === undefined) return { dir: workspaceDir(ctx.home, key), custom: false };
  const home = env.HOME ?? homedir();
  const expanded = arg === '~' ? home : arg.startsWith('~/') ? join(home, arg.slice(2)) : arg;
  const dir = isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded);
  if (dir === workspaceDir(ctx.home, key)) return { dir, custom: false };
  const homes = [...new Set([ctx.home, homedir()])];
  const check = (p: string) => {
    for (const h of homes) {
      try {
        checkWorkspaceDir(h, p);
      } catch (e) {
        throw workspaceRefused(arg, errorMessage(e));
      }
    }
  };
  check(dir);
  await mkdir(dir, { recursive: true });
  const real = await realpath(dir);
  check(real);
  return { dir: real, custom: true };
}

/** The real path of `p`'s deepest existing ancestor, joined with the rest of `p`. */
async function realish(p: string): Promise<string> {
  const rest: string[] = [];
  let dir = resolve(p);
  for (;;) {
    try {
      return join(await realpath(dir), ...rest.reverse());
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return resolve(p);
      rest.push(basename(dir));
      dir = parent;
    }
  }
}

/** Whether one of the two folders is the other or lies inside it. */
const overlaps = (a: string, b: string): boolean => {
  const inside = (x: string, y: string) => {
    const r = relative(y, x);
    return r === '' || (!r.startsWith('..') && !isAbsolute(r));
  };
  return inside(a, b) || inside(b, a);
};

const writeLocalAudit = async (home: string, key: string, hash: string, version: number): Promise<void> => {
  const log = new AuditLog(join(siteDir(home, key), 'audit.jsonl'), key);
  await log.append({ action: 'grant.accepted', grantRef: hash, decision: 'allow', detail: { via: 'local', version } });
  await log.flush();
};

/**
 * Connects this computer to the local hub once (a ticket issued for `local` through the hub itself,
 * then `connectTicket` accepting exactly the served manifest), or reuses that pairing: a stored
 * token whose machine the hub still knows. A changed manifest (other flags) is accepted again
 * directly. Each acceptance is audited `grant.accepted` with `via: local`. Returns the site key.
 */
async function pairLocal(ctx: CliContext, hub: LocalHub, token: string, manifest: CapabilityManifest, o: { sandbox: CommandDeps['sandbox']; logger: AgentLogger }): Promise<'paired' | 'reused' | 're-accepted'> {
  const key = siteKeyOf(hub.origin);
  const hash = await manifestHash(manifest);
  const entry = (await listSites(ctx.home)).find((s) => s.siteKey === key);
  const stored = await ctx.secrets.get(tokenAccount(key));
  if (entry && stored !== null && entry.origin === hub.origin) {
    const tokenHash = await hashToken(stored);
    const machine = await hub.store.tx((t) => t.findMachineByTokenHash(tokenHash));
    if (machine && !machine.revokedAt && machine.userId === 'local') {
      // An entry from before local entries were marked: only serve may link it.
      if (entry.local !== true) await markSiteLocal(ctx.home, key);
      const grant = await ctx.grants.get(key);
      const pending = await ctx.grants.getPending(key);
      if (pending) await ctx.grants.clearPending(key, pending.manifestHash);
      if (grant?.manifestHash === hash) return 'reused';
      await ctx.grants.save(key, { siteOrigin: hub.origin, manifest, manifestHash: hash, acceptedAt: new Date().toISOString() });
      await writeLocalAudit(ctx.home, key, hash, manifest.version);
      return 're-accepted';
    }
  }
  // Nothing usable (first start, a deleted data dir, a revoked machine): forget what is left, pair again.
  if (entry || stored !== null) {
    o.logger.info('the local site is paired again', { site: key });
    await removeSite({ home: ctx.home, siteKey: key, secrets: ctx.secrets, grants: ctx.grants });
  }
  const res = await fetch(`${hub.hubUrl}/api/pair/tickets`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', origin: hub.origin },
    body: '{}',
  });
  if (!res.ok) throw new CliError('local_pair_failed', `The local hub did not issue a connection ticket (HTTP ${res.status}).`);
  const { ticket } = (await res.json()) as TicketIssueResponse;
  let result;
  try {
    result = await connectTicket({
      url: hub.origin,
      ticket,
      home: ctx.home,
      secrets: ctx.secrets,
      grants: ctx.grants,
      // Accepted locally: the person chose these permissions with the flags (spec §11).
      confirm: async (_text, served) => (served === hash ? 'accepted' : 'declined'),
      name: hostname(),
      os: process.platform,
      runtimes: [],
      sandbox: o.sandbox ?? 'weak',
      // Only `uncage serve` links it, while it serves the port (never the background agent).
      local: true,
    });
  } catch (e) {
    if (e instanceof PairError) throw new CliError(e.code, `Could not connect this computer to the local hub: ${e.message}`);
    throw e;
  }
  if (result.status !== 'connected') throw new CliError('local_pair_failed', 'The local hub served other permissions than the flags describe; nothing was connected.');
  await writeLocalAudit(ctx.home, key, hash, manifest.version);
  return 'paired';
}

export function serveCommand(d: ServeDeps = {}): Command {
  return {
    name: 'serve',
    summary: 'Local Mode: run a site and its agent on this computer only (opens a chat page).',
    help: SERVE_HELP,
    async run(argv: string[], io: Io) {
      const flags = parseFlags(argv);
      if (flags === 'help') {
        io.out(SERVE_HELP);
        return EXIT.ok;
      }
      const logger = d.logger ?? createLogger();
      const env = d.env ?? process.env;
      // D-17: before any state is opened, become a process with the minimal environment.
      if (d.reexec !== false) {
        const home = resolveHome(env);
        await reexecDaemon({ home, config: await loadConfig(home) });
      }
      const ctx = await ctxOf(d);
      if (ctx.secretWarning) io.err(ctx.secretWarning);
      // One agent per computer: serve runs its own, so a running one (the background service, or
      // `uncage agent` in a terminal) must stop first.
      const holder = await agentLockHolder(ctx.home);
      if (holder !== null) {
        throw new CliError(
          'already_running',
          `The Uncage agent is already running on this computer (pid ${holder}); uncage serve runs its own. ` +
            'Stop the background agent with: uncage service stop (or press Ctrl-C where uncage agent runs), then run uncage serve again.',
        );
      }

      const key = siteKeyOf(`http://127.0.0.1:${flags.port}`);
      const workspace = await resolveWorkspace(ctx, key, flags.workspace, env);
      const dataDir = flags.dataDir !== undefined ? resolve(flags.dataDir) : join(ctx.home, '.uncage', 'local');
      // Runs may read and write the workspace: the token and the database must not be in it.
      if (overlaps(await realish(dataDir), await realish(workspace.dir))) {
        throw new CliError('data_dir_refused', `The data folder ${dataDir} and the workspace ${workspace.dir} must not contain each other: runs could read the token. Pick another --data-dir.`);
      }
      const token = await ensureLocalToken(dataDir);
      const sandbox = await sandboxOf(d);

      const hub = await startLocalHub({
        port: flags.port,
        token,
        manifest: flags.manifest,
        pgliteDir: join(dataDir, 'hub'),
        ...(d.uiDir !== undefined && { uiDir: d.uiDir }),
        ...(d.hubTiming && { hub: d.hubTiming }),
      });
      let daemon: Daemon | undefined;
      try {
        const how = await pairLocal(ctx, hub, token, flags.manifest, { sandbox, logger });
        logger.info('local site ready', { site: key, pairing: how, hash: await manifestHash(flags.manifest) });
        daemon = await startDaemon({
          ctx,
          foreground: true,
          logger,
          localSites: [key],
          ...(flags.onlyLocal && { onlySites: [key] }),
          ...(workspace.custom && { workspaces: { [key]: workspace.dir } }),
          ...((d.daemon || d.sandbox) && { test: { ...(d.sandbox && { sandbox: d.sandbox }), ...d.daemon } }),
        });
      } catch (e) {
        await hub.close();
        throw e;
      }

      const stopped = (d.untilStopped ?? untilSignal)();
      d.onStart?.({ hub, daemon, token, siteKey: key, workspace: workspace.dir });
      const m = flags.manifest;
      io.out(
        [
          'Uncage Local Mode is running on this computer.',
          `  Chat page:   ${hub.origin}/  (sign in with the link below)`,
          `  Sign in:     ${hub.newLoginUrl()}`,
          `  Hub (API):   ${hub.origin}${LOCAL_HUB_PATH}`,
          `  Workspace:   ${workspace.dir}`,
          `  Permissions: up to ${m.maxPermission}, commands ${m.shell === 'workspace' ? 'allowed in the sandbox' : 'off'}, network: the model's API${m.network.allow.length > 0 ? ` and ${m.network.allow.join(', ')}` : ' only'}`,
          ...(flags.printToken ? [`  Token:       ${token}`, `  For your app: UNCAGE_TOKEN=${token}`] : []),
          'A sign-in link works once, for 2 minutes: press Enter for a new one. Press Ctrl-C to stop.',
        ].join('\n'),
      );
      if (flags.open) {
        await (d.openBrowser ?? systemOpenBrowser(d.platform))(hub.newLoginUrl()).catch((e: unknown) =>
          io.err(`Could not open a browser (${errorMessage(e)}); open the sign-in link above.`),
        );
      }
      const stdin: NodeJS.ReadableStream | null = d.stdin !== undefined ? d.stdin : process.stdin.isTTY ? process.stdin : null;
      const onLine = (chunk: Buffer | string) => {
        if (String(chunk).includes('\n')) io.out(`  Sign in:     ${hub.newLoginUrl()}`);
      };
      stdin?.on('data', onLine);
      await stopped;
      stdin?.off('data', onLine);
      if (stdin === process.stdin) process.stdin.pause();
      logger.info('stopping');
      await daemon.stop();
      await hub.close();
      io.out('Uncage Local Mode has stopped.');
      return EXIT.ok;
    },
  };
}
