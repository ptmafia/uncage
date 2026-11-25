import { parseArgs } from 'node:util';
import { agentLockHolder, listSites, type CredentialBroker, type RuntimeSource } from '@uncage/agent';
import {
  acpEntryId,
  bundledRegistry,
  configuredIds,
  createWhich,
  customRuntimeId,
  discoverAgents,
  downloadCommand,
  hostPlatform,
  isRuntimeId,
  loadRegistry,
  localCommand,
  PRESET_REGISTRY_IDS,
  refreshRegistry,
  registryRuntimeId,
  splitCommandLine,
  type AcpPlatform,
  type AcpRegistry,
  type DiscoveredAgent,
  type Which,
} from '../acp-registry.js';
import { ACP_PRESET_IDS, loadConfig, saveConfig, type AcpConfigEntry, type CliConfig } from '../config.js';
import { resolveHome } from '../context.js';
import { CliError, EXIT, errorMessage, usageError, type Io } from '../output.js';
import { probeRuntimes, siteAvailability, whyText, type RuntimeRow, type SiteRuntime } from '../runtime-status.js';
import { resolveFromCli } from '../runtimes.js';
import { plainText } from '../text.js';
import { sandboxOf, terminalOf, type CommandDeps } from './shared.js';
import type { Command } from './types.js';

export const RUNTIMES_HELP = `uncage runtimes - the AI agents this computer offers to websites

Usage:
  uncage runtimes [list] [--json] [--all] [--refresh]
  uncage runtimes add <id> [--yes]
  uncage runtimes add --command "<command line>" [--id acp-<name>] [--name "<name>"] [--yes]
  uncage runtimes remove <id>

  list     Each runtime with its version and whether it is available (if not: why, and what to do).
           With connected sites, also whether each runtime can run for each site inside this
           computer's sandbox. Then the ACP agents installed here that are not added yet.
  add      Offers another agent to websites. <id> is an ACP preset (gemini, opencode, acp-claude),
           an agent of the ACP registry (see "list --all"), or claude / codex to offer Claude Code
           or Codex again after "remove". --command adds any ACP agent by its command line (run
           without a shell). Shows exactly what will run and asks you first; --yes agrees without
           asking (required without a terminal).
  remove   Stops offering a runtime (claude and codex are switched off, ACP agents removed).

Settings live in ~/.uncage/config.json (runtimes). The running agent picks changes up when it restarts.

Options:
  --json        list: print JSON.
  --all         list: every agent of the ACP registry, not only the ones installed here.
  --refresh     list: download the latest ACP registry first (otherwise the downloaded or bundled copy).
  --command     add: the agent's command line.
  --id          add --command: its runtime id (default acp-<command name>).
  --name        add --command: the name websites show (default the command name).
  --yes         add: agree without being asked.
  -h, --help    Show this help.`;

/** What `uncage runtimes` takes from its surroundings besides the site commands' (tests replace them). */
export type RuntimesDeps = CommandDeps & {
  /** The runtimes to probe (default: `runtimeSources` of the config). */
  sources?: (config: CliConfig, home: string) => RuntimeSource[];
  /** Credential brokers of the per-site check (default the agent's: the Claude Code keychain login on macOS). */
  brokers?: CredentialBroker[];
  /** PATH lookups (default `env.PATH`). */
  which?: Which;
  /** The ACP registry platform (default this computer's). */
  acpPlatform?: AcpPlatform | null;
  /** `@uncage/runtime-acp`'s presets (default: imported from it). */
  presets?: () => Promise<readonly PresetInfo[]>;
};

/** The parts of an `@uncage/runtime-acp` preset that `add` shows. */
export type PresetInfo = { id: string; displayName: string; command: string[]; installHint: string };

async function defaultPresets(): Promise<readonly PresetInfo[]> {
  const mod = (await import(resolveFromCli('@uncage/runtime-acp'))) as { ACP_PRESETS: readonly PresetInfo[] };
  return mod.ACP_PRESETS;
}

const STATUS_LABEL: Record<DiscoveredAgent['status'], string> = {
  added: 'added',
  installed: 'installed here',
  download: 'downloads with npx/uvx',
  not_installed: 'not installed',
  unsupported: 'not for this computer',
};

