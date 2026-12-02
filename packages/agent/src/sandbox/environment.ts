import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { lstat, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestHash, type CapabilityManifest, type RunPermission, type RuntimeMeta } from '@uncage/protocol';
import { findCommand } from '@uncage/protocol/node';
import { ensureDir } from '../fsutil.js';
import { runtimeStateDir, siteDir, workspaceDir } from '../paths.js';
import { startEgressProxy, type EgressDecision, type EgressProxy } from '../proxy/proxy.js';
import {
  defaultRunEnvironment,
  pickEnv,
  RunUnavailableError,
  type PrepareArgs,
  type PreparedExec,
  type RunEnvironment,
  type Unavailable,
} from '../runtime/environment.js';
import { withProxyEnv } from '../runtime/host.js';
import { effectiveAllow } from '../trust/hosts.js';
import type { AgentLogger } from '../logger.js';
import type { SandboxKind } from '../trust/types.js';
import { forwardUnixToTcp, type BridgeForward } from './bridge.js';
import { bwrapWrap } from './bwrap.js';
import { claudeKeychainBroker, type CredentialBroker, type CredentialLogin } from './credentials.js';
import { detectSandbox } from './detect.js';
import { landrunWrap } from './landlock.js';
import { nodePlanFs, planSandbox, type PlanFs, type SandboxPlan } from './plan.js';
import { seatbeltProfile, seatbeltWrap } from './seatbelt.js';

/**
 * The programs the Linux sandboxes run (absolute paths; null: not available). Defaults: `bwrap` and
 * `landrun` from the agent's `PATH`, the bridge built next to the agent (`dist/sandbox/bridge-main.js`),
 * the agent's own Node.
 */
export type LinuxSandboxTools = { bwrap?: string | null; landrun?: string | null; bridgeMain?: string | null; node?: string };

/** Where the run environment reads a site's accepted manifest (the verified grant's, or null). */
export type ManifestSource = { manifest(site: string): Promise<CapabilityManifest | null> };

export type SandboxedRunEnvironmentOptions = {
  home: string;
  /** Default `process.env`. */
  env?: Record<string, string | undefined>;
  extraEnv?: string[];
  grants: ManifestSource;
  /** A site's workspace instead of `<home>/Uncage/<siteKey>` (see `defaultRunEnvironment`). */
  workspaceOf?: (siteKey: string) => string;
  /** Default `detectSandbox()` (once, on first use). */
  sandbox?: SandboxKind;
  startProxy?: typeof startEgressProxy;
  /** Default `[claudeKeychainBroker()]`. */
  brokers?: CredentialBroker[];
  /** Default `process.platform` (the sandbox plan's system dirs). */
  platform?: NodeJS.Platform;
  /** Default the real filesystem (tests inject one). */
  planFs?: PlanFs;
  /** Linux sandbox programs (default: found on this computer, see `LinuxSandboxTools`). */
  linux?: LinuxSandboxTools;
};

export type SandboxedRunEnvironment = RunEnvironment & {
  refresh(site: string, runtimes?: RuntimeMeta[]): Promise<void>;
  unavailable(site: string, meta: RuntimeMeta): Unavailable | null;
  sandboxKind(): SandboxKind | 'none';
};

/**
 * Variables the environment sets on every run besides the proxy's: the scratch temp dir under every
 * name the runtimes read (`CLAUDE_CODE_TMPDIR`: Claude Code writes to `/tmp/claude-<uid>` otherwise,
 * which no sandbox allows), and Node's switch that makes `fetch` honour `HTTPS_PROXY`.
 */
const TMP_VARS = ['TMPDIR', 'TMP', 'TEMP', 'CLAUDE_CODE_TMPDIR'] as const;

/** The port the bubblewrap bridge serves the proxy on inside the run (the next free one if taken). */
const BRIDGE_PROXY_PORT = 3128;

/** The bridge entry built next to the agent: `dist/sandbox/bridge-main.js` (from `dist/index.js` or from source). */
function defaultBridgeMain(): string | null {
  for (const rel of ['./sandbox/bridge-main.js', '../../dist/sandbox/bridge-main.js']) {
    const p = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(p)) return realpathSync(p);
  }
  return null;
}

