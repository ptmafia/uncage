import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { agentDir } from '@uncage/agent';
import { findCommand } from '@uncage/protocol/node';
import { z } from 'zod';
import snapshot from './acp-registry-snapshot.json' with { type: 'json' };
import type { AcpConfigEntry, CliConfig } from './config.js';
import { ACP_PRESET_IDS } from './config.js';

/**
 * The official ACP Registry (https://github.com/agentclientprotocol/registry, FORMAT.md), ported from
 * 0.4 (`@uncage/runtime-acp` registry/discover): `{ version, agents: [{ id, name, version,
 * description?, website?, repository?, distribution: { binary?: { <platform>: { cmd, args?, env? } },
 * npx?: { package, args?, env? }, uvx?: { package, args?, env? } } }] }`.
 *
 * In 1.0 nothing found in the registry runs by itself: an agent runs only once the person added it
 * with `uncage runtimes add` (which shows the exact command and asks), stored in `runtimes.acp`.
 * The registry tells `uncage runtimes` which ACP agents are installed here and how to run them.
 */
export const ACP_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

export const ACP_PLATFORMS = [
  'darwin-aarch64',
  'darwin-x86_64',
  'linux-aarch64',
  'linux-aarch64-musl',
  'linux-x86_64',
  'linux-x86_64-musl',
  'windows-aarch64',
  'windows-x86_64',
] as const;
export type AcpPlatform = (typeof ACP_PLATFORMS)[number];

export type AcpRegistryCommand = { cmd: string; args: string[]; env: Record<string, string> };
export type AcpRegistryPackage = { package: string; args: string[]; env: Record<string, string> };
export type AcpRegistryAgent = {
  id: string;
  name: string;
  version: string;
  description?: string;
  website?: string;
  repository?: string;
  distribution: { binary?: Partial<Record<AcpPlatform, AcpRegistryCommand>>; npx?: AcpRegistryPackage; uvx?: AcpRegistryPackage };
};
export type AcpRegistry = {
  version: string;
  /** When the registry was downloaded (ISO). */
  fetchedAt: string;
  /** `bundled`: the snapshot shipped with the CLI; `cache`: `uncage runtimes --refresh` downloaded it here. */
  source: 'bundled' | 'cache';
  agents: AcpRegistryAgent[];
};