function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join('  ').trimEnd());
}

const homeOf = (d: CommandDeps): string => resolveHome(d.env ?? process.env);
const whichOf = (d: RuntimesDeps): Which => d.which ?? createWhich(d.env ?? process.env, d.platform ?? process.platform);

async function list(d: RuntimesDeps, io: Io, o: { json: boolean; all: boolean; refresh: boolean }): Promise<number> {
  const home = homeOf(d);
  const config = await loadConfig(home);
  let registry: AcpRegistry;
  let refreshNote: string | null = null;
  if (o.refresh) {
    try {
      registry = await refreshRegistry({ home, fetch: d.fetch ?? fetch });
    } catch (e) {
      registry = await loadRegistry(home);
      refreshNote = `The ACP registry could not be refreshed (${errorMessage(e)}); showing the ${registry.source === 'cache' ? 'downloaded' : 'bundled'} copy.`;
    }
  } else registry = await loadRegistry(home);

  const [probed, sites, discovered] = await Promise.all([
    probeRuntimes({ config, home, ...(d.sources && { sources: d.sources(config, home) }), ...(d.env && { env: d.env }), ...(d.platform && { platform: d.platform }) }),
    listSites(home),
    discoverAgents({ registry, config, which: whichOf(d), ...(d.acpPlatform !== undefined && { platform: d.acpPlatform }) }),
  ]);
  const sandbox = sites.length > 0 ? await sandboxOf(d) : null;
  const perSite =
    sandbox !== null && probed.metas.size > 0
      ? await siteAvailability({
          home,
          sites: sites.map((s) => s.siteKey),
          metas: probed.metas,
          sandbox,
          ...(d.env && { env: d.env }),
          ...(d.brokers && { brokers: d.brokers }),
          ...(d.platform && { platform: d.platform }),
        })
      : [];

  if (o.json) {
    io.out(
      JSON.stringify(
        {
          runtimes: probed.rows,
          ...(sandbox !== null && { sandbox, sites: perSite }),
          registry: { version: registry.version, source: registry.source, fetchedAt: registry.fetchedAt, agents: discovered },
        },
        null,
        2,
      ),
    );
    return EXIT.ok;
  }

  if (refreshNote) io.err(refreshNote);
  if (probed.rows.length === 0) io.out('No runtimes are configured. Add one with: uncage runtimes add <id>');
  else {
    const status = (r: RuntimeRow) => (r.available ? (r.login === 'missing' ? 'available (sign-in needed)' : 'available') : 'unavailable');
    for (const line of table([
      ['ID', 'NAME', 'VERSION', 'STATUS'],
      ...probed.rows.map((r) => [r.id, plainText(r.displayName ?? r.id), plainText(r.version ?? '-'), status(r)]),
    ])) {
      io.out(line);
    }
    for (const r of probed.rows.filter((x) => !x.available || x.hint)) io.out(`  ${r.id}: ${plainText(whyText(r.available ? { reason: 'available', ...(r.hint && { hint: r.hint }) } : r))}`);
  }

  if (perSite.length > 0) {
    io.out('');
    io.out(`On each connected site (sandbox: ${sandbox}):`);
    const rows = perSite.flatMap((s) => s.runtimes.map((r: SiteRuntime) => [`  ${s.site}`, r.id, r.available ? 'available' : `unavailable: ${plainText(whyText(r))}`]));
    for (const line of table([['  SITE', 'RUNTIME', 'STATUS'], ...rows])) io.out(line);
  }

  const notAdded = discovered.filter((a) => a.status !== 'added');
  const shown = o.all ? notAdded : notAdded.filter((a) => a.status === 'installed');
  const from = registry.source === 'cache' ? `downloaded ${registry.fetchedAt.slice(0, 10)}` : `bundled, ${registry.fetchedAt.slice(0, 10)}`;
  if (shown.length > 0) {
    io.out('');
    io.out(o.all ? `ACP registry agents not added (registry ${from}):` : 'ACP agents installed here, not added (uncage runtimes add <id>):');
    for (const line of table(
      shown.map((a) => [
        `  ${a.registryId}`,
        plainText(`${a.name} ${a.version}`),
        a.status === 'installed' ? plainText(a.command!.join(' ')) : STATUS_LABEL[a.status],
      ]),
    )) {
      io.out(line);
    }
  }
  const hidden = notAdded.length - shown.length;
  if (hidden > 0) io.out(`\n${hidden} more agent${hidden === 1 ? '' : 's'} in the ACP registry (${from}): uncage runtimes list --all`);
  return EXIT.ok;
}

