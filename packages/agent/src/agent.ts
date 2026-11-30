import { homedir, hostname, release } from 'node:os';
import type { ProtocolRange, RuntimeInfo } from '@uncage/protocol';
import pkg from '../package.json' with { type: 'json' };
import type { GrantGuard } from './grants.js';
import { takeAgentLock } from './lock.js';
import { silentLogger, type AgentLogger } from './logger.js';
import { siteKey, workspaceDir } from './paths.js';
import type { RunEnvironment } from './runtime/environment.js';
import type { RuntimeSource } from './runtime/load.js';
import { RuntimeRegistry } from './runtime/registry.js';
import { removeSite } from './pairing/sites.js';
import { sandboxedRunEnvironment, sweepSocketDirs } from './sandbox/environment.js';
import type { SecretStore } from './secrets/index.js';
import { SiteLink, type GrantPendingEvent, type SiteLinkOptions, type SiteOptions, type SiteStatus } from './site-link.js';
import type { GrantStore } from './trust/grant-store.js';
import { createGrantGuard } from './trust/guard.js';

/** This package's version, sent in `hello` by default. */
export const AGENT_VERSION: string = pkg.version;

export type AgentOptions = {
  /** Default `os.homedir()`; state lives under `<home>/.uncage`. */
  home?: string;
  /** The hubs to connect to; two sites may not share a `siteKey`. */
  sites: SiteOptions[];
  runtimes: RuntimeSource[];
  /**
   * The guard deciding every command and runtime action. Only without `grantStore` (tests, embedders
   * with their own policy); with `grantStore` the agent builds the guard itself (`createGrantGuard`
   * over that store, with each runtime's model hosts from the loaded runtimes), so the guard and the
   * manifests the links store can never disagree (review A12). Passing both throws.
   */
  grants?: GrantGuard;
  /**
   * The signed grants and the manifests awaiting local confirmation. The agent's guard reads it, and
   * the links store a site's new manifest in it as pending. Without it a site's new manifest is never
   * fetched.
   */
  grantStore?: GrantStore;
  /**
   * The secret store holding the machine tokens. With `grantStore`, a site the hub revoked is
   * forgotten locally (`removeSite`: token, grant, pending manifest, registry entry).
   */
  secrets?: SecretStore;
  /** A site's new manifest awaits local confirmation (`uncage sites accept <site>`). */
  onGrantPending?: (e: GrantPendingEvent) => void;
  /**
   * Where runs execute (workspace, scratch and state dirs, child environment, shell, sandbox).
   * Default `sandboxedRunEnvironment`: the OS sandbox and egress proxy, built from each site's
   * accepted grant in `grantStore` (without one, no site has a grant: shell `none`, only the site
   * origin and model hosts reachable).
   */
  environment?: RunEnvironment;
  /**
   * A site's workspace (by site key) instead of `<home>/Uncage/<siteKey>`, e.g. the folder
   * `uncage serve --workspace` names; return the default for sites you do not map. The grant guard's
   * file checks and the default environment use it; an `environment` you pass must be built with the
   * same mapping (`sandboxedRunEnvironment({ workspaceOf })`). A dir other than the default must be
   * an absolute real path and is refused on every run when it is the home or an ancestor of it, or
   * contains or lies inside a tree no run may use (`checkWorkspaceDir`).
   */
  workspaceOf?: (siteKey: string) => string;
  /** Default `os.hostname()`. */
  name?: string;
  /** Default `${process.platform} ${os.release()}`. */
  os?: string;
  /** Default this package's version. */
  agentVersion?: string;
  /** Override the supported protocol range for version-skew tests. */
  protocolRange?: ProtocolRange;
  outbox?: { maxBytes?: number; maxAgeMs?: number };
  /**
   * Each site's spool of oversized report fields waiting for upload. Past `maxBytes` (default
   * 512 MiB) the oldest entries are evicted; each evicted field is reported like an upload that failed
   * after its retries (preview kept, marked truncated, the run ends `run.incomplete`).
   */
  spool?: { maxBytes?: number };
  logger?: AgentLogger;
  fetch?: typeof fetch;
  /**
   * Connection tuning passed to every site link: reconnect `backoff` (default 250 ms to 30 s) and
   * `flushDelayMs` (default 20 ms). Mainly for tests that need fast reconnection.
   */
  link?: Pick<SiteLinkOptions, 'backoff' | 'flushDelayMs'>;
};

export type Agent = {
  /**
   * Loads the runtimes once, takes the agent lock (`<home>/.uncage/agent.lock`) and starts every site
   * link (resolves once each loop has started, not once connected). Only while holding the lock
   * does a link remove the run scratch dirs a crashed process left behind.
   */
  start(): Promise<void>;
  /**
   * Stops every site link (active runs end as `run.incomplete`, queued reports flushed best-effort),
   * then releases the agent lock. Resolves once every run's backend has exited or `STOP_WAIT_MS`
   * passed, and its environment is cleaned up.
   */
  stop(): Promise<void>;
  /**
   * Starts a link for a site connected while the agent runs (another process paired it). Before
   * `start()` the site is only added (started with the others). Rejects with code `already_running`
   * when a site with its `siteKey` is linked, `stopped` after `stop()`. A link of that `siteKey` the hub
   * revoked (or whose token it refused) is replaced: that is a re-pair.
   */
  addSite(site: SiteOptions): Promise<void>;
  /**
   * Stops and forgets the link of `siteKey` (its active runs end `run.incomplete`, queued reports
   * flushed best-effort), waiting for its runs' backends like `stop()` does. Unknown keys are a no-op.
   * The site's files are left alone (`removeSite` / `revokeSite` forget it locally).
   */
  removeSite(siteKey: string): Promise<void>;
  status(): SiteStatus[];
  /** Every runtime source's status (empty until `start()` has loaded them). */
  runtimes(): RuntimeInfo[];
};

