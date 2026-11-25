import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_HUB_PATH,
  PairError,
  agentDir,
  confirmGrant,
  defaultExec,
  pickConfirmMode,
  connectLoopback,
  connectTicket,
  listSites,
  siteIdentity,
  siteKey as siteKeyOf,
  tokenAccount,
  type ConfirmOutcome,
  type ConnectOptions,
  type ConnectResult,
  type GrantText,
  type SiteIdentity,
} from '@uncage/agent';
import { CANCEL_COOLDOWN_MS, inCooldown, parseConnectLink, recordCancel, relaunchHidden, rotateLog, takeLock } from '../connect-link.js';
import type { CliContext } from '../context.js';
import { connectNotice, showNotice, type Notice } from '../notice.js';
import { instanceId, serviceNames } from '../service/spec.js';
import { CliError, EXIT, errorMessage, usageError, type Io } from '../output.js';
import {
  confirmRuntimes,
  ctxOf,
  identityWarnings,
  knownDomains,
  makeConfirm,
  pendingFollowUp,
  reloadDaemon,
  sandboxOf,
  systemOpenBrowser,
  terminalOf,
  type CommandDeps,
} from './shared.js';
import type { Command } from './types.js';

export const CONNECT_HELP = `uncage connect - connect this computer to a website

Usage:
  uncage connect <site> [--no-browser] [--name <name>] [--accept-grant <hash>]
  uncage connect <site> --ticket -          (reads the ticket from stdin)
  uncage connect <site> --ticket <ticket>

Opens <site> in your browser, where you (signed in) approve the connection; the site's answer comes
back to this computer only, on 127.0.0.1. Then this computer asks you to accept what the site may do
here: in a dialog, or in the terminal by typing the site's domain.

On a computer without a browser (SSH, CI), sign in to the site anywhere, choose "Connect a computer
without a screen", and pass the one-time ticket it shows with --ticket. "--ticket -" reads it from
stdin (hidden when you type it), so it stays out of your shell history and the process list. Never
give a ticket to anyone, support staff included.

Options:
  --ticket <t>|-         Connect with a one-time ticket instead of the browser.
  --accept-grant <hash>  Accept exactly this capability manifest without asking (no terminal: CI,
                         services). A site that asks for anything else stays pending.
  --name <name>          This computer's name as the site shows it (default: its host name).
  --no-browser           Print the approval address instead of opening a browser.
  --from-link -- <link>  What uncage://connect?site=<site> links run (the handler "uncage service
                         install" registers): shows who the site is and asks before anything
                         starts, then connects as above; the outcome is also a system notification.
  -h, --help             Show this help.

Exit codes: 0 connected, 3 connected but the permissions await "uncage sites accept <site>",
4 this computer is already connected to that site, 1 declined or failed, 2 wrong arguments.
One account per site per computer: to switch accounts, run "uncage sites revoke <site>" first.`;

const WAITING = 'Waiting for your approval in the browser (Ctrl+C to cancel)...';

const HASH = /^(?:sha256:)?([0-9a-f]{64})$/;

/** `--accept-grant` as the manifest hash the agent compares (`sha256:<hex>`; bare hex accepted). */
export function parseAcceptHash(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const m = HASH.exec(v.trim().toLowerCase());
  if (!m) throw usageError(`--accept-grant must be a manifest hash (sha256:<64 hex digits>), as the site shows it.`);
  return `sha256:${m[1]}`;
}

/** The site address the user typed: a URL, or a bare host (`app.example.com` → https). */
function siteUrl(arg: string): string {
  try {
    return new URL(arg.includes('://') ? arg : `https://${arg}`).href;
  } catch {
    throw usageError(`"${arg}" is not a web address. Example: uncage connect https://app.example.com`);
  }
}

