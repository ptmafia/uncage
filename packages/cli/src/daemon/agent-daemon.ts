import { watch, type FSWatcher } from 'node:fs';
import {
  AGENT_VERSION,
  MINIMAL_ENV_MARKER,
  acceptSite,
  agentDir,
  agentLockHolder,
  createAgent,
  defaultExec,
  detectSandbox,
  listSites,
  loadSiteOptions,
  minimalAgentEnv,
  reexecWithMinimalEnv,
  revokeSite,
  sandboxedRunEnvironment,
  siteKey,
  workspaceDir,
  type Agent,
  type AgentLogger,
  type AgentOptions,
  type Execve,
  type GrantPendingEvent,
  type SandboxKind,
  type SiteOptions,
} from '@uncage/agent';
import type { CliConfig } from '../config.js';
import type { CliContext } from '../context.js';
import { showNotice, type Notice } from '../notice.js';
import { CliError, createLogger, errorMessage } from '../output.js';
import { runtimeMetas, runtimeSources } from '../runtimes.js';
import { CLI_VERSION } from '../version.js';
import { runLauncher, serviceLauncherFiles } from './launcher.js';
import { HUB_CALL_TIMEOUT_MS, startControlServer, type ControlHandler, type ControlServer } from './control.js';

/**
 * Variables the daemon keeps besides what runs may get anyway (`minimalAgentEnv`): where its state
 * is, how it logs and stores secrets, and what the OS keychain and desktop notices need (D-Bus,
 * display, Windows session).
 */
export const DAEMON_ENV_KEEP = [
  'UNCAGE_HOME',
  'UNCAGE_LOG_LEVEL',
  'UNCAGE_SECRET_STORE',
  'UNCAGE_SANDBOX_KIND',
  'UNCAGE_TEST',
  'DBUS_SESSION_BUS_ADDRESS',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'SESSIONNAME',
];

/** `UNCAGE_TEST=1`: the test-only control op `debug.env` answers and desktop notices are not shown. */
const testMode = (): boolean => process.env.UNCAGE_TEST === '1';

/** The first Node with `process.execve`, which the daemon's re-exec needs (D-17). */
export const NODE_WITH_EXECVE = '22.15.0';

/**
 * D-17: replaces this process (same pid and argv) with one whose environment is only what runs may
 * get (`minimalAgentEnv` with the configured runtimes' variables) plus `DAEMON_ENV_KEEP`, so a
 * sandboxed run that reads this process's environment (macOS `KERN_PROCARGS2`) finds no shell
 * secrets. Returns only when this process already has the minimal environment. Call it first,
 * before any state (or secret) is opened.
 *
 * Without `process.execve`:
 * - Windows (Node has no execve there): this process becomes a launcher. It starts the same command
 *   as a child with the minimal environment and the marker (so the child does not launch again),
 *   forwards signals, and exits with the child's code (`runLauncher`). With `service` (the
 *   scheduled task's `--service`), the child's output goes to the agent log and a crash is
 *   restarted.
 * - macOS and Linux: rejects with `CliError('node_too_old')` rather than run the agent with the full
 *   environment (a waiting parent's environment would stay readable on macOS).
 */
export async function reexecDaemon(o: {
  home: string;
  config: CliConfig;
  execve?: Execve | null;
  /** Under the Windows scheduled task (`uncage agent --foreground --service`). */
  service?: boolean;
  /** Test seams. */
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  execArgv?: string[];
  argv?: string[];
  exit?: (code: number) => never;
  restartDelayMs?: number;
}): Promise<'already-minimal'> {
  const env = o.env ?? process.env;
  if (env[MINIMAL_ENV_MARKER] === '1') return 'already-minimal';
  const runtimes = await runtimeMetas(runtimeSources(o.config, { home: o.home }));
  const r = reexecWithMinimalEnv({ env, runtimes, extra: DAEMON_ENV_KEEP, ...(o.execve !== undefined && { execve: o.execve }) });
  if (r.reason === 'already-minimal') return r.reason;
  if ((o.platform ?? process.platform) === 'win32') {
    const files = serviceLauncherFiles(o.home);
    const code = await runLauncher({
      execPath: process.execPath,
      args: [...(o.execArgv ?? process.execArgv), ...(o.argv ?? process.argv).slice(1)],
      env: { ...minimalAgentEnv(env, { runtimes, extra: DAEMON_ENV_KEEP }), [MINIMAL_ENV_MARKER]: '1' },
      ...(o.service && { service: { ...files, ...(o.restartDelayMs !== undefined && { restartDelayMs: o.restartDelayMs }) } }),
    });
    return (o.exit ?? ((c: number) => process.exit(c)))(code);
  }
  throw new CliError(
    'node_too_old',
    `The Uncage agent needs Node ${NODE_WITH_EXECVE} or later (it restarts itself with process.execve so runs cannot read your shell's environment); this is Node ${process.versions.node}. Install a newer Node, then start the agent again.`,
  );
}

