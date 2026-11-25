import { execFile } from 'node:child_process';
import {
  agentLockHolder,
  confirmGrant,
  defaultExec,
  defaultRunEnvironment,
  detectSandbox,
  grantText,
  listSites,
  pickConfirmMode,
  registrableDomain,
  siteKey as siteKeyOf,
  takeAgentLock,
  type AgentLogger,
  type ConfirmOutcome,
  type ExecFn,
  type GrantText,
  type GrantTextRuntime,
  type SandboxKind,
  type SiteEntry,
  type SiteIdentity,
} from '@uncage/agent';
import type { CapabilityManifest } from '@uncage/protocol';
import { openContext, type CliContext } from '../context.js';
import { controlClient, type ControlClient, type ControlClientOptions } from '../daemon/control.js';
import type { Notice } from '../notice.js';
import { CliError, errorMessage, type Io } from '../output.js';
import { streamTerminal, type Terminal } from '../prompt.js';
import type { DetectExec } from '../acp-detect.js';
import { runtimeSources } from '../runtimes.js';

/**
 * What the site commands (`connect`, `sites`, `activity`) take from their surroundings. Every field
 * defaults to the real process, OS and network; tests replace them.
 */
export type CommandDeps = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Opens this computer's Uncage state (default `openContext`). */
  context?: () => Promise<CliContext>;
  terminal?: Terminal;
  fetch?: typeof fetch;
  /** Opens a URL in the user's browser (default: `open`, `xdg-open`, `start`). */
  openBrowser?: (url: string) => Promise<void>;
  /** The sandbox the confirmation describes (default: what this computer has, `detectSandbox`). */
  sandbox?: SandboxKind;
  /** Runs the native confirmation dialog (default the agent's `defaultExec`). */
  dialogExec?: ExecFn;
  /** Finds zenity / kdialog for the dialog (default on PATH). */
  findCommand?: (cmd: string) => Promise<string | null>;
  /** How long a loopback pairing waits for the browser (default 10 min). */
  loopbackTimeoutMs?: number;
  /** How long the grant confirmation waits for an answer (default 600 s). */
  confirmTimeoutMs?: number;
  logger?: AgentLogger;
  /** This computer's name as the site shows it (default the host name). */
  hostname?: string;
  /** Waits of the running agent's control channel (default: the control client's own). */
  control?: Pick<ControlClientOptions, 'helloTimeoutMs' | 'callTimeoutMs'>;
  /** Shows a link-launched connect's outcome (default: the native notification, `showNotice`). */
  notify?: (n: Notice) => Promise<void>;
  /** The clock (the link cool-down). Default `Date.now`. */
  now?: () => number;
};

export const ctxOf = (d: CommandDeps): Promise<CliContext> => (d.context ? d.context() : openContext(d.env ? { env: d.env } : {}));
export const terminalOf = (d: CommandDeps): Terminal => d.terminal ?? streamTerminal();
export const sandboxOf = async (d: CommandDeps): Promise<SandboxKind> => d.sandbox ?? (await detectSandbox(d.env ? { env: d.env } : {}));

/** The default `openBrowser`: the OS's URL opener; resolves once it was started. */
export function systemOpenBrowser(platform: NodeJS.Platform = process.platform): (url: string) => Promise<void> {
  const [cmd, args]: [string, (u: string) => string[]] =
    platform === 'darwin'
      ? ['open', (u) => [u]]
      : platform === 'win32'
        ? ['rundll32', (u) => ['url.dll,FileProtocolHandler', u]]
        : ['xdg-open', (u) => [u]];
  return (url) =>
    new Promise((resolve, reject) => {
      execFile(cmd, args(url), { timeout: 15_000 }, (err) => (err ? reject(err) : resolve()));
    });
}

/**
 * The connected site `arg` names: its site key (`app.example.com`, `127.0.0.1_3000`), its origin or
 * any URL on it, or its host. Unknown → `CliError('not_connected')`.
 */
export function findSite(arg: string, sites: SiteEntry[]): SiteEntry {
  const byKey = sites.find((s) => s.siteKey === arg.toLowerCase());
  if (byKey) return byKey;
  let key: string | null = null;
  try {
    key = siteKeyOf(arg.includes('://') ? arg : `https://${arg}`);
  } catch {
    key = null;
  }
  const found = key !== null ? sites.find((s) => s.siteKey === key) : undefined;
  if (found) return found;
  throw new CliError('not_connected', `This computer is not connected to ${arg}. See the connected sites with: uncage sites`);
}

export const NOT_ANSWERING = 'The agent is running but not answering; stop it with uncage service stop';

/** The not-answering error, naming the agent's process. */
export const notAnswering = (pid: number): CliError => new CliError('agent_not_answering', `${NOT_ANSWERING} (agent process ${pid}).`);

/** Control errors that mean a live agent is hung or stopped (not an impostor, not a refusal). */
const SILENT_CODES = new Set(['control_silent', 'control_timeout']);

/**
 * Runs a change to a site where the agent lives: through the running agent's control socket when
 * one holds this home's lock (it stops or links the site itself), else in this process while
 * holding the agent lock (so no agent starts meanwhile). A lock held by a live process whose socket
 * does not answer, sends no handshake, or does not answer the op in time →
 * `CliError('agent_not_answering')` naming its pid.
 */