/** System dirs that are symlinks here (merged /usr), recreated inside bubblewrap. */
function systemLinks(): { path: string; target: string }[] {
  return ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'].flatMap((path) => {
    try {
      return lstatSync(path).isSymbolicLink() ? [{ path, target: readlinkSync(path) }] : [];
    } catch {
      return [];
    }
  });
}

type ResolvedTools = { bwrap: string | null; landrun: string | null; bridgeMain: string | null; node: string };

/** Why a run cannot be confined by `k` with these tools (null: it can). */
function missingTool(k: SandboxKind, t: ResolvedTools): string | null {
  if (k === 'bwrap' && t.bwrap === null) return 'bubblewrap (bwrap) is not installed on this computer';
  if (k === 'bwrap' && t.bridgeMain === null) return "this agent build lacks the bubblewrap network bridge (dist/sandbox/bridge-main.js)";
  if (k === 'landlock' && t.landrun === null) return 'landrun is not installed on this computer';
  return null;
}

/**
 * Prefix of the private dir a bwrap run's proxy and loopback sockets live in:
 * `<tmpdir>/uncage-bw-<agent pid>-XXXXXX`. It stays in the temp dir (a Unix socket path must fit
 * `sun_path`, which a long site key under `runs/` could overflow); the pid lets a later agent sweep
 * the ones a crashed process left (`sweepSocketDirs`).
 */
export const SOCKET_DIR_PREFIX = 'uncage-bw-';

function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Removes the bwrap socket dirs (`SOCKET_DIR_PREFIX`) in `dir` (default the temp dir) that this user
 * owns and whose agent process is gone (review B12). A live agent's dirs, any user's other files and
 * a dir whose pid was reused are left alone. Resolves the removed paths.
 */
export async function sweepSocketDirs(logger?: AgentLogger, dir: string = tmpdir()): Promise<string[]> {
  const uid = process.getuid?.();
  const removed: string[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const m = /^uncage-bw-(\d+)-[A-Za-z0-9]{6}$/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || !pidGone(pid)) continue;
    const path = join(dir, name);
    const st = await lstat(path).catch(() => null);
    if (!st?.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
    await rm(path, { recursive: true, force: true }).then(
      () => removed.push(path),
      (e: unknown) => logger?.warn('could not remove a sandbox socket dir left by a crashed agent', { path, error: e instanceof Error ? e.message : String(e) }),
    );
  }
  return removed;
}

/** An audit-safe host: at most 253 characters of `[a-z0-9.:[\]*_-]`, anything else as `_`. */
export function auditHost(host: string): string {
  return host.toLowerCase().slice(0, 253).replace(/[^a-z0-9.:[\]*_-]/g, '_') || '_';
}

/** The directory holding the agent's own Node (its install prefix), real path. */
function nodePrefix(): string[] {
  try {
    return [dirname(dirname(realpathSync(process.execPath)))];
  } catch {
    return [];
  }
}

/**
 * The agent's default run environment (spec §6.4): `defaultRunEnvironment` (workspace, scratch dir,
 * per-site state dir, minimal env) confined by the OS sandbox and the egress proxy.
 *
 * - `siteShell(site)` is the accepted manifest's `shell`, `none` without a grant. It answers from a
 *   per-site cache that `refresh(site)` and every `prepare` fill (ledger X6).
 * - With a real sandbox (`kind !== 'weak'`), a runtime runs only with isolated per-site state and a
 *   login usable there (ledger C1): one of its `credentialEnv` vars, or a credential broker's login
 *   (`claudeKeychainBroker` on macOS). Otherwise it is unavailable for the site with a reason and
 *   hint, never a run with the user's own state. Under `weak`, `shared` state is allowed (labelled).
 * - `prepare` starts a per-run egress proxy allowing the site origin, the manifest's
 *   `network.allow` and the runtime's `modelHosts` (`effectiveAllow`); each distinct proxy decision
 *   is audited `network.<host>` through `PrepareArgs.audit`. On `seatbelt` it writes the run's
 *   profile next to (not inside) the scratch dir, where the run cannot rewrite it, and wraps every
 *   backend launch in `sandbox-exec`. On `bwrap` the proxy listens on a Unix socket in a private
 *   (0700) temp dir, each loopback port (the site MCP server) gets a socket there that reaches it,
 *   and every launch runs in bubblewrap behind the bridge (`HTTPS_PROXY=http://127.0.0.1:3128`
 *   inside the run's own network namespace). On `landlock` every launch runs under `landrun`,
 *   which may connect to the proxy's and the loopback ports only, on any host (ledger X37). A
 *   missing `bwrap`, bridge or `landrun` makes every runtime unavailable, never a weaker run. `TMPDIR` (and the names in `TMP_VARS`) point to `tmp/` in the
 *   scratch dir; in a real sandbox `GIT_CONFIG_GLOBAL=/dev/null` (git refuses to start when it may
 *   not read `~/.gitconfig`, and the user's git config is not the site's).
 * - `cleanup` closes the proxy, removes the profile, then runs the base cleanup.
 *
 * The run keeps the manifest it was prepared with (ledger X5).
 */