/** What `add` would store and show. */
type AddPlan = {
  runtimeId: string;
  name: string;
  /** Lines shown before asking. */
  shows: string[];
  apply(config: CliConfig): CliConfig;
};

const withAcp = (c: CliConfig, entry: AcpConfigEntry): CliConfig => ({ ...c, runtimes: { ...c.runtimes, acp: [...c.runtimes.acp, entry] } });

function quoteArg(a: string): string {
  return /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}
const commandText = (argv: string[]): string => plainText(argv.map(quoteArg).join(' '));
const envText = (env: Record<string, string> | undefined): string[] =>
  env && Object.keys(env).length > 0 ? [`  with environment: ${plainText(Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' '))}`] : [];

async function runLine(which: Which, argv: string[], installHint?: string): Promise<string[]> {
  const found = await which(argv[0]!);
  if (found) return [`  ${commandText([found, ...argv.slice(1)])}`];
  return [`  ${commandText(argv)}`, `  (${argv[0]} is not on PATH yet${installHint ? `; install it with: ${installHint}` : ''}; it runs once it is.)`];
}

async function planAdd(d: RuntimesDeps, config: CliConfig, registry: AcpRegistry, spec: string | undefined, o: { command?: string; id?: string; name?: string }): Promise<AddPlan> {
  const which = whichOf(d);
  const taken = configuredIds(config);
  const refuseTaken = (id: string) => {
    if (taken.has(id)) throw new CliError('runtime_exists', `${id} is already offered. See: uncage runtimes`);
  };

  if (o.command !== undefined) {
    if (spec !== undefined) throw usageError('Give either an id or --command, not both.');
    let argv: string[];
    try {
      argv = splitCommandLine(o.command);
    } catch (e) {
      throw usageError(errorMessage(e));
    }
    if (argv.length === 0) throw usageError('--command is empty.');
    const id = o.id ?? customRuntimeId(argv[0]!);
    if (id === null || !isRuntimeId(id)) throw usageError(`--id must be acp-<name> (lowercase letters, digits and dashes, at most 32 characters after "acp-")${o.id === undefined ? '; the command name does not make one, give --id' : ''}.`);
    refuseTaken(id);
    const name = o.name ?? argv[0]!.split(/[\\/]/).pop()!;
    if (name.length === 0 || name.length > 100 || /\p{Cc}/u.test(name)) throw usageError('--name must be 1 to 100 characters without control characters.');
    return {
      runtimeId: id,
      name,
      shows: [`Uncage will run this ACP agent, ${name} (${id}), whenever a website you connected starts a run with it:`, ...(await runLine(which, argv))],
      apply: (c) => withAcp(c, { id, displayName: name, command: argv }),
    };
  }
  if (o.id !== undefined || o.name !== undefined) throw usageError('--id and --name go with --command.');
  if (spec === undefined) throw usageError(`Which runtime? uncage runtimes add <id>\n\n${RUNTIMES_HELP}`);
  const name = spec.trim().toLowerCase();

  // Claude Code and Codex, switched off by `remove`.
  if (name === 'claude' || name === 'codex') {
    if (config.runtimes[name].enabled) throw new CliError('runtime_exists', `${name} is already offered. See: uncage runtimes`);
    const label = name === 'claude' ? 'Claude Code' : 'Codex';
    return {
      runtimeId: name,
      name: label,
      shows: [`Uncage will offer ${label} (${name}) to the websites you connected again, running the "${name}" found on PATH.`],
      apply: (c) => ({ ...c, runtimes: { ...c.runtimes, [name]: { enabled: true } } }),
    };
  }

  // A preset: by its id (gemini), runtime id (acp-claude) or registry id (claude-acp).
  const preset = ACP_PRESET_IDS.find(
    (p) => (p !== 'claude' && name === p) || name === `acp-${p}` || name === PRESET_REGISTRY_IDS[p],
  );
  if (preset) {
    refuseTaken(`acp-${preset}`);
    const info = (await (d.presets ?? defaultPresets)()).find((p) => p.id === preset);
    if (!info) throw new CliError('runtime_unknown', `The ACP preset ${preset} is not known to the installed @uncage/runtime-acp.`);
    return {
      runtimeId: `acp-${preset}`,
      name: info.displayName,
      shows: [`Uncage will run ${info.displayName} (acp-${preset}) whenever a website you connected starts a run with it:`, ...(await runLine(which, info.command, info.installHint))],
      apply: (c) => withAcp(c, { preset }),
    };
  }

  // An agent of the ACP registry.
  const agent = registry.agents.find((a) => a.id === name || registryRuntimeId(a.id) === name);
  if (!agent) throw new CliError('runtime_unknown', `Unknown runtime "${spec}". See the agents you can add with: uncage runtimes list --all`);
  const runtimeId = registryRuntimeId(agent.id);
  if (runtimeId === null) throw new CliError('runtime_unknown', `${agent.name} ("${agent.id}") cannot be used as a runtime id here.`);
  refuseTaken(runtimeId);
  const platform = d.acpPlatform === undefined ? hostPlatform(d.platform) : d.acpPlatform;
  const local = localCommand(agent, platform);
  const found = local ? await which(local.cmd) : null;
  if (local && found) {
    const argv = [found, ...local.args];
    return {
      runtimeId,
      name: agent.name,
      shows: [`Uncage will run ${plainText(agent.name)} ${agent.version} (${runtimeId}) whenever a website you connected starts a run with it:`, `  ${commandText(argv)}`, ...envText(local.env)],
      apply: (c) => withAcp(c, { id: runtimeId, displayName: agent.name, command: argv, ...(Object.keys(local.env).length > 0 && { env: local.env }) }),
    };
  }
  const download = downloadCommand(agent);
  if (download) {
    const from = download.runner === 'npx' ? 'npm' : 'PyPI';
    return {
      runtimeId,
      name: agent.name,
      shows: [
        `Uncage will download ${download.package} from ${from} and run it, whenever a website you connected starts a run with ${plainText(agent.name)} (${runtimeId}):`,
        `  ${commandText(download.command)}`,
        ...envText(download.env),
        `This downloads and runs code from ${from} on this computer (inside the sandbox).`,
      ],
      apply: (c) =>
        withAcp(c, { id: runtimeId, displayName: agent.name, command: download.command, ...(Object.keys(download.env).length > 0 && { env: download.env }) }),
    };
  }
  const where = agent.website ?? agent.repository;
  throw new CliError(
    'runtime_not_installed',
    local
      ? `${agent.name} is not installed here. Install it${where ? ` (${where})` : ''} so that "${local.cmd}" is on PATH, then run: uncage runtimes add ${agent.id}`
      : `${agent.name} has no build for this computer.`,
  );
}