export async function withAgent<T>(
  home: string,
  o: { daemon: (c: ControlClient) => Promise<T>; local: () => Promise<T>; control?: CommandDeps['control'] },
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const holder = await agentLockHolder(home);
    if (holder !== null) {
      let client: ControlClient | null;
      try {
        client = await controlClient(home, o.control ?? {});
      } catch (e) {
        if ((e as { code?: unknown }).code === 'control_silent') throw notAnswering(holder);
        throw e;
      }
      if (!client) {
        // The agent may have exited (or be starting) between the two reads: look again.
        const now = await agentLockHolder(home);
        if (now === holder) throw notAnswering(holder);
        continue;
      }
      try {
        return await o.daemon(client);
      } catch (e) {
        if (SILENT_CODES.has((e as { code?: unknown }).code as string)) throw notAnswering(holder);
        throw e;
      } finally {
        client.close();
      }
    }
    const release = await takeAgentLock(home);
    if (!release) continue; // an agent started meanwhile: ask it
    try {
      return await o.local();
    } finally {
      await release();
    }
  }
  throw new CliError('agent_lock_busy', 'Could not take the agent lock of this computer; try again.');
}

/** Asks the running agent to link newly connected sites (nothing when none runs or it does not answer). */
export async function reloadDaemon(home: string, control: CommandDeps['control'] = {}): Promise<boolean> {
  const client = await controlClient(home, control).catch(() => null);
  if (!client) return false;
  try {
    await client.call('reload');
    return true;
  } catch {
    return false;
  } finally {
    client.close();
  }
}

/**
 * The local runtimes as the confirmation lists them: each configured runtime that loads, probed
 * (available or why not), isolated unless the sandbox is weak and it has no per-site login (as the
 * run environment decides). ACP agents are only detected (PATH, `--version`), as in `uncage doctor`:
 * the confirmation never starts an agent's ACP handshake.
 */
export async function confirmRuntimes(
  ctx: CliContext,
  sandbox: SandboxKind,
  env: NodeJS.ProcessEnv = process.env,
  o: { platform?: NodeJS.Platform; exec?: DetectExec } = {},
): Promise<GrantTextRuntime[]> {
  const weakEnv = defaultRunEnvironment({ home: ctx.home, env });
  const detect = { env, platform: o.platform ?? process.platform, ...(o.exec && { exec: o.exec }) };
  const loaded = await Promise.all(
    runtimeSources(ctx.config, { home: ctx.home, detect }).map(async (s): Promise<GrantTextRuntime | null> => {
      try {
        const rt = await s.load();
        const probe = await Promise.race([
          rt.probe(),
          new Promise<{ available: false; reason: string }>((r) => setTimeout(() => r({ available: false, reason: 'did not answer in time' }), 10_000).unref()),
        ]).catch((e: unknown) => ({ available: false as const, reason: errorMessage(e) }));
        return {
          meta: rt.meta,
          isolation: sandbox === 'weak' ? weakEnv.isolation(rt.meta) : 'isolated',
          available: probe.available,
          ...(probe.reason !== undefined && { reason: probe.reason }),
        };
      } catch {
        return null;
      }
    }),
  );
  return loaded.filter((r): r is GrantTextRuntime => r !== null);
}

const PROBE_MANIFEST: CapabilityManifest = { version: 1, files: 'workspace', network: { allow: [] }, shell: 'none', tools: [], skills: [], maxPermission: 'read' };

/** The identity warnings of a site (look-alike, IP, IDN, first time, …) in the confirmation's words. */
export function identityWarnings(identity: SiteIdentity): string[] {
  // The confirmation lists the identity warnings first, in its own copy: take exactly those.
  return grantText({ identity, manifest: PROBE_MANIFEST, manifestHash: '', runtimes: [], sandbox: 'seatbelt' }, 'en').warnings.slice(0, identity.warnings.length);
}

/** The registrable domains of the connected sites except `skip` (look-alike check). */
export async function knownDomains(home: string, skip?: string): Promise<string[]> {
  return (await listSites(home)).filter((s) => s.siteKey !== skip).map((s) => registrableDomain(new URL(s.origin).hostname));
}

/**
 * The grant confirmation of a command: with `acceptHash` (`--accept-grant`) nobody is asked and only
 * exactly that manifest is accepted; else the native dialog where there is one, the terminal (type
 * the site's domain) where stdin and stdout are terminals, and otherwise nothing is accepted
 * (`pending`).
 */
export async function makeConfirm(
  d: CommandDeps,
  io: Io,
  acceptHash: string | undefined,
): Promise<(t: GrantText, hash: string) => Promise<ConfirmOutcome>> {
  const platform = d.platform ?? process.platform;
  const env = d.env ?? process.env;
  const term = terminalOf(d);
  const isTTY = term.stdinIsTTY && term.stdoutIsTTY;
  const mode =
    acceptHash !== undefined ? 'none' : await pickConfirmMode({ platform, env, isTTY, ...(d.findCommand && { findCommand: d.findCommand }) });
  return (text, hash) =>
    confirmGrant({
      text,
      manifestHash: hash,
      mode,
      ...(acceptHash !== undefined && { acceptHash }),
      deps: {
        isTTY,
        platform,
        env,
        exec: d.dialogExec ?? defaultExec,
        ...(d.findCommand && { findCommand: d.findCommand }),
        prompt: (q, signal) => term.ask(q, signal ? { signal } : {}),
        out: (line) => io.out(line),
        ...(d.confirmTimeoutMs !== undefined && { timeoutMs: d.confirmTimeoutMs }),
      },
    });
}

/** The two ways to accept a pending grant later (exit 3 of `connect` and `sites accept`). */
export function pendingFollowUp(site: string, hash: string): string {
  return [
    `Its permissions are not accepted yet (manifest ${hash}); the site cannot run anything here until they are.`,
    `Review and accept them in a terminal: uncage sites accept ${site}`,
    `Or accept exactly this manifest without a terminal: uncage sites accept ${site} --accept-grant ${hash}`,
  ].join('\n');
}