export function sandboxedRunEnvironment(o: SandboxedRunEnvironmentOptions): SandboxedRunEnvironment {
  const source = o.env ?? process.env;
  const startProxy = o.startProxy ?? startEgressProxy;
  const brokers = o.brokers ?? [claudeKeychainBroker()];
  const platform = o.platform ?? process.platform;
  const planFs = o.planFs ?? nodePlanFs;
  const manifests = new Map<string, CapabilityManifest | null>();
  /** The last login of each broker (for the synchronous answers; `prepare` asks again). */
  const logins = new Map<CredentialBroker, CredentialLogin>();
  let kind: SandboxKind | undefined = o.sandbox;
  let detecting: Promise<SandboxKind> | undefined;
  let tools: ResolvedTools | undefined;
  let resolving: Promise<ResolvedTools> | undefined;

  const linuxTools = async (): Promise<ResolvedTools> => {
    if (tools) return tools;
    const l = o.linux ?? {};
    resolving ??= (async () => ({
      bwrap: l.bwrap !== undefined ? l.bwrap : await findCommand('bwrap', { env: source }),
      landrun: l.landrun !== undefined ? l.landrun : await findCommand('landrun', { env: source }),
      bridgeMain: l.bridgeMain !== undefined ? l.bridgeMain : defaultBridgeMain(),
      node: l.node ?? realpathSync(process.execPath),
    }))();
    tools = await resolving;
    return tools;
  };

  /** The sandbox kind, with the Linux sandbox programs resolved when it needs them. */
  const sandboxKind = async (): Promise<SandboxKind> => {
    if (!kind) {
      detecting ??= detectSandbox();
      kind = await detecting;
    }
    if (kind === 'bwrap' || kind === 'landlock') await linuxTools();
    return kind;
  };
  /** Before detection, answer as for a real sandbox (the stricter answer). */
  const confined = (): boolean => kind !== 'weak';
  const hasCredentialEnv = (meta: RuntimeMeta): boolean => Object.values(pickEnv(source, meta.credentialEnv)).some((v) => v !== '');
  const brokerOf = (meta: RuntimeMeta): CredentialBroker | undefined => brokers.find((b) => b.handles(meta));

  /** Why `meta` cannot run in a real sandbox, given a broker login (null: it can). */
  const gate = (meta: RuntimeMeta, login: CredentialLogin | undefined): Unavailable | null => {
    if (meta.stateEnv === null) {
      return { reason: `${meta.displayName} cannot keep its state per site, which a sandboxed run needs` };
    }
    if (hasCredentialEnv(meta)) return null;
    if (login) return 'unavailable' in login ? login.unavailable : null;
    if (brokerOf(meta)) return null; // not asked yet: `prepare` will
    return {
      reason: `${meta.displayName} needs a login usable from per-site state in the sandbox`,
      ...(meta.credentialEnv.length > 0 && { hint: `set ${meta.credentialEnv.join(' or ')}` }),
    };
  };

  const loadManifest = async (site: string): Promise<CapabilityManifest | null> => {
    const m = await o.grants.manifest(site);
    manifests.set(site, m);
    return m;
  };

  const env: SandboxedRunEnvironment = {
    siteShell: (site) => manifests.get(site)?.shell ?? 'none',
    isolation: (meta) => (confined() ? 'isolated' : defaultRunEnvironment({ home: o.home, env: source }).isolation(meta)),
    sandboxKind: () => kind ?? 'none',

    unavailable(_site, meta) {
      if (!confined()) return null;
      const missing = kind !== undefined && tools !== undefined ? missingTool(kind, tools) : null;
      if (missing !== null) return { reason: missing };
      const broker = brokerOf(meta);
      return gate(meta, broker && logins.get(broker));
    },

    async refresh(site, runtimes = []) {
      await Promise.all([
        sandboxKind(),
        loadManifest(site),
        ...brokers
          .filter((b) => runtimes.some((m) => b.handles(m) && !hasCredentialEnv(m)))
          .map(async (b) => logins.set(b, await b.login())),
      ]);
    },

    async prepare(a: PrepareArgs): Promise<PreparedExec> {
      const k = await sandboxKind();
      const manifest = await loadManifest(a.site);
      const meta = a.runtime;
      const real = k !== 'weak';
      const missing = k === 'bwrap' || k === 'landlock' ? missingTool(k, await linuxTools()) : null;
      if (missing !== null) throw new RunUnavailableError(`runtime "${meta.id}": ${missing}`);

      let credentials: Record<string, string> = {};
      if (real) {
        const broker = !hasCredentialEnv(meta) ? brokerOf(meta) : undefined;
        let login: CredentialLogin | undefined;
        if (broker && meta.stateEnv !== null) {
          login = await broker.login();
          logins.set(broker, login);
        }
        const why = gate(meta, login);
        if (why) throw new RunUnavailableError(`runtime "${meta.id}": ${why.reason}`, why.hint);
        if (login && 'env' in login) credentials = login.env;
      }

      const shell = manifest?.shell ?? 'none';
      const base = await defaultRunEnvironment({
        home: o.home,
        env: { ...source, ...credentials },
        ...(o.extraEnv && { extraEnv: o.extraEnv }),
        ...(o.workspaceOf && { workspaceOf: o.workspaceOf }),
        shell,
      }).prepare(a);
      const profileFile = `${base.scratchDir}.sb`;
      let proxy: EgressProxy | undefined;
      /** bwrap: the private dir of the proxy's and the loopback forwards' Unix sockets. */
      let socketDir: string | undefined;
      const forwards: Server[] = [];
      const closeForwards = async (): Promise<void> => {
        await Promise.all(forwards.splice(0).map((f) => new Promise<void>((r) => f.close(() => r()))));
        if (socketDir !== undefined) await rm(socketDir, { recursive: true, force: true });
      };
      try {
        if (real && base.isolation !== 'isolated') throw new Error('a sandboxed run needs isolated state');
        const tmp = join(base.scratchDir, 'tmp');
        await ensureDir(tmp);

        const allow = effectiveAllow({ origin: a.origin, manifest: manifest ?? { network: { allow: [] } }, meta });
        const grantRef = manifest ? await manifestHash(manifest) : null;
        const seen = new Set<string>();
        const onDecision = (d: EgressDecision): void => {
          const host = auditHost(d.host);
          const key = `${host}:${d.port}:${d.allowed}`;
          if (!a.audit || seen.has(key)) return;
          seen.add(key);
          a.audit({
            sessionId: a.sessionId,
            runId: a.runId,
            action: `network.${host}`,
            grantRef,
            decision: d.allowed ? 'allow' : 'deny',
            detail: { port: d.port, method: auditHost(d.method), runtime: meta.id },
          });
        };
        // bwrap: the run has its own network namespace, so the proxy (and each loopback server)
        // listens on a Unix socket in a private dir, which the bridge serves inside on 127.0.0.1.
        const loopbackPorts = a.loopbackPorts ?? [];
        const loopbackSockets: BridgeForward[] = [];
        if (k === 'bwrap') {
          socketDir = await mkdtemp(join(tmpdir(), `${SOCKET_DIR_PREFIX}${process.pid}-`));
          proxy = await startProxy({ allow, onDecision, listen: { socketPath: join(socketDir, 'proxy') } });
          for (const port of loopbackPorts) {
            const socket = join(socketDir, `l${port}`);
            forwards.push(await forwardUnixToTcp(socket, port));
            loopbackSockets.push({ port, socket });
          }
        } else {
          proxy = await startProxy({ allow, onDecision });
        }
        let innerPort = BRIDGE_PROXY_PORT;
        while (loopbackPorts.includes(innerPort)) innerPort++;
        let proxyUrl = proxy.url;

        let wrap: PreparedExec['wrap'] = null;
        if (real) {
          const plan = planSandbox({
            home: o.home,
            siteKey: a.siteKey,
            workspace: base.workspace,
            scratchDir: base.scratchDir,
            stateDir: base.stateDir,
            meta,
            isolation: base.isolation,
            permission: a.permission,
            executableDirs: nodePrefix(),
            pathDirs: (base.env.PATH ?? '').split(delimiter),
            platform,
            proxyPort: proxy.socketPath !== null ? null : proxy.port,
            proxySocket: proxy.socketPath,
            ...(a.loopbackPorts && { loopbackPorts: a.loopbackPorts }),
            fs: planFs,
          });
          if (k === 'seatbelt') {
            await writeFile(profileFile, seatbeltProfile(plan), { mode: 0o600 });
            wrap = seatbeltWrap(profileFile);
          } else if (k === 'bwrap') {
            const t = await linuxTools();
            wrap = bwrapWrap(plan, { bwrap: t.bwrap!, bridgeMain: t.bridgeMain!, node: t.node, innerPort, cwd: planFs.realpath(base.workspace) ?? base.workspace, loopbackSockets, links: systemLinks() });
            proxyUrl = `http://127.0.0.1:${innerPort}`;
          } else {
            wrap = landrunWrap(plan, { landrun: (await linuxTools()).landrun! });
          }
        }

        const runEnv: Record<string, string> = { ...base.env, NODE_USE_ENV_PROXY: '1' };
        for (const name of TMP_VARS) runEnv[name] = tmp;
        if (real) runEnv.GIT_CONFIG_GLOBAL = '/dev/null';
        const running = proxy;
        return {
          ...base,
          env: withProxyEnv(runEnv, proxyUrl),
          shell,
          network: { allow },
          proxy: { url: proxyUrl },
          wrap,
          outerSandbox: real,
          cleanup: async () => {
            try {
              await running.close();
              await closeForwards();
            } finally {
              await rm(profileFile, { force: true });
              await base.cleanup();
            }
          },
        };
      } catch (e) {
        await proxy?.close().catch(() => {});
        await closeForwards().catch(() => {});
        await rm(profileFile, { force: true }).catch(() => {});
        await base.cleanup().catch(() => {});
        throw e;
      }
    },
  };
  return env;
}