/** An agent connecting one machine's runtimes to one or more hubs. Throws if two sites share a `siteKey`. */
export function createAgent(opts: AgentOptions): Agent {
  const seen = new Map<string, string>();
  for (const site of opts.sites) {
    const key = siteKey(site.hubUrl);
    const prev = seen.get(key);
    if (prev !== undefined) {
      throw new Error(`sites ${prev} and ${site.hubUrl} share the site key "${key}"; use one entry per host`);
    }
    seen.set(key, site.hubUrl);
  }
  if (opts.grants && opts.grantStore) {
    throw new Error('pass either grants or grantStore: with a grant store the agent builds its own guard from it');
  }
  const logger = opts.logger ?? silentLogger;
  const home = opts.home ?? homedir();
  const registry = new RuntimeRegistry(opts.runtimes, logger);
  const workspaceOf = (key: string): string => opts.workspaceOf?.(key) ?? workspaceDir(home, key);
  const { grantStore, secrets } = opts;
  const guard: GrantGuard | undefined =
    opts.grants ??
    (grantStore &&
      createGrantGuard({
        store: grantStore,
        siteKeyOf: (s) => s,
        workspaceOf,
        // The model hosts each loaded runtime declares (review B6).
        runtimeHostsOf: (id) => registry.get(id)?.runtime.meta.modelHosts ?? [],
      }));
  if (!guard) throw new Error('createAgent needs grants or grantStore');
  const environment =
    opts.environment ??
    sandboxedRunEnvironment({
      home,
      grants: { manifest: async (site) => (grantStore ? ((await grantStore.get(site))?.manifest ?? null) : null) },
      ...(opts.workspaceOf && { workspaceOf }),
    });
  const hello = {
    agentVersion: opts.agentVersion ?? AGENT_VERSION,
    name: opts.name ?? hostname(),
    os: opts.os ?? `${process.platform} ${release()}`,
  };
  const makeLink = (site: SiteOptions) =>
    new SiteLink({
      site,
      home,
      registry,
      environment,
      guard,
      hello,
      logger,
      ...(opts.protocolRange && { protocolRange: opts.protocolRange }),
      ...(grantStore && { grants: grantStore }),
      ...(opts.onGrantPending && { onGrantPending: opts.onGrantPending }),
      ...(grantStore && secrets && { onRevoked: (siteKey: string) => removeSite({ home, siteKey, secrets, grants: grantStore }) }),
      ...(opts.outbox && { outbox: opts.outbox }),
      ...(opts.spool && { spool: opts.spool }),
      ...(opts.fetch && { fetch: opts.fetch }),
      ...(opts.link?.backoff && { backoff: opts.link.backoff }),
      ...(opts.link?.flushDelayMs !== undefined && { flushDelayMs: opts.link.flushDelayMs }),
    });
  /** The links by site key, in the order they were added. */
  const links = new Map<string, SiteLink>(opts.sites.map((site) => [siteKey(site.hubUrl), makeLink(site)]));
  // A tampered or unsigned grant is audited in the site's own log (review B6, ledger X14).
  grantStore?.wireAudit((key, e) => links.get(key)?.appendAudit(e));

  let phase: 'new' | 'started' | 'stopped' = 'new';
  let releaseLock: (() => Promise<void>) | null = null;
  /** start, stop, addSite and removeSite run one at a time, in call order. */
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
  let starting: Promise<void> | undefined;
  const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

  return {
    start() {
      starting ??= serial(async () => {
        if (phase !== 'new') return;
        await registry.load();
        releaseLock = await takeAgentLock(home, logger);
        const sweepRuns = releaseLock !== null;
        // Bridge socket dirs a crashed run left in the temp dir (review B12; only dead pids' ones).
        await sweepSocketDirs(logger).catch(() => {});
        phase = 'started';
        await Promise.all([...links.values()].map((l) => l.start({ sweepRuns })));
      });
      return starting;
    },
    stop() {
      return serial(async () => {
        if (phase === 'stopped') return;
        phase = 'stopped';
        await Promise.all([...links.values()].map((l) => l.stop()));
        const release = releaseLock;
        releaseLock = null;
        await release?.();
      });
    },
    addSite(site) {
      return serial(async () => {
        const key = siteKey(site.hubUrl);
        if (phase === 'stopped') throw coded('stopped', 'the agent has stopped');
        const old = links.get(key);
        if (old && old.status().state !== 'revoked') throw coded('already_running', `a link for site "${key}" is already running`);
        // A link the hub revoked (or whose token it refused) has stopped for good: a re-pair replaces it
        // (review M2).
        if (old) {
          await old.stop();
          links.delete(key);
        }
        const link = makeLink(site);
        links.set(key, link);
        if (phase === 'started') {
          logger.info('site added', { site: key });
          await link.start({ sweepRuns: releaseLock !== null });
        }
      });
    },
    removeSite(key) {
      return serial(async () => {
        const link = links.get(key);
        if (!link) return;
        await link.stop();
        links.delete(key);
        if (phase === 'started') logger.info('site removed', { site: key });
      });
    },
    status: () => [...links.values()].map((l) => l.status()),
    runtimes: () => registry.describe(),
  };
}