/** Reads `--ticket -`: hidden prompt on a terminal, else all of stdin; surrounding whitespace (CR/LF) removed. */
async function readTicket(d: CommandDeps): Promise<string> {
  const term = terminalOf(d);
  const raw = term.stdinIsTTY ? await term.ask('Paste the connection ticket (it is not shown): ', { hidden: true }) : await term.readAll();
  const ticket = raw.trim();
  if (ticket === '') throw usageError('No ticket on stdin. Copy the ticket the site shows, then run the command again.');
  if (/\s/.test(ticket)) throw usageError('The ticket on stdin is more than one word; paste only the ticket.');
  return ticket;
}

const alreadyBound = (origin: string): CliError =>
  new CliError('already_bound', `This computer is already connected to ${origin} as another account. Run: uncage sites revoke ${origin}`, EXIT.alreadyBound);

export function connectCommand(d: CommandDeps = {}): Command {
  return {
    name: 'connect',
    summary: 'Connect this computer to a website (browser approval, or a one-time ticket).',
    help: CONNECT_HELP,
    async run(argv: string[], io: Io) {
      let parsed;
      try {
        parsed = parseArgs({
          args: argv,
          options: {
            ticket: { type: 'string' },
            'accept-grant': { type: 'string' },
            name: { type: 'string' },
            'no-browser': { type: 'boolean' },
            'from-link': { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
          },
          allowPositionals: true,
          strict: true,
        });
      } catch (e) {
        throw usageError(`${errorMessage(e)}\n\n${CONNECT_HELP}`);
      }
      const { values, positionals } = parsed;
      if (values.help) {
        io.out(CONNECT_HELP);
        return EXIT.ok;
      }
      if (values['from-link']) {
        const other = (['ticket', 'accept-grant', 'name', 'no-browser'] as const).find((k) => values[k] !== undefined);
        if (other) throw usageError(`--from-link takes only the uncage:// link, not --${other}.\n\n${CONNECT_HELP}`);
        return connectFromLink(d, io, positionals);
      }
      if (positionals.length !== 1) throw usageError(`uncage connect takes one site address.\n\n${CONNECT_HELP}`);
      const url = siteUrl(positionals[0]!);
      const acceptHash = parseAcceptHash(values['accept-grant']);
      const name = values.name?.trim() || d.hostname || hostname();
      let ticket: string | undefined;
      if (values.ticket === '-') ticket = await readTicket(d);
      else if (values.ticket !== undefined) {
        ticket = values.ticket.trim();
        if (ticket === '') throw usageError('--ticket needs the ticket the site shows, or "-" to read it from stdin.');
        io.err('Tip: "--ticket -" reads the ticket from stdin, which keeps it out of your shell history.');
      }

      const ctx = await ctxOf(d);
      if (ctx.secretWarning) io.err(ctx.secretWarning);
      return (await pair(d, io, ctx, { url, name, acceptHash, ...(ticket !== undefined && { ticket }), noBrowser: values['no-browser'] === true, showIdentity: true })).code;
    },
  };
}

type PairInput = { url: string; name: string; acceptHash: string | undefined; ticket?: string; noBrowser: boolean; showIdentity: boolean };
type PairOutcome = { code: number; origin: string; status: 'connected' | 'pending' | 'declined' };

/** This computer already has that site (listed, or its token is stored). */
async function isBound(ctx: CliContext, key: string): Promise<boolean> {
  return (await listSites(ctx.home)).some((s) => s.siteKey === key) || (await ctx.secrets.get(tokenAccount(key))) !== null;
}

/** Pairs with the site (loopback, or the ticket), asks for the grant, and links the running agent. */
async function pair(d: CommandDeps, io: Io, ctx: CliContext, o: PairInput): Promise<PairOutcome> {
  const { url, name, ticket } = o;
  const origin = new URL(url).origin;
  const key = siteKeyOf(origin);
  // One account per site per computer (spec §6.5): refuse before anything is opened or asked.
  if (await isBound(ctx, key)) throw alreadyBound(origin);
  const platform = d.platform ?? process.platform;
  const env = d.env ?? process.env;
  const sandbox = await sandboxOf(d);
  const base: ConnectOptions = {
    url,
    home: ctx.home,
    secrets: ctx.secrets,
    grants: ctx.grants,
    confirm: await makeConfirm(d, io, o.acceptHash),
    name,
    os: platform,
    runtimes: await confirmRuntimes(ctx, sandbox, env, { platform }),
    sandbox,
    ...(d.fetch && { fetch: d.fetch }),
  };
  d.logger?.debug('connecting', { site: origin, way: ticket !== undefined ? 'ticket' : 'loopback', acceptGrant: o.acceptHash !== undefined });

  let result: ConnectResult;
  try {
    if (ticket !== undefined) {
      io.out(`Connecting this computer to ${origin} with the ticket...`);
      result = await connectTicket({ ...base, ticket });
    } else {
      // Who the site is, before the browser shows its page (look-alike, IP, first time, ...).
      if (o.showIdentity) for (const w of identityWarnings(siteIdentity(url, await knownDomains(ctx.home, key), DEFAULT_HUB_PATH))) io.out(w);
      const open = d.openBrowser ?? systemOpenBrowser(platform);
      const openBrowser = o.noBrowser
        ? async (page: string) => {
            io.out(`Open this address in a browser where you are signed in to ${origin}, and approve the connection:\n  ${page}`);
            io.out(WAITING);
          }
        : async (page: string) => {
            io.out(`Opening ${origin} in your browser to approve the connection. If it does not open, visit:\n  ${page}`);
            await open(page).catch((e: unknown) => io.err(`Could not open a browser (${errorMessage(e)}); open the address above.`));
            io.out(WAITING);
          };
      result = await connectLoopback({ ...base, openBrowser, ...(d.loopbackTimeoutMs !== undefined && { timeoutMs: d.loopbackTimeoutMs }) });
    }
  } catch (e) {
    if (e instanceof PairError) {
      if (e.code === 'already_bound') throw alreadyBound(origin);
      throw new CliError(e.code, `Could not connect to ${origin}: ${e.message}`);
    }
    throw e;
  }

  if (result.status === 'declined') {
    io.err(`Not allowed: this computer is not connected to ${origin}.`);
    return { code: EXIT.error, origin, status: 'declined' };
  }
  const linked = await reloadDaemon(ctx.home, d.control);
  if (result.status === 'pending') {
    const hash = (await ctx.grants.getPending(result.siteKey))?.manifestHash ?? '<hash>';
    io.out(`Connected this computer to ${origin} as "${name}".\n${pendingFollowUp(origin, hash)}`);
    return { code: EXIT.pending, origin, status: 'pending' };
  }
  io.out(`Connected this computer to ${origin} as "${name}".`);
  io.out(linked ? 'The running agent picked it up.' : 'Start the agent so the site can use this computer: uncage agent');
  return { code: EXIT.ok, origin, status: 'connected' };
}

/** The confirmation of a link: who the site is, asked before the browser opens anything. */
export function linkConfirmText(identity: SiteIdentity): GrantText {
  const domain = identity.registrableDomain;
  return {
    title: `Connect this computer to ${domain}?`,
    warnings: identityWarnings(identity),
    lines: [
      identity.url,
      `Your browser then opens ${identity.origin}, where you approve the connection; after that this computer asks which permissions ${domain} gets.`,
      `Whoever runs ${domain} can then run AI coding agents on this computer within those permissions. Only connect sites you trust.`,
    ],
    domain,
  };
}

/**
 * `uncage connect --from-link -- <uncage://connect?site=…>` (what the link handler runs): parses the
 * link (an https origin; http only on loopback), shows who the site is (registrable domain, full URL,
 * warnings) in a native dialog (else the terminal), and only after "Allow" runs the loopback pairing
 * as `uncage connect <site>` would. There is no terminal to read, so the outcome is also shown in a
 * system notification. One question at a time; after a Cancel the same domain cannot ask again for
 * 30 s. Exit codes as `connect`, 2 for a bad link.
 */
async function connectFromLink(d: CommandDeps, io: Io, positionals: string[]): Promise<number> {
  const platform = d.platform ?? process.platform;
  const env = d.env ?? process.env;
  if (!d.platform && relaunchHidden({ platform, argv: process.argv, env, spawn })) return EXIT.ok;
  const notify = async (o: Parameters<typeof connectNotice>[0]) => {
    const n = connectNotice(o, 'en');
    // UNCAGE_TEST=1 (tests, the CI hook): the outcome is only printed, no desktop notice is shown.
    const show = d.notify ?? ((x: Notice) => (env.UNCAGE_TEST === '1' ? Promise.resolve() : showNotice(x, { platform, exec: d.dialogExec ?? defaultExec, env })));
    await show(n).catch(() => undefined);
  };
  if (positionals.length !== 1) throw usageError(`--from-link takes one uncage:// link.\n\n${CONNECT_HELP}`);
  const id = instanceId(env);
  const parsed = parseConnectLink(positionals[0]!, ['uncage', ...(id ? [serviceNames(id).urlScheme] : [])]);
  if ('error' in parsed) {
    io.err(`Not connected: ${parsed.error}`);
    await notify({ ok: false, reason: parsed.error });
    return EXIT.usage;
  }
  const { origin } = parsed;
  const ctx = await ctxOf(d);
  const state = agentDir(ctx.home);
  await rotateLog(join(state, 'logs', 'connect.log'));
  const key = siteKeyOf(origin);
  const identity = siteIdentity(origin, await knownDomains(ctx.home, key), DEFAULT_HUB_PATH);
  const domain = identity.registrableDomain;
  const now = (d.now ?? Date.now)();
  const cooldown = join(state, 'connect.cooldown.json');
  if (await inCooldown(cooldown, domain, now)) {
    io.err(`Not connected: you cancelled ${domain} less than ${CANCEL_COOLDOWN_MS / 1000} s ago. Wait a moment and try again.`);
    return EXIT.error;
  }
  // Already connected: say so before asking anything.
  if (await isBound(ctx, key)) {
    const e = alreadyBound(origin);
    io.err(e.message);
    await notify({ ok: false, domain, reason: e.message });
    return e.exitCode;
  }
  // One link flow at a time, from the question until pairing ends.
  const lock = await takeLock(join(state, 'connect.lock'));
  if (!lock) {
    io.err('Not connected: another "uncage connect" is already asking on this computer.');
    return EXIT.error;
  }
  try {
    return await linkFlow();
  } finally {
    await lock.release();
  }

  async function linkFlow(): Promise<number> {
    const term = terminalOf(d);
    const isTTY = term.stdinIsTTY && term.stdoutIsTTY;
    const mode = await pickConfirmMode({ platform, env, isTTY, ...(d.findCommand && { findCommand: d.findCommand }) });
    if (mode === 'none') {
      io.err(`Not connected: there is no dialog or terminal here to ask in. Run: uncage connect ${origin}`);
      await notify({ ok: false, domain, reason: `No dialog could be shown. Run: uncage connect ${origin}` });
      return EXIT.error;
    }
    const answer: ConfirmOutcome = await confirmGrant({
      text: linkConfirmText(identity),
      manifestHash: '',
      mode,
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
    if (answer !== 'accepted') await recordCancel(cooldown, domain, now);
    if (answer !== 'accepted') {
      io.err(`Not connected to ${domain} (cancelled).`);
      return EXIT.error;
    }
    const name = d.hostname || hostname();
    let outcome: PairOutcome;
    try {
      if (ctx.secretWarning) io.err(ctx.secretWarning);
      outcome = await pair(d, io, ctx, { url: origin, name, acceptHash: undefined, noBrowser: false, showIdentity: false });
    } catch (e) {
      await notify({ ok: false, domain, reason: errorMessage(e) });
      throw e;
    }
    if (outcome.status === 'connected') await notify({ ok: true, domain });
    else if (outcome.status === 'pending') await notify({ ok: false, domain, reason: `Its permissions are not accepted yet. Run: uncage sites accept ${origin}` });
    else await notify({ ok: false, domain, reason: 'You did not allow its permissions.' });
    return outcome.code;
  }
}
