import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AGENT_VERSION,
  agentLockHolder,
  describeSandbox,
  effectiveAllow,
  GrantStore,
  listSites,
  loadSigningKey,
  openSecretStore,
  SIGNING_KEY_ACCOUNT,
  type CredentialBroker,
  type GrantInvalidReason,
  type RuntimeSource,
  type SandboxKind,
  type SecretExec,
  type SecretStore,
  type SiteEntry,
} from '@uncage/agent';
import type { CapabilityManifest, RuntimeMeta } from '@uncage/protocol';
import { loadConfig, type CliConfig } from '../config.js';
import { resolveHome, testFileStoreRequested } from '../context.js';
import type { DaemonStatus } from '../daemon/agent-daemon.js';
import { controlClient } from '../daemon/control.js';
import { EXIT, errorMessage, usageError, type Io } from '../output.js';
import { probeRuntimes, whyText } from '../runtime-status.js';
import { plainText } from '../text.js';
import { CLI_VERSION, versionLine } from '../version.js';
import { NOT_ANSWERING, sandboxOf, type CommandDeps } from './shared.js';
import type { Command } from './types.js';

export const DOCTOR_HELP = `uncage doctor - check this computer's Uncage setup

Usage:
  uncage doctor [--sandbox] [--runtime <id>] [--json]

Checks Node, the CLI and agent versions, the secret store (the OS keychain; a file store is a
warning), the sandbox, each runtime, the agent and the background service, and each connected site
(reachable, permissions accepted, pending or invalid). Each line is "ok", "warn" or "fail"; the
command exits 1 when anything fails.

Options:
  --sandbox        Also print the rules a site's runs are confined by: the folders they may read and
                   write, read only, and never touch, and the network they reach (for each connected
                   site, or an example site when none is connected).
  --runtime <id>   --sandbox: the rules for this runtime (default the first available one).
  --json           Print JSON.
  -h, --help       Show this help.`;

export type CheckLevel = 'ok' | 'warn' | 'fail';
export type Check = { level: CheckLevel; name: string; message: string; hint?: string };

/** The rules of one site's runs, as `--sandbox` prints them. */
export type SandboxRules = {
  site: string;
  /** True for the example site shown when none is connected. */
  example: boolean;
  runtime: string;
  kind: SandboxKind;
  readWrite: string[];
  readOnly: string[];
  denied: string[];
  network: { mode: string; allow: string[] };
};

/** What `uncage doctor` takes from its surroundings besides the site commands' (tests replace them). */
export type DoctorDeps = CommandDeps & {
  /** The runtimes to probe (default: `runtimeSources` of the config). */
  sources?: (config: CliConfig, home: string) => RuntimeSource[];
  brokers?: CredentialBroker[];
  /** Runs the OS secret store's commands (default the agent's). */
  secretExec?: SecretExec;
  /** The Node running the CLI (default `process.version`). */
  nodeVersion?: string;
  /** Whether the background service is installed (default: its unit file exists). */
  serviceUnit?: () => Promise<{ installed: boolean; path: string } | null>;
  /** How long a site's reachability check waits (default 10 s). */
  reachTimeoutMs?: number;
};

/** The oldest Node the CLI supports (package.json `engines`). */
export const MIN_NODE = [22, 15, 0] as const;

const STORE_LABEL: Record<SecretStore['kind'], string> = {
  keychain: 'the macOS Keychain',
  'secret-service': 'the Secret Service keyring',
  'credential-manager': 'the Windows Credential Manager',
  file: 'the 0600 file store',
};

/** The sandbox kinds as people read them (the confirmation's labels for weak and Landlock). */
export const SANDBOX_LABEL: Record<SandboxKind, string> = {
  seatbelt: 'macOS Seatbelt: each site can only read and write its own folder',
  bwrap: 'bubblewrap: each site can only read and write its own folder',
  landlock: 'Landlock: each site can only read and write its own folder; network isolation is incomplete (TCP is limited by port only, UDP is not limited)',
  weak: "isolation on this computer is weaker: the site's AI can read files outside its folder (working directory and proxy settings only)",
};

/** How a run of `kind` reaches the network. */
export const NETWORK_MODE: Record<SandboxKind, string> = {
  seatbelt: "only through the run's egress proxy on 127.0.0.1, which allows the hosts below; direct connections are blocked",
  bwrap: "only through the run's egress proxy (the run has its own network namespace; the proxy is bridged in), which allows the hosts below",
  landlock: "TCP only to the egress proxy's port (any host on that port is reachable); UDP is not limited; the proxy allows the hosts below",
  weak: 'proxy settings only (HTTPS_PROXY): the proxy allows the hosts below, but a program can connect directly',
};