async function restartNote(home: string): Promise<string> {
  return (await agentLockHolder(home)) !== null
    ? 'The running agent offers the change after a restart: uncage service restart (or stop and start "uncage agent").'
    : 'The agent offers it the next time it starts: uncage agent';
}

async function add(d: RuntimesDeps, io: Io, spec: string | undefined, o: { command?: string; id?: string; name?: string; yes: boolean }): Promise<number> {
  const home = homeOf(d);
  const config = await loadConfig(home);
  const registry = await loadRegistry(home).catch(() => bundledRegistry());
  const plan = await planAdd(d, config, registry, spec, o);
  for (const line of plan.shows) io.out(line);
  if (!o.yes) {
    const term = terminalOf(d);
    if (!term.stdinIsTTY) throw usageError(`Nothing was added. Without a terminal, add --yes to agree: uncage runtimes add ${spec ?? '--command …'} --yes`);
    const answer = await term.ask(`Add ${plan.name}? [y/N] `);
    if (!/^(y|yes)$/i.test(answer.trim())) {
      io.err('Nothing was added.');
      return EXIT.error;
    }
  }
  // Read again: another command may have changed the file while the question was open.
  const current = await loadConfig(home);
  if (configuredIds(current).has(plan.runtimeId)) throw new CliError('runtime_exists', `${plan.runtimeId} is already offered. See: uncage runtimes`);
  await saveConfig(home, plan.apply(current));
  io.out(`Added ${plainText(plan.name)} (${plan.runtimeId}). ${await restartNote(home)}`);
  return EXIT.ok;
}