/** Test seams of the daemon and its agent (never set by the commands). */
export type DaemonTestOptions = {
  sandbox?: SandboxKind;
  link?: AgentOptions['link'];
  notify?: (n: Notice) => Promise<void>;
  /** Watch `sites.json` (default true). */
  watch?: boolean;
  /** `runDaemon`: stands in for `process.execve` (null: a Node without it). */
  execve?: Execve | null;
};

const defaultNotify = (n: Notice): Promise<void> =>
  testMode() ? Promise.resolve() : showNotice(n, { platform: process.platform, exec: defaultExec });

/** The notice for a site whose new capabilities wait for `uncage sites accept`. */
export function grantPendingNotice(e: GrantPendingEvent): Notice {
  let name = e.site;
  try {
    if (e.origin) name = new URL(e.origin).host;
  } catch {
    // keep the site key
  }
  return {
    ok: true,
    title: `${name} asks for new permissions`,
    body: `It keeps its current permissions until you accept. Review them with: uncage sites accept ${e.site}`,
  };
}

/**
 * The agent of this computer: the configured runtimes, the grant guard `createAgent` builds over
 * `ctx.grants` (never an unrestricted one), the OS sandbox and egress proxy
 * (`sandboxedRunEnvironment`), and a log line plus a desktop notice when a site's new manifest
 * awaits confirmation. The only place the CLI calls `createAgent`.
 */
export function buildAgent(
  ctx: CliContext,
  o: {
    sites: SiteOptions[];
    name?: string;
    logger?: AgentLogger;
    fetch?: typeof fetch;
    /** Workspaces by site key instead of `~/Uncage/<site>` (`uncage serve --workspace`). */
    workspaces?: Record<string, string>;
  } & Pick<DaemonTestOptions, 'sandbox' | 'link' | 'notify'>,
): Agent {
  const logger = o.logger ?? createLogger();
  const notify = o.notify ?? defaultNotify;
  const mapped = new Map(Object.entries(o.workspaces ?? {}));
  const workspaceOf = mapped.size > 0 ? (key: string) => mapped.get(key) ?? workspaceDir(ctx.home, key) : undefined;
  return createAgent({
    home: ctx.home,
    sites: o.sites,
    runtimes: runtimeSources(ctx.config, { home: ctx.home }),
    grantStore: ctx.grants,
    secrets: ctx.secrets,
    environment: sandboxedRunEnvironment({
      home: ctx.home,
      grants: { manifest: async (site) => (await ctx.grants.get(site))?.manifest ?? null },
      ...(o.sandbox && { sandbox: o.sandbox }),
      ...(workspaceOf && { workspaceOf }),
    }),
    ...(workspaceOf && { workspaceOf }),
    onGrantPending: (e) => {
      logger.warn('a site asks for new permissions; they wait for: uncage sites accept', { site: e.site, version: e.version, hash: e.hash });
      void notify(grantPendingNotice(e)).catch(() => undefined);
    },
    logger,
    ...(o.name !== undefined && { name: o.name }),
    ...(o.link && { link: o.link }),
    ...(o.fetch && { fetch: o.fetch }),
  });
}

export type DaemonStatus = {
  pid: number;
  version: string;
  agentVersion: string;
  /** The daemon runs with the minimal environment (D-17). */
  minimalEnv: boolean;
  sandbox: SandboxKind;
  sites: ReturnType<Agent['status']>;
  runtimes: ReturnType<Agent['runtimes']>;
};

export type Daemon = {
  agent: Agent;
  control: ControlServer;
  status(): DaemonStatus;
  /** Links the sites `sites.json` has and the agent does not (or whose link the hub revoked), drops the others. */
  reload(): Promise<{ added: string[]; removed: string[] }>;
  /** Stops the agent (runs end `run.incomplete`), the watcher and the control server. */
  stop(): Promise<void>;
};

