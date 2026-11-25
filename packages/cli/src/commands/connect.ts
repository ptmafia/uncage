import { hostname } from 'node:os';
import { parseArgs } from 'node:util';
import {
  DEFAULT_HUB_PATH,
  PairError,
  connectLoopback,
  connectTicket,
  listSites,
  siteIdentity,
  siteKey as siteKeyOf,
  tokenAccount,
  type ConnectOptions,
  type ConnectResult,
} from '@uncage/agent';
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
      const origin = new URL(url).origin;
      const key = siteKeyOf(origin);
      // One account per site per computer (spec §6.5): refuse before anything is opened or asked.
      if ((await listSites(ctx.home)).some((s) => s.siteKey === key) || (await ctx.secrets.get(tokenAccount(key))) !== null) {
        throw alreadyBound(origin);
      }
      const platform = d.platform ?? process.platform;
      const env = d.env ?? process.env;
      const sandbox = await sandboxOf(d);
      const base: ConnectOptions = {
        url,
        home: ctx.home,
        secrets: ctx.secrets,
        grants: ctx.grants,
        confirm: await makeConfirm(d, io, acceptHash),
        name,
        os: platform,
        runtimes: await confirmRuntimes(ctx, sandbox, env),
        sandbox,
        ...(d.fetch && { fetch: d.fetch }),
      };
      d.logger?.debug('connecting', { site: origin, way: ticket !== undefined ? 'ticket' : 'loopback', acceptGrant: acceptHash !== undefined });

      let result: ConnectResult;
      try {
        if (ticket !== undefined) {
          io.out(`Connecting this computer to ${origin} with the ticket...`);
          result = await connectTicket({ ...base, ticket });
        } else {
          // Who the site is, before the browser shows its page (look-alike, IP, first time, ...).
          for (const w of identityWarnings(siteIdentity(url, await knownDomains(ctx.home, key), DEFAULT_HUB_PATH))) io.out(w);
          const open = d.openBrowser ?? systemOpenBrowser(platform);
          const openBrowser = values['no-browser']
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
        return EXIT.error;
      }
      const linked = await reloadDaemon(ctx.home, d.control);
      if (result.status === 'pending') {
        const hash = (await ctx.grants.getPending(result.siteKey))?.manifestHash ?? '<hash>';
        io.out(`Connected this computer to ${origin} as "${name}".\n${pendingFollowUp(origin, hash)}`);
        return EXIT.pending;
      }
      io.out(`Connected this computer to ${origin} as "${name}".`);
      io.out(linked ? 'The running agent picked it up.' : 'Start the agent so the site can use this computer: uncage agent');
      return EXIT.ok;
    },
  };
}
