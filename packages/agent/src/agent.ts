import { open, readFile, rm } from 'node:fs/promises';
import { homedir, hostname, release } from 'node:os';
import { join } from 'node:path';
import type { RuntimeInfo } from '@uncage/protocol';
import pkg from '../package.json' with { type: 'json' };
import { ensureDir } from './fsutil.js';
import type { GrantGuard } from './grants.js';
import { silentLogger, type AgentLogger } from './logger.js';
import { agentDir, siteKey } from './paths.js';
import type { RunEnvironment } from './runtime/environment.js';
import type { RuntimeSource } from './runtime/load.js';
import { RuntimeRegistry } from './runtime/registry.js';
import { removeSite } from './pairing/sites.js';
import { sandboxedRunEnvironment } from './sandbox/environment.js';
import type { SecretStore } from './secrets/index.js';
import { SiteLink, type GrantPendingEvent, type SiteLinkOptions, type SiteOptions, type SiteStatus } from './site-link.js';
import type { GrantStore } from './trust/grant-store.js';

/** This package's version, sent in `hello` by default. */
export const AGENT_VERSION: string = pkg.version;

export type AgentOptions = {
  /** Default `os.homedir()`; state lives under `<home>/.uncage`. */
  home?: string;
  /** The hubs to connect to; two sites may not share a `siteKey`. */
  sites: SiteOptions[];
  runtimes: RuntimeSource[];
  grants: GrantGuard;
  /**
   * Where manifests awaiting local confirmation are stored (the guard's `GrantStore`). Without it a
   * site's new manifest is never fetched.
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
  /** Default `os.hostname()`. */
  name?: string;
  /** Default `${process.platform} ${os.release()}`. */
  os?: string;
  /** Default this package's version. */
  agentVersion?: string;
  outbox?: { maxBytes?: number; maxAgeMs?: number };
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
  status(): SiteStatus[];
  /** Every runtime source's status (empty until `start()` has loaded them). */
  runtimes(): RuntimeInfo[];
};

/** Agent lock files held by this process. */
const heldLocks = new Set<string>();

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Takes `<home>/.uncage/agent.lock` (a pid file, 0600), so one agent at a time owns the home's run
 * dirs. A lock whose process is gone is taken over. Returns its release, or null when another live
 * agent (another process, or another agent of this process) holds it, or it cannot be written.
 */
async function takeAgentLock(home: string, logger: AgentLogger): Promise<(() => Promise<void>) | null> {
  const file = join(agentDir(home), 'agent.lock');
  if (heldLocks.has(file)) {
    logger.warn('another agent in this process uses this home; run dirs are not swept', { lock: file });
    return null;
  }
  try {
    await ensureDir(agentDir(home));
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fh = await open(file, 'wx', 0o600);
        try {
          await fh.writeFile(`${process.pid}\n`);
        } finally {
          await fh.close();
        }
        heldLocks.add(file);
        return async () => {
          heldLocks.delete(file);
          const holder = await readFile(file, 'utf8').catch(() => '');
          if (holder.trim() === String(process.pid)) await rm(file, { force: true }).catch(() => {});
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      const holder = Number.parseInt((await readFile(file, 'utf8').catch(() => '')).trim(), 10);
      if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && pidAlive(holder)) {
        logger.warn('another agent process uses this home; run dirs are not swept', { lock: file, pid: holder });
        return null;
      }
      // Stale: its process is gone (a crash), or it names this process without being held here.
      await rm(file, { force: true });
    }
  } catch (e) {
    logger.warn('could not take the agent lock; run dirs are not swept', { lock: file, error: e instanceof Error ? e.message : String(e) });
  }
  return null;
}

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
  const logger = opts.logger ?? silentLogger;
  const home = opts.home ?? homedir();
  const registry = new RuntimeRegistry(opts.runtimes, logger);
  const store = opts.grantStore;
  const environment =
    opts.environment ??
    sandboxedRunEnvironment({ home, grants: { manifest: async (site) => (store ? ((await store.get(site))?.manifest ?? null) : null) } });
  const hello = {
    agentVersion: opts.agentVersion ?? AGENT_VERSION,
    name: opts.name ?? hostname(),
    os: opts.os ?? `${process.platform} ${release()}`,
  };
  const { grantStore, secrets } = opts;
  const links = opts.sites.map(
    (site) =>
      new SiteLink({
        site,
        home,
        registry,
        environment,
        guard: opts.grants,
        hello,
        logger,
        ...(grantStore && { grants: grantStore }),
        ...(opts.onGrantPending && { onGrantPending: opts.onGrantPending }),
        ...(grantStore && secrets && { onRevoked: (siteKey: string) => removeSite({ home, siteKey, secrets, grants: grantStore }) }),
        ...(opts.outbox && { outbox: opts.outbox }),
        ...(opts.fetch && { fetch: opts.fetch }),
        ...(opts.link?.backoff && { backoff: opts.link.backoff }),
        ...(opts.link?.flushDelayMs !== undefined && { flushDelayMs: opts.link.flushDelayMs }),
      }),
  );
  // A tampered or unsigned grant is audited in the site's own log (review B6, ledger X14).
  const linkOf = new Map(links.map((l, i) => [siteKey(opts.sites[i]!.hubUrl), l]));
  grantStore?.wireAudit((key, e) => linkOf.get(key)?.appendAudit(e));
  let starting: Promise<void> | undefined;
  let releaseLock: (() => Promise<void>) | null = null;
  return {
    start() {
      starting ??= (async () => {
        await registry.load();
        releaseLock = await takeAgentLock(home, logger);
        const sweepRuns = releaseLock !== null;
        await Promise.all(links.map((l) => l.start({ sweepRuns })));
      })();
      return starting;
    },
    async stop() {
      await starting?.catch(() => {});
      await Promise.all(links.map((l) => l.stop()));
      const release = releaseLock;
      releaseLock = null;
      await release?.();
    },
    status: () => links.map((l) => l.status()),
    runtimes: () => registry.describe(),
  };
}