export type DaemonOptions = {
  ctx: CliContext;
  /** In a terminal (`uncage agent --foreground`, `uncage serve`) rather than under the service. */
  foreground: boolean;
  /** Sites linked besides `sites.json`; `reload` leaves them alone. */
  extraSites?: SiteOptions[];
  /** Only these site keys of `sites.json` are linked (`uncage serve --only-local`). Default: all. */
  onlySites?: string[];
  /**
   * Local Mode entries of `sites.json` (`SiteEntry.local`) this daemon links: only `uncage serve`
   * names its own. Without it (`uncage agent`, the service) no local entry is linked, so a process
   * that takes the port after serve stopped never receives this computer's token.
   */
  localSites?: string[];
  /** Workspaces by site key instead of `~/Uncage/<site>` (`uncage serve --workspace`). */
  workspaces?: Record<string, string>;
  logger?: AgentLogger;
  test?: DaemonTestOptions;
};

/** `fetch` for the hub calls of `revoke` / `accept`: each ends within `HUB_CALL_TIMEOUT_MS`, so the CLI's wait covers it. */
const hubFetch: typeof fetch = (input, init) => {
  const timeout = AbortSignal.timeout(HUB_CALL_TIMEOUT_MS);
  return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
};

const stringArg = (args: Record<string, unknown>, name: string): string => {
  const v = args[name];
  if (typeof v !== 'string' || v === '') throw new CliError('bad_request', `"${name}" must be a non-empty string.`);
  return v;
};

/**
 * Starts the daemon in this process: refuses when another agent holds this home's lock
 * (`already_running`, with its pid), starts the agent with no sites, checks it holds the lock, then
 * starts the control server and links every site of `sites.json` (a site whose grant awaits
 * confirmation links too: its runs get `grant_pending`), plus `extraSites`. `runDaemon` is this
 * plus the minimal environment and signals.
 */