async function remove(d: RuntimesDeps, io: Io, id: string): Promise<number> {
  const home = homeOf(d);
  const config = await loadConfig(home);
  const name = id.trim().toLowerCase();
  const r = config.runtimes;
  let next: CliConfig | null = null;
  let removed = name;
  if ((name === 'claude' || name === 'codex') && r[name].enabled) {
    next = { ...config, runtimes: { ...r, [name]: { enabled: false } } };
  } else {
    // Bare `claude` always means native Claude Code (as in `add`), never the ACP preset.
    const matches = (e: AcpConfigEntry) => {
      const rid = acpEntryId(e);
      return rid === name || ('preset' in e && ((name === e.preset && name !== 'claude') || name === PRESET_REGISTRY_IDS[e.preset])) || (!('preset' in e) && registryRuntimeId(name) === rid);
    };
    const acp = r.acp.find(matches);
    if (acp) {
      removed = acpEntryId(acp);
      next = { ...config, runtimes: { ...r, acp: r.acp.filter((e) => e !== acp) } };
    } else if (r.extra.some((e) => e.id === id)) {
      removed = id;
      next = { ...config, runtimes: { ...r, extra: r.extra.filter((e) => e.id !== id) } };
    }
  }
  if (next === null) throw new CliError('runtime_unknown', `${id} is not offered by this computer. See: uncage runtimes`);
  await saveConfig(home, next);
  io.out(`Removed ${removed}. ${await restartNote(home)}`);
  return EXIT.ok;
}

export function runtimesCommand(d: RuntimesDeps = {}): Command {
  return {
    name: 'runtimes',
    summary: 'List, add and remove the AI agents this computer offers to websites.',
    help: RUNTIMES_HELP,
    async run(argv: string[], io: Io) {
      let parsed;
      try {
        parsed = parseArgs({
          args: argv,
          options: {
            json: { type: 'boolean' },
            all: { type: 'boolean' },
            refresh: { type: 'boolean' },
            command: { type: 'string' },
            id: { type: 'string' },
            name: { type: 'string' },
            yes: { type: 'boolean', short: 'y' },
            help: { type: 'boolean', short: 'h' },
          },
          allowPositionals: true,
          strict: true,
        });
      } catch (e) {
        throw usageError(`${errorMessage(e)}\n\n${RUNTIMES_HELP}`);
      }
      const { values: v, positionals } = parsed;
      if (v.help) {
        io.out(RUNTIMES_HELP);
        return EXIT.ok;
      }
      const [sub = 'list', ...rest] = positionals;
      const listOnly = v.json || v.all || v.refresh;
      const addOnly = v.command !== undefined || v.id !== undefined || v.name !== undefined || v.yes;
      switch (sub) {
        case 'list':
          if (rest.length > 0 || addOnly) throw usageError(`uncage runtimes list takes only --json, --all and --refresh.\n\n${RUNTIMES_HELP}`);
          return list(d, io, { json: v.json === true, all: v.all === true, refresh: v.refresh === true });
        case 'add':
          if (rest.length > 1 || listOnly) throw usageError(`Usage: uncage runtimes add <id> [--yes], or: uncage runtimes add --command "<command line>" [--id acp-<name>] [--name <name>] [--yes]`);
          return add(d, io, rest[0], {
            ...(v.command !== undefined && { command: v.command }),
            ...(v.id !== undefined && { id: v.id }),
            ...(v.name !== undefined && { name: v.name }),
            yes: v.yes === true,
          });
        case 'remove':
          if (rest.length !== 1 || listOnly || addOnly) throw usageError('Usage: uncage runtimes remove <id>');
          return remove(d, io, rest[0]!);
        default:
          throw usageError(`Unknown subcommand "${sub}".\n\n${RUNTIMES_HELP}`);
      }
    },
  };
}
