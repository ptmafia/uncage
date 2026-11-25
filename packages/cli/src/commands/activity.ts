import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { agentDir, listSites, readAudit, siteDir, type AuditEntry } from '@uncage/agent';
import { resolveHome } from '../context.js';
import { EXIT, errorMessage, usageError, type Io } from '../output.js';
import { plainText } from '../text.js';
import { findSite, type CommandDeps } from './shared.js';
import type { Command } from './types.js';

export const ACTIVITY_HELP = `uncage activity - what websites did on this computer

Usage:
  uncage activity [<site>] [--limit <n>] [--json]

Prints this computer's audit log (runs, commands, tool calls, permission decisions), newest last:
time, site, action, decision (allow, deny, info) and run id. The log stays on this computer.

Options:
  --limit <n>   How many entries (default 50, newest kept).
  --json        Print JSON lines (one entry per line).
  -h, --help    Show this help.`;

export const DEFAULT_LIMIT = 50;

/** The site keys that have (or had) agent state: the registry's, and the directories under ~/.uncage/sites. */
export async function siteKeys(home: string): Promise<string[]> {
  const keys = new Set((await listSites(home)).map((s) => s.siteKey));
  const dirs = await readdir(join(agentDir(home), 'sites'), { withFileTypes: true }).catch(() => []);
  for (const e of dirs) if (e.isDirectory()) keys.add(e.name);
  return [...keys].sort();
}

/** Every audit entry of `keys` (the rotated file first), oldest first. */
export async function auditEntries(home: string, keys: string[]): Promise<AuditEntry[]> {
  const all: AuditEntry[] = [];
  for (const key of keys) {
    const file = join(siteDir(home, key), 'audit.jsonl');
    all.push(...(await readAudit(`${file}.1`)), ...(await readAudit(file)));
  }
  // Stable: entries of one site keep their file order when the timestamps are equal.
  return all.map((e, i) => ({ e, i })).sort((a, b) => (a.e.at < b.e.at ? -1 : a.e.at > b.e.at ? 1 : a.i - b.i)).map((x) => x.e);
}

export function activityCommand(d: CommandDeps = {}): Command {
  return {
    name: 'activity',
    summary: 'Show what websites did on this computer (the local audit log).',
    help: ACTIVITY_HELP,
    async run(argv: string[], io: Io) {
      let parsed;
      try {
        parsed = parseArgs({
          args: argv,
          options: { limit: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
          allowPositionals: true,
          strict: true,
        });
      } catch (e) {
        throw usageError(`${errorMessage(e)}\n\n${ACTIVITY_HELP}`);
      }
      const { values, positionals } = parsed;
      if (values.help) {
        io.out(ACTIVITY_HELP);
        return EXIT.ok;
      }
      if (positionals.length > 1) throw usageError(`uncage activity takes at most one site.\n\n${ACTIVITY_HELP}`);
      const limit = values.limit === undefined ? DEFAULT_LIMIT : Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1) throw usageError('--limit must be a whole number of 1 or more.');
      // The audit log needs no secrets: the keychain is not opened.
      const home = resolveHome(d.env ?? process.env);
      let keys: string[];
      if (positionals[0] !== undefined) {
        const arg = positionals[0];
        const known = await listSites(home);
        let key: string;
        try {
          key = findSite(arg, known).siteKey;
        } catch (e) {
          // A disconnected site's log is gone with it; a key with a log left is still readable.
          if (!(await siteKeys(home)).includes(arg)) throw e;
          key = arg;
        }
        keys = [key];
      } else keys = await siteKeys(home);
      const entries = (await auditEntries(home, keys)).slice(-limit);
      if (values.json) {
        for (const e of entries) io.out(JSON.stringify(e));
        return EXIT.ok;
      }
      if (entries.length === 0) {
        io.out('No activity yet.');
        return EXIT.ok;
      }
      const rows = [['AT', 'SITE', 'ACTION', 'DECISION', 'RUN'], ...entries.map((e) => [e.at, e.site, e.action, e.decision, e.runId ?? '-'].map(plainText))];
      const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
      io.out(rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join('  ')).join('\n'));
      return EXIT.ok;
    },
  };
}