export async function startDaemon(o: DaemonOptions): Promise<Daemon> {
  const { ctx } = o;
  const { home } = ctx;
  const logger = o.logger ?? createLogger();
  const alreadyRunning = (pid: number) =>
    new CliError(
      'already_running',
      `Another Uncage agent is already running for this computer (pid ${pid}). Stop it first, or use the running one.`,
    );
  const holder = await agentLockHolder(home);
  if (holder !== null) throw alreadyRunning(holder);

  const sandbox = o.test?.sandbox ?? (await detectSandbox());
  const agent = buildAgent(ctx, {
    sites: [],
    logger,
    sandbox,
    ...(o.workspaces && { workspaces: o.workspaces }),
    ...(o.test?.link && { link: o.test.link }),
    ...(o.test?.notify && { notify: o.test.notify }),
  });
  await agent.start();
  // Two daemons started at once: only the one whose agent took the lock goes on.
  const owner = await agentLockHolder(home);
  if (owner !== process.pid) {
    await agent.stop();
    throw alreadyRunning(owner ?? 0);
  }

  const extraKeys = new Set((o.extraSites ?? []).map((s) => siteKey(s.hubUrl)));
  for (const s of o.extraSites ?? []) await agent.addSite(s);

  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const localOpt = { localSites: o.localSites ?? [] };
  const reload = () =>
    serial(async () => {
      const only = o.onlySites && new Set(o.onlySites);
      const wanted = new Map(
        (await loadSiteOptions(home, ctx.secrets, localOpt)).map((s) => [siteKey(s.hubUrl), s] as const).filter(([key]) => !only || only.has(key)),
      );
      const current = new Map(agent.status().map((s) => [s.site, s.state] as const));
      const added: string[] = [];
      const removed: string[] = [];
      for (const [key, site] of wanted) {
        const state = current.get(key);
        if (state !== undefined && state !== 'revoked') continue;
        await agent.addSite(site);
        added.push(key);
      }
      for (const key of current.keys()) {
        if (wanted.has(key) || extraKeys.has(key)) continue;
        await agent.removeSite(key);
        removed.push(key);
      }
      if (added.length + removed.length > 0) logger.info('sites reloaded', { added, removed });
      return { added, removed };
    });

  const status = (): DaemonStatus => ({
    pid: process.pid,
    version: CLI_VERSION,
    agentVersion: AGENT_VERSION,
    minimalEnv: process.env[MINIMAL_ENV_MARKER] === '1',
    sandbox,
    sites: agent.status(),
    runtimes: agent.runtimes(),
  });

  const handlers: Record<string, ControlHandler> = {
    status: async () => status(),
    reload: async () => reload(),
    /** `uncage sites revoke`: the link stops (its runs end) before the site's files are deleted. */
    revoke: async (args) => {
      const key = stringArg(args, 'siteKey');
      return serial(async () => {
        await agent.removeSite(key);
        try {
          await revokeSite({ home, siteKey: key, secrets: ctx.secrets, grants: ctx.grants, fetch: hubFetch });
        } catch (e) {
          // The site is still (partly) connected here: link it again rather than leave it down.
          const site = (await loadSiteOptions(home, ctx.secrets, localOpt).catch(() => [])).find((s) => siteKey(s.hubUrl) === key);
          if (site) await agent.addSite(site).catch((err: unknown) => logger.warn('could not link the site again', { site: key, error: errorMessage(err) }));
          logger.warn('revoke failed; the site stays connected', { site: key, error: errorMessage(e) });
          throw e;
        }
        logger.info('site revoked', { site: key });
        return { revoked: key };
      });
    },
    /**
     * `uncage sites accept`: the CLI showed the capabilities and the person accepted them in its
     * terminal; the daemon accepts exactly that manifest hash (confirm mode `none`).
     */
    accept: async (args) => {
      const key = stringArg(args, 'siteKey');
      const acceptHash = typeof args.acceptHash === 'string' ? args.acceptHash : undefined;
      return serial(async () => {
        try {
          const outcome = await acceptSite({
            home,
            siteKey: key,
            secrets: ctx.secrets,
            grants: ctx.grants,
            ...(acceptHash !== undefined && { acceptHash }),
            runtimes: [],
            sandbox,
            fetch: hubFetch,
          });
          return { outcome };
        } finally {
          // A manifest refused outright disconnects a site that never had a grant: drop its link too.
          if (!(await listSites(home)).some((s) => s.siteKey === key)) await agent.removeSite(key);
        }
      });
    },
  };
  if (testMode()) handlers['debug.env'] = async () => ({ names: Object.keys(process.env).sort() });

  let control: ControlServer;
  try {
    control = await startControlServer({ home, handlers, logger });
    await reload();
  } catch (e) {
    await agent.stop();
    throw e;
  }

  let watcher: FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;
  if (o.test?.watch !== false) {
    try {
      // Another process connected or forgot a site: pick it up even if it did not call `reload`.
      watcher = watch(agentDir(home), (_event, file) => {
        if (file !== 'sites.json') return;
        clearTimeout(timer);
        timer = setTimeout(() => void reload().catch((e: unknown) => logger.warn('reload failed', { error: errorMessage(e) })), 200);
      });
      watcher.on('error', () => undefined);
    } catch (e) {
      logger.warn('cannot watch sites.json; new sites are linked on reload', { error: errorMessage(e) });
    }
  }

  let stopping: Promise<void> | undefined;
  return {
    agent,
    control,
    status,
    reload,
    stop: () =>
      (stopping ??= (async () => {
        clearTimeout(timer);
        watcher?.close();
        await control.close().catch(() => undefined);
        await chain;
        await agent.stop();
      })()),
  };
}

/**
 * The daemon of `uncage agent` and `uncage serve`: re-execs with the minimal environment if the
 * command has not already (refusing to start on a Node that cannot), starts it (`startDaemon`), and
 * on SIGINT / SIGTERM stops the agent, removes the socket and exits 0.
 */
export async function runDaemon(o: DaemonOptions): Promise<never> {
  const logger = o.logger ?? createLogger();
  await reexecDaemon({ home: o.ctx.home, config: o.ctx.config, ...(o.test?.execve !== undefined && { execve: o.test.execve }) });
  const daemon = await startDaemon({ ...o, logger });
  const st = daemon.status();
  logger.info('agent running', { pid: st.pid, version: st.version, sites: st.sites.map((s) => s.site), sandbox: st.sandbox, foreground: o.foreground });
  if (o.ctx.secretWarning) logger.warn(o.ctx.secretWarning);
  const signal = await new Promise<NodeJS.Signals>((resolve) => {
    process.once('SIGINT', () => resolve('SIGINT'));
    process.once('SIGTERM', () => resolve('SIGTERM'));
  });
  logger.info('stopping', { signal });
  await daemon.stop();
  process.exit(0);
}