/**
 * What a site's run of `meta` would be confined by on this computer, for `uncage doctor --sandbox`:
 * the sandbox kind, the plan (with a placeholder scratch dir and no proxy: both are per run) and,
 * on `seatbelt`, the profile.
 */
export async function describeSandbox(o: {
  home: string;
  siteKey: string;
  meta: RuntimeMeta;
  permission?: RunPermission;
  sandbox?: SandboxKind;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  planFs?: PlanFs;
}): Promise<{ kind: SandboxKind; plan: SandboxPlan; profile?: string }> {
  const kind = await detectSandbox({ ...(o.sandbox && { force: o.sandbox }), ...(o.env && { env: o.env }), ...(o.platform && { platform: o.platform }) });
  const isolation = kind === 'weak' ? defaultRunEnvironment({ home: o.home, ...(o.env && { env: o.env }) }).isolation(o.meta) : 'isolated';
  const plan = planSandbox({
    home: o.home,
    siteKey: o.siteKey,
    workspace: workspaceDir(o.home, o.siteKey),
    scratchDir: join(siteDir(o.home, o.siteKey), 'runs', '<run>'),
    stateDir: isolation === 'isolated' ? runtimeStateDir(o.home, o.siteKey, o.meta.id) : null,
    meta: o.meta,
    isolation,
    permission: o.permission ?? 'write',
    executableDirs: nodePrefix(),
    pathDirs: ((o.env ?? process.env).PATH ?? '').split(delimiter),
    platform: o.platform ?? process.platform,
    proxyPort: null,
    ...(o.planFs && { fs: o.planFs }),
  });
  return kind === 'seatbelt' ? { kind, plan, profile: seatbeltProfile(plan) } : { kind, plan };
}