const GRANT_REASON: Record<GrantInvalidReason, string> = {
  unreadable: 'its file cannot be read',
  unparsable: 'its file is damaged',
  unknown_key: 'it was signed with another key than this computer’s',
  bad_signature: 'its signature is invalid',
  hash_mismatch: 'its manifest does not match its hash',
  site_mismatch: 'it belongs to another site',
};

function nodeCheck(version: string): Check {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  const have = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  let ok = true;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== MIN_NODE[i]) {
      ok = have[i]! > MIN_NODE[i]!;
      break;
    }
  }
  return ok
    ? { level: 'ok', name: 'node', message: `${version}` }
    : { level: 'fail', name: 'node', message: `${version} is too old; the CLI needs Node ${MIN_NODE.join('.')} or newer`, hint: `install Node ${MIN_NODE.join('.')} or newer (https://nodejs.org), then: npm i -g @uncage/cli` };
}

/** The unit `uncage service install` writes for the user's own home (not checked for a custom UNCAGE_HOME). */
async function defaultServiceUnit(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<{ installed: boolean; path: string } | null> {
  if (env.UNCAGE_HOME) return null;
  const home = homedir();
  const path =
    platform === 'darwin'
      ? join(home, 'Library', 'LaunchAgents', 'dev.uncage.agent.plist')
      : platform === 'linux'
        ? join(env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user', 'uncage-agent.service')
        : null;
  if (path === null) return null;
  const installed = await stat(path).then(
    () => true,
    () => false,
  );
  return { installed, path };
}

type StoreResult = { check: Check; store: SecretStore | null; key: Awaited<ReturnType<typeof loadSigningKey>> | null };

/**
 * Opens the secret store the way the agent does and reads the grant signing key: only reads (the key
 * is never created here). A present store that does not answer is a `fail`; the file store a `warn`.
 */
async function storeCheck(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, exec: SecretExec | undefined): Promise<StoreResult> {
  const preferFile = testFileStoreRequested(env);
  let store: SecretStore;
  let stored: string | null;
  try {
    store = await openSecretStore({ home, platform, env, ...(preferFile && { prefer: 'file' as const }), ...(exec && { run: exec }) });
    stored = await store.get(SIGNING_KEY_ACCOUNT);
  } catch (e) {
    // The agent's open error already says "The OS secret store (…) is present but is not usable: …".
    const why = errorMessage(e);
    return {
      check: {
        level: 'fail',
        name: 'secret store',
        message: /^The OS secret store .* is present but/.test(why) ? why : `the OS secret store is present but does not answer: ${why}`,
        hint: 'unlock it (or answer its prompt), then run: uncage doctor',
      },
      store: null,
      key: null,
    };
  }
  let key: StoreResult['key'] = null;
  let keyNote = 'no grant signing key yet (created when the first site is connected)';
  if (stored !== null) {
    try {
      key = await loadSigningKey(store);
      keyNote = `grant signing key ${key.keyId}`;
    } catch (e) {
      return {
        check: { level: 'fail', name: 'secret store', message: errorMessage(e), hint: 'disconnect and connect your sites again (uncage sites revoke <site>, then uncage connect <site>)' },
        store,
        key: null,
      };
    }
  }
  if (store.warning !== null) return { check: { level: 'warn', name: 'secret store', message: `${store.warning} (${keyNote})` }, store, key };
  return { check: { level: 'ok', name: 'secret store', message: `${STORE_LABEL[store.kind]} (${keyNote})` }, store, key };
}

/** The running agent's status: null when none runs; `'silent'` when one holds the lock and does not answer. */
async function daemonStatus(home: string, control: CommandDeps['control']): Promise<{ holder: number | null; status: DaemonStatus | null; silent: boolean }> {
  const holder = await agentLockHolder(home);
  if (holder === null) return { holder, status: null, silent: false };
  try {
    const client = await controlClient(home, control ?? {});
    if (!client) return { holder, status: null, silent: true };
    try {
      return { holder, status: (await client.call('status')) as DaemonStatus, silent: false };
    } finally {
      client.close();
    }
  } catch {
    return { holder, status: null, silent: true };
  }
}

async function reachable(origin: string, fetchFn: typeof fetch, timeoutMs: number): Promise<string | null> {
  try {
    const res = await fetchFn(`${origin}/.well-known/uncage`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    await res.body?.cancel().catch(() => undefined);
    return res.status >= 500 ? `answered HTTP ${res.status}` : null;
  } catch (e) {
    return errorMessage(e);
  }
}

async function siteCheck(
  s: SiteEntry,
  o: {
    grants: GrantStore | null;
    /** The secret store did not answer (locked, prompt dismissed): the key could not be read, not missing. */
    storeFailed: boolean;
    reasons: Map<string, GrantInvalidReason>;
    link?: DaemonStatus['sites'][number];
    fetch: typeof fetch;
    timeoutMs: number;
  },
): Promise<{ check: Check; manifest: CapabilityManifest | null }> {
  const parts: string[] = [];
  const hints: string[] = [];
  let level: CheckLevel = 'ok';
  const worse = (l: CheckLevel) => {
    if (l === 'fail' || (l === 'warn' && level === 'ok')) level = l;
  };
  const unreachable = await reachable(s.origin, o.fetch, o.timeoutMs);
  if (unreachable === null) parts.push('reachable');
  else {
    worse('warn');
    parts.push(`not reachable (${plainText(unreachable)})`);
  }
  let manifest: CapabilityManifest | null = null;
  if (o.grants === null && o.storeFailed) {
    // One cause, one fail: the secret store line carries it and its next step (unlock, then doctor).
    worse('warn');
    parts.push('permissions not checked: the secret store did not answer (see the secret store line)');
  } else if (o.grants === null) {
    worse('fail');
    parts.push('permissions cannot be checked: the grant signing key is missing from the secret store');
    hints.push(`disconnect and connect again: uncage sites revoke ${s.siteKey}, then uncage connect ${s.origin}`);
  } else {
    const [grant, pending] = await Promise.all([o.grants.get(s.siteKey), o.grants.getPending(s.siteKey)]);
    const invalid = o.reasons.get(s.siteKey);
    manifest = grant?.manifest ?? null;
    if (grant && (!pending || pending.manifestHash === grant.manifestHash)) parts.push('permissions accepted');
    else if (grant && pending) {
      worse('warn');
      parts.push('new permissions are pending');
      hints.push(`uncage sites accept ${s.siteKey}`);
    } else if (invalid) {
      worse('fail');
      parts.push(`its permissions are not honoured: ${GRANT_REASON[invalid]}`);
      hints.push(pending ? `accept them again: uncage sites accept ${s.siteKey}` : `disconnect and connect again: uncage sites revoke ${s.siteKey}, then uncage connect ${s.origin}`);
    } else if (pending) {
      worse('warn');
      parts.push('permissions are pending');
      hints.push(`uncage sites accept ${s.siteKey}`);
    } else {
      worse('fail');
      parts.push('no permissions accepted');
      hints.push(`disconnect and connect again: uncage sites revoke ${s.siteKey}, then uncage connect ${s.origin}`);
    }
  }
  if (o.link) {
    if (o.link.state === 'online') parts.push('agent link online');
    else {
      worse(o.link.state === 'revoked' || o.link.state === 'incompatible' ? 'fail' : 'warn');
      parts.push(`agent link ${o.link.state}${o.link.lastError ? ` (${plainText(o.link.lastError)})` : ''}`);
    }
  }
  return { check: { level, name: `site ${s.siteKey}`, message: parts.join('; '), ...(hints.length > 0 && { hint: hints.join('; ') }) }, manifest };
}

/** A runtime meta for the example rules when no runtime loads (no state env, no extra paths). */
const GENERIC_META: RuntimeMeta = { id: 'runtime', displayName: 'a runtime', stateEnv: 'RUNTIME_STATE', credentialEnv: [], requiredEnv: [], modelHosts: [] };

/** The site key `uncage doctor --sandbox` shows the rules for when no site is connected. */
export const EXAMPLE_SITE = 'example.com';

export type DoctorReport = { checks: Check[]; sandbox?: SandboxRules[] };

/** Runs every check (and, with `sandbox`, the per-site rules). */
export async function runDoctor(d: DoctorDeps, o: { sandbox: boolean; runtime?: string }): Promise<DoctorReport> {
  const env = d.env ?? process.env;
  const platform = d.platform ?? process.platform;
  const home = resolveHome(env);
  const checks: Check[] = [nodeCheck(d.nodeVersion ?? process.version)];
  const config = await loadConfig(home);

  const [store, daemon, kind, probed, sites] = await Promise.all([
    storeCheck(home, env, platform, d.secretExec),
    daemonStatus(home, d.control),
    sandboxOf(d),
    probeRuntimes({ config, home, ...(d.sources && { sources: d.sources(config, home) }), ...(d.env && { env: d.env }), ...(d.platform && { platform: d.platform }) }),
    listSites(home),
  ]);

  const versions = `${versionLine()}, @uncage/agent ${AGENT_VERSION}`;
  if (daemon.status && daemon.status.version !== CLI_VERSION) {
    checks.push({ level: 'warn', name: 'versions', message: `${versions}; the running agent is ${daemon.status.version}`, hint: 'restart it: uncage service restart' });
  } else checks.push({ level: 'ok', name: 'versions', message: versions });

  checks.push(store.check);
  checks.push({ level: kind === 'weak' || kind === 'landlock' ? 'warn' : 'ok', name: 'sandbox', message: `${kind} (${SANDBOX_LABEL[kind]})` });

  if (probed.rows.length === 0) checks.push({ level: 'warn', name: 'runtimes', message: 'no runtime is configured', hint: 'uncage runtimes add <id>' });
  for (const r of probed.rows) {
    const name = `runtime ${r.id}`;
    const label = plainText(r.displayName ?? r.id);
    if (r.available) {
      const login = r.login === 'missing' ? '; not signed in' : '';
      checks.push({ level: login ? 'warn' : 'ok', name, message: `${label} ${plainText(r.version ?? '')}`.trim() + login, ...(r.hint && { hint: plainText(r.hint) }) });
    } else checks.push({ level: 'warn', name, message: `${label} is unavailable: ${plainText(whyText(r))}` });
  }

  if (daemon.status) {
    const st = daemon.status;
    checks.push(
      st.minimalEnv
        ? { level: 'ok', name: 'agent', message: `running (pid ${st.pid}, sandbox ${st.sandbox})` }
        : { level: 'warn', name: 'agent', message: `running (pid ${st.pid}) without the minimal environment`, hint: 'restart it: uncage service restart' },
    );
  } else if (daemon.silent) {
    checks.push({ level: 'fail', name: 'agent', message: `${NOT_ANSWERING} (agent process ${daemon.holder})` });
  } else {
    checks.push({ level: sites.length > 0 ? 'warn' : 'ok', name: 'agent', message: 'not running', ...(sites.length > 0 && { hint: 'start it: uncage agent (or in the background: uncage service install)' }) });
  }
  const unit = await (d.serviceUnit ?? (() => defaultServiceUnit(env, platform)))();
  if (unit === null) checks.push({ level: 'ok', name: 'service', message: env.UNCAGE_HOME ? 'not checked for a custom UNCAGE_HOME' : 'not checked on this platform' });
  else if (unit.installed) checks.push({ level: 'ok', name: 'service', message: `installed (${unit.path})` });
  else checks.push({ level: 'ok', name: 'service', message: 'not installed', hint: 'to run the agent in the background: uncage service install' });

  const reasons = new Map<string, GrantInvalidReason>();
  const grants =
    store.key !== null
      ? new GrantStore({
          home,
          key: store.key,
          audit: (site, e) => {
            if (e.action === 'grant.invalid' && typeof e.detail?.reason === 'string') reasons.set(site, e.detail.reason as GrantInvalidReason);
          },
        })
      : null;
  const manifests = new Map<string, CapabilityManifest | null>();
  if (sites.length === 0) checks.push({ level: 'ok', name: 'sites', message: 'none connected', hint: 'connect one with: uncage connect <site>' });
  const siteResults = await Promise.all(
    sites.map((s) => {
      const link = daemon.status?.sites.find((x) => x.site === s.siteKey);
      return siteCheck(s, { grants, storeFailed: store.store === null, reasons, ...(link && { link }), fetch: d.fetch ?? fetch, timeoutMs: d.reachTimeoutMs ?? 10_000 });
    }),
  );
  for (const [i, r] of siteResults.entries()) {
    checks.push(r.check);
    manifests.set(sites[i]!.siteKey, r.manifest);
  }

  if (!o.sandbox) return { checks };

  let meta: RuntimeMeta;
  if (o.runtime !== undefined) {
    const m = probed.metas.get(o.runtime);
    if (!m) throw usageError(`--runtime ${o.runtime} is not an available runtime here. See: uncage runtimes`);
    meta = m;
  } else meta = probed.metas.get('claude') ?? [...probed.metas.values()][0] ?? GENERIC_META;
  const targets: { siteKey: string; origin: string; example: boolean }[] =
    sites.length > 0 ? sites.map((s) => ({ siteKey: s.siteKey, origin: s.origin, example: false })) : [{ siteKey: EXAMPLE_SITE, origin: `https://${EXAMPLE_SITE}`, example: true }];
  const rules: SandboxRules[] = [];
  // The real home, so that the dirs not created yet read as the rules will (a run's dirs exist and resolve).
  let realHome = home;
  try {
    realHome = realpathSync.native(home);
  } catch {
    // A home that does not exist yet: as given.
  }
  for (const t of targets) {
    const described = await describeSandbox({ home: realHome, siteKey: t.siteKey, meta, sandbox: kind, env, platform });
    const manifest = manifests.get(t.siteKey) ?? null;
    rules.push({
      site: t.siteKey,
      example: t.example,
      runtime: meta.id,
      kind: described.kind,
      readWrite: described.plan.readWrite,
      readOnly: described.plan.readOnly,
      denied: described.plan.denyUnder,
      network: { mode: NETWORK_MODE[described.kind], allow: effectiveAllow({ origin: t.origin, manifest: manifest ?? { network: { allow: [] } }, meta }) },
    });
  }
  return { checks, sandbox: rules };
}

/** The text `uncage doctor` prints. */
export function formatReport(r: DoctorReport): string[] {
  const width = Math.max(...r.checks.map((c) => c.name.length));
  const lines: string[] = [];
  for (const c of r.checks) {
    lines.push(`${c.level.padEnd(4)}  ${c.name.padEnd(width)}  ${c.message}`);
    if (c.hint) lines.push(`${' '.repeat(6 + width + 2)}next: ${c.hint}`);
  }
  for (const s of r.sandbox ?? []) {
    lines.push('');
    lines.push(`Sandbox rules for ${s.example ? `an example site (${s.site}; no site is connected)` : s.site}, runtime ${s.runtime}, ${s.kind}:`);
    lines.push('  read-write:');
    for (const p of s.readWrite) lines.push(`    ${p}`);
    lines.push('  read-only:');
    for (const p of s.readOnly) lines.push(`    ${p}`);
    lines.push('  denied (everything else is denied too):');
    for (const p of s.denied) lines.push(`    ${p}`);
    lines.push(`  network: ${s.network.mode}`);
    lines.push(`    ${s.network.allow.join('\n    ')}`);
  }
  const fails = r.checks.filter((c) => c.level === 'fail').length;
  const warns = r.checks.filter((c) => c.level === 'warn').length;
  lines.push('');
  lines.push(fails > 0 ? `${fails} check${fails === 1 ? '' : 's'} failed.` : warns > 0 ? `No failures; ${warns} warning${warns === 1 ? '' : 's'}.` : 'Everything is fine.');
  return lines;
}

export function doctorCommand(d: DoctorDeps = {}): Command {
  return {
    name: 'doctor',
    summary: "Check this computer's Uncage setup (--sandbox: the rules runs are confined by).",
    help: DOCTOR_HELP,
    async run(argv: string[], io: Io) {
      let parsed;
      try {
        parsed = parseArgs({
          args: argv,
          options: { sandbox: { type: 'boolean' }, runtime: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
          allowPositionals: false,
          strict: true,
        });
      } catch (e) {
        throw usageError(`${errorMessage(e)}\n\n${DOCTOR_HELP}`);
      }
      const v = parsed.values;
      if (v.help) {
        io.out(DOCTOR_HELP);
        return EXIT.ok;
      }
      if (v.runtime !== undefined && !v.sandbox) throw usageError('--runtime goes with --sandbox.');
      const report = await runDoctor(d, { sandbox: v.sandbox === true, ...(v.runtime !== undefined && { runtime: v.runtime }) });
      if (v.json) io.out(JSON.stringify(report, null, 2));
      else for (const line of formatReport(report)) io.out(line);
      return report.checks.some((c) => c.level === 'fail') ? EXIT.error : EXIT.ok;
    },
  };
}