/** Registry ids end up in runtime ids and file names. */
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** `./bin/agent`, `agent.exe`, `.\\pkg\\agent.exe`: relative, no `..`, no spaces or shell syntax. */
const CMD = /^(?:\.[\\/])?(?:[\w.+-]+[\\/])*[\w.-]+$/;
/** npm (`@scope/name@1.2.3`) and PyPI (`name==1.2.3`, `name[extra]`) specs; never option-like. */
const PACKAGE = /^(?:@[a-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*(?:\[[\w,.-]+\])?(?:(?:@|==|>=|<=|~=)[\w.+-]+)?$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** C0/C1 control characters (terminal escapes): never in text shown to the person. */
const CONTROL = /\p{Cc}/u;

/**
 * A registry binary must be the agent itself: interpreters, shells and package runners would let a
 * registry entry run arbitrary code (`node -e …`, `sh -c …`, `npx <anything>`).
 */
const REFUSED_COMMANDS = new Set([
  'node', 'nodejs', 'bun', 'deno', 'ruby', 'perl', 'php', 'lua', 'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh',
  'env', 'cmd', 'powershell', 'pwsh', 'wscript', 'cscript', 'npx', 'uvx', 'bunx', 'pnpm', 'pnpx', 'npm', 'yarn', 'uv', 'pip', 'pipx',
  'osascript', 'sudo', 'doas', 'xargs', 'exec', 'nohup', 'open', 'start', 'pythonw', 'awk', 'gawk', 'find', 'ssh', 'git',
  'mshta', 'rundll32', 'regsvr32', 'wsl', 'bash.exe',
]);
const isRefusedCommand = (name: string): boolean => REFUSED_COMMANDS.has(name.toLowerCase()) || /^python[\d.]*$/i.test(name);
/** Env vars that change how a process loads code or finds programs. */
const isSensitiveEnv = (name: string): boolean =>
  /^(LD_|DYLD_|PYTHON|NPM_CONFIG_|UV_|PIP_)/i.test(name) ||
  /_PRELOAD$/i.test(name) ||
  ['NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'PATH', 'HOME', 'PATHEXT', 'COMSPEC', 'BASH_ENV', 'ENV', 'SYSTEMROOT'].includes(name.toUpperCase());

const optionalText = (max: number) =>
  z
    .string()
    .refine((s) => !CONTROL.test(s))
    .transform((s) => s.slice(0, max))
    .optional()
    .catch(undefined);
const optionalUrl = z
  .string()
  .url()
  .max(500)
  .refine((u) => u.startsWith('https://'))
  .optional()
  .catch(undefined);
const Env = z
  .record(
    z
      .string()
      .regex(ENV_NAME)
      .refine((n) => !isSensitiveEnv(n), { message: 'sensitive environment variable' }),
    z.string().max(4096).refine((v) => !CONTROL.test(v), { message: 'control characters' }),
  )
  .default({});
const Args = z.array(z.string().max(1000).refine((a) => !CONTROL.test(a), { message: 'control characters' })).max(50).default([]);

/** `./opencode`, `.\\goose-package\\goose.exe`, `gemini.cmd` → `opencode`, `goose`, `gemini`. */
export function commandName(cmd: string): string {
  const last = cmd.split(/[\\/]/).pop() ?? cmd;
  return last.replace(/\.(exe|cmd|bat|com)$/i, '');
}

const BinaryTarget = z.object({
  cmd: z
    .string()
    .regex(CMD)
    .refine((c) => !c.split(/[\\/]/).includes('..'), { message: 'must not contain ".."' })
    .transform(commandName)
    .refine((c) => !isRefusedCommand(c), { message: 'interpreters, shells and package runners are refused' }),
  args: Args,
  env: Env,
});
const Package = z.object({ package: z.string().regex(PACKAGE).max(200), args: Args, env: Env });

const EntrySchema = z.object({
  id: z.string().regex(ID),
  name: z
    .string()
    .min(1)
    .max(100)
    .refine((n) => !CONTROL.test(n), { message: 'control characters' }),
  version: z.string().regex(/^[\w.+-]{1,64}$/),
  description: optionalText(300),
  website: optionalUrl,
  repository: optionalUrl,
  distribution: z
    .object({
      binary: z.record(z.string(), BinaryTarget).optional(),
      npx: Package.optional(),
      uvx: Package.optional(),
    })
    .refine((d) => d.binary !== undefined || d.npx !== undefined || d.uvx !== undefined, { message: 'no supported distribution' }),
});

const RegistrySchema = z.object({ version: z.string().max(64).default('unknown'), agents: z.array(z.unknown()).max(1000) });

function toAgent(e: z.infer<typeof EntrySchema>): AcpRegistryAgent {
  const binary: Partial<Record<AcpPlatform, AcpRegistryCommand>> = {};
  for (const p of ACP_PLATFORMS) {
    const t = e.distribution.binary?.[p];
    if (t) binary[p] = t;
  }
  return {
    id: e.id,
    name: e.name,
    version: e.version,
    ...(e.description && { description: e.description }),
    ...(e.website && { website: e.website }),
    ...(e.repository && { repository: e.repository }),
    distribution: {
      ...(Object.keys(binary).length > 0 && { binary }),
      ...(e.distribution.npx && { npx: e.distribution.npx }),
      ...(e.distribution.uvx && { uvx: e.distribution.uvx }),
    },
  };
}

/**
 * Validates a registry document. Entries that fail validation (or repeat an id) are skipped and
 * listed in `skipped`; a document that is not a registry at all throws.
 */
export function parseRegistry(raw: unknown): { version: string; agents: AcpRegistryAgent[]; skipped: string[] } {
  const doc = RegistrySchema.parse(raw);
  const agents: AcpRegistryAgent[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const item of doc.agents) {
    const e = EntrySchema.safeParse(item);
    if (!e.success || seen.has(e.data.id)) {
      const id = (item as { id?: unknown } | null)?.id;
      skipped.push(typeof id === 'string' ? id.replace(/\p{Cc}/gu, '').slice(0, 64) : '(no id)');
      continue;
    }
    seen.add(e.data.id);
    agents.push(toAgent(e.data));
  }
  return { version: doc.version, agents, skipped };
}

function parseSnapshot(raw: unknown, source: AcpRegistry['source']): AcpRegistry {
  const fetchedAt = z.string().datetime().parse((raw as { fetchedAt?: unknown } | null)?.fetchedAt);
  const { version, agents } = parseRegistry(raw);
  return { version, fetchedAt, source, agents };
}

let bundled: AcpRegistry | undefined;
/** The registry snapshot shipped with the CLI. */
export function bundledRegistry(): AcpRegistry {
  bundled ??= parseSnapshot(snapshot, 'bundled');
  return structuredClone(bundled);
}

/** Where `uncage runtimes --refresh` keeps the downloaded registry: `~/.uncage/acp/`. */
export const acpCacheDir = (home: string): string => join(agentDir(home), 'acp');
export const registryCachePath = (home: string): string => join(acpCacheDir(home), 'registry.json');

/** The refreshed copy when valid, else the bundled snapshot. Never touches the network. */
export async function loadRegistry(home: string): Promise<AcpRegistry> {
  try {
    return parseSnapshot(JSON.parse(await readFile(registryCachePath(home), 'utf8')), 'cache');
  } catch {
    return bundledRegistry();
  }
}

const MAX_REGISTRY_BYTES = 4 * 1024 * 1024;

const isHttps = (u: string): boolean => {
  try {
    return new URL(u).protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * GETs an https URL and reads at most `max` bytes (streamed; aborted as soon as it grows past the
 * cap). A redirect to anything but https is refused. Undefined on any failure.
 */
export async function fetchCapped(url: string, fetchFn: typeof fetch, max: number, timeoutMs: number): Promise<Uint8Array | undefined> {
  if (!isHttps(url)) return undefined;
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]);
  try {
    const res = await fetchFn(url, { signal });
    if (!res.ok || (res.url && !isHttps(res.url)) || Number(res.headers.get('content-length') ?? '0') > max || !res.body) {
      abort.abort();
      return undefined;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        abort.abort();
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch {
    abort.abort();
    return undefined;
  }
}

/**
 * Downloads the registry (`uncage runtimes --refresh`) into `~/.uncage/acp/registry.json` (0600).
 * Nothing downloaded is executed. Throws when it cannot be fetched or is not a registry.
 */
export async function refreshRegistry(o: { home: string; fetch: typeof fetch; url?: string; timeoutMs?: number; now?: () => Date }): Promise<AcpRegistry & { skipped: string[] }> {
  const url = o.url ?? ACP_REGISTRY_URL;
  const body = await fetchCapped(url, o.fetch, MAX_REGISTRY_BYTES, o.timeoutMs ?? 15_000);
  if (!body) throw new Error(`Could not download the ACP registry from ${url} (unreachable, not https, or larger than 4 MiB).`);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new Error(`${url} did not answer with JSON.`);
  }
  const { version, agents, skipped } = parseRegistry(raw);
  const stored = { version, fetchedAt: (o.now?.() ?? new Date()).toISOString(), agents };
  const dir = acpCacheDir(o.home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = registryCachePath(o.home);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
  await rename(tmp, path);
  return { ...stored, source: 'cache', skipped };
}

/** The registry platform key of this computer, or null when the registry has none for it. */
export function hostPlatform(platform: NodeJS.Platform = process.platform, arch: string = process.arch): AcpPlatform | null {
  const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : null;
  if (!cpu) return null;
  if (platform === 'darwin') return `darwin-${cpu}`;
  if (platform === 'win32') return `windows-${cpu}`;
  if (platform === 'linux') {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
    return report?.header && !report.header.glibcVersionRuntime ? `linux-${cpu}-musl` : `linux-${cpu}`;
  }
  return null;
}

/** `@scope/name@1.2.3` → `@scope/name`; `name==1.2` / `name[extra]` → `name`. */
export const packageName = (spec: string): string =>
  spec.replace(/^(@[^/]+\/[^@]+|[^@]+)@.*$/, '$1').replace(/(\[.*\])?((==|>=|<=|~=).*)?$/, '');

/** Bins of npm packages in the registry, so an installed copy runs without npx. */
const KNOWN_NPM_BINS: Record<string, string> = {
  '@agentclientprotocol/claude-agent-acp': 'claude-agent-acp',
  '@agentclientprotocol/codex-acp': 'codex-acp',
  '@google/gemini-cli': 'gemini',
  '@kilocode/cli': 'kilo',
  '@qwen-code/qwen-code': 'qwen',
  '@github/copilot': 'copilot',
};

/** The registry entries of `@uncage/runtime-acp`'s presets (`ACP_PRESETS`). */
export const PRESET_REGISTRY_IDS: Record<(typeof ACP_PRESET_IDS)[number], string> = { claude: 'claude-acp', gemini: 'gemini', opencode: 'opencode' };

/** The runtime ids of `@uncage/runtime-acp` (`ACP_ID_PATTERN`), which config custom ids must also match. */
const RUNTIME_ID = /^acp-[a-z][a-z0-9-]{0,31}$/;

/** The runtime id a registry entry gets: a preset's (`acp-gemini`), else `acp-<id>`; null when no valid id. */
export function registryRuntimeId(registryId: string): string | null {
  const preset = ACP_PRESET_IDS.find((p) => PRESET_REGISTRY_IDS[p] === registryId);
  if (preset) return `acp-${preset}`;
  const id = `acp-${registryId.toLowerCase().replace(/[._]+/g, '-').replace(/-+$/, '')}`;
  return RUNTIME_ID.test(id) ? id : null;
}

/** A command that runs the agent from what is installed on this computer (no download). */
export function localCommand(a: AcpRegistryAgent, platform: AcpPlatform | null): AcpRegistryCommand | undefined {
  const bin = platform ? a.distribution.binary?.[platform] : undefined;
  if (bin) return bin;
  const npx = a.distribution.npx;
  const npmBin = npx ? KNOWN_NPM_BINS[packageName(npx.package)] : undefined;
  return npx && npmBin ? { cmd: npmBin, args: npx.args, env: npx.env } : undefined;
}

/** The command that downloads and runs the agent (npx/uvx); only after the person agreed. */
export function downloadCommand(a: AcpRegistryAgent): { runner: 'npx' | 'uvx'; package: string; command: string[]; env: Record<string, string> } | undefined {
  const { npx, uvx } = a.distribution;
  if (npx) return { runner: 'npx', package: npx.package, command: ['npx', '-y', npx.package, ...npx.args], env: npx.env };
  if (uvx) return { runner: 'uvx', package: uvx.package, command: ['uvx', uvx.package, ...uvx.args], env: uvx.env };
  return undefined;
}

/** Resolves a command on PATH (absolute path or null). */
export type Which = (cmd: string) => Promise<string | null>;
export const createWhich =
  (env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Which =>
  (cmd) =>
    findCommand(cmd, { env, platform }).catch(() => null);

/** The runtime ids `config` offers (`claude`, `codex`, `acp-…`, extra ids). */
export function configuredIds(config: CliConfig): Set<string> {
  const r = config.runtimes;
  return new Set([
    ...(r.claude.enabled ? ['claude'] : []),
    ...(r.codex.enabled ? ['codex'] : []),
    ...r.acp.map(acpEntryId),
    ...r.extra.map((e) => e.id),
  ]);
}

export const acpEntryId = (e: AcpConfigEntry): string => ('preset' in e ? `acp-${e.preset}` : e.id);

export type DiscoveredAgent = {
  registryId: string;
  runtimeId: string | null;
  name: string;
  version: string;
  /**
   * - `added`: in `runtimes.acp` (or its runtime id is taken);
   * - `installed`: its command is on PATH here, not added (`uncage runtimes add <id>`);
   * - `download`: runs through npx/uvx (downloads code), not added;
   * - `not_installed`: has a build for this computer that is not on PATH;
   * - `unsupported`: no build for this computer, or no usable runtime id.
   */
  status: 'added' | 'installed' | 'download' | 'not_installed' | 'unsupported';
  /** The installed command (absolute path first) for `installed`. */
  command?: string[];
  hint?: string;
};

/**
 * Which registry agents are installed on this computer (a binary for this OS/CPU or a known npm bin
 * on PATH) and which are already added. Nothing is started (no handshake): an agent runs only after
 * `uncage runtimes add`.
 */
export async function discoverAgents(o: { registry: AcpRegistry; config: CliConfig; which: Which; platform?: AcpPlatform | null }): Promise<DiscoveredAgent[]> {
  const platform = o.platform === undefined ? hostPlatform() : o.platform;
  const taken = configuredIds(o.config);
  // The commands already offered (a preset runs its registry entry's command): another registry entry
  // running the same one (`opencode` and `opencode-v2`) counts as added.
  const commandKey = (cmd: string, args: string[]) => JSON.stringify([commandName(basename(cmd)), ...args]);
  const takenCommands = new Map<string, string>();
  for (const e of o.config.runtimes.acp) {
    if ('preset' in e) {
      const a = o.registry.agents.find((x) => x.id === PRESET_REGISTRY_IDS[e.preset]);
      const l = a && localCommand(a, platform);
      if (l) takenCommands.set(commandKey(l.cmd, l.args), acpEntryId(e));
    } else takenCommands.set(commandKey(e.command[0]!, e.command.slice(1)), e.id);
  }
  return Promise.all(
    o.registry.agents.map(async (a): Promise<DiscoveredAgent> => {
      const runtimeId = registryRuntimeId(a.id);
      const base = { registryId: a.id, runtimeId, name: a.name, version: a.version };
      if (runtimeId === null) return { ...base, status: 'unsupported' };
      if (taken.has(runtimeId)) return { ...base, status: 'added' };
      const local = localCommand(a, platform);
      const same = local && takenCommands.get(commandKey(local.cmd, local.args));
      if (same) return { ...base, status: 'added', hint: `runs the same command as ${same}` };
      const found = local ? await o.which(local.cmd) : null;
      if (local && found) return { ...base, status: 'installed', command: [found, ...local.args], hint: `uncage runtimes add ${a.id}` };
      if (downloadCommand(a)) return { ...base, status: 'download', hint: `uncage runtimes add ${a.id}` };
      if (local) {
        const where = a.website ?? a.repository;
        return { ...base, status: 'not_installed', hint: `Install ${a.name}${where ? ` (${where})` : ''} and put "${local.cmd}" on PATH.` };
      }
      return { ...base, status: 'unsupported' };
    }),
  );
}

/**
 * Splits a command line into argv without a shell: whitespace separates words, single and double
 * quotes group (no expansion of any kind), a backslash escapes the next character outside single
 * quotes. Shell operators are not interpreted, they are plain characters of an argument.
 */
export function splitCommandLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < line.length) {
      cur += line[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) throw new Error('The command has an unclosed quote.');
  if (has) out.push(cur);
  return out;
}

/** A runtime id for a custom command: `acp-<basename>` made valid, or null. */
export function customRuntimeId(command0: string): string | null {
  const id = `acp-${commandName(basename(command0)).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')}`;
  return RUNTIME_ID.test(id) ? id : null;
}

export const isRuntimeId = (id: string): boolean => RUNTIME_ID.test(id);
