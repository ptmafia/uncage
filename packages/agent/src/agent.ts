import { homedir, hostname, release } from 'node:os';
import type { RuntimeInfo } from '@uncage/protocol';
import pkg from '../package.json' with { type: 'json' };
import type { GrantGuard } from './grants.js';
import { silentLogger, type AgentLogger } from './logger.js';
import { siteKey } from './paths.js';
import { defaultRunEnvironment, type RunEnvironment } from './runtime/environment.js';
import type { RuntimeSource } from './runtime/load.js';
import { RuntimeRegistry } from './runtime/registry.js';
import { SiteLink, type SiteLinkOptions, type SiteOptions, type SiteStatus } from './site-link.js';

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
   * Where runs execute (workspace, scratch and state dirs, child environment, shell, sandbox).
   * Default `defaultRunEnvironment({ home })`; phase 4 builds one from the grant and the sandbox.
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
  /** Loads the runtimes once, then starts every site link (resolves once each loop has started, not once connected). */
  start(): Promise<void>;
  /** Stops every site link (active runs end as `run.incomplete`, queued reports flushed best-effort). */
  stop(): Promise<void>;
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
  const logger = opts.logger ?? silentLogger;
  const home = opts.home ?? homedir();
  const registry = new RuntimeRegistry(opts.runtimes, logger);
  const environment = opts.environment ?? defaultRunEnvironment({ home });
  const hello = {
    agentVersion: opts.agentVersion ?? AGENT_VERSION,
    name: opts.name ?? hostname(),
    os: opts.os ?? `${process.platform} ${release()}`,
  };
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
        ...(opts.outbox && { outbox: opts.outbox }),
        ...(opts.fetch && { fetch: opts.fetch }),
        ...(opts.link?.backoff && { backoff: opts.link.backoff }),
        ...(opts.link?.flushDelayMs !== undefined && { flushDelayMs: opts.link.flushDelayMs }),
      }),
  );
  let starting: Promise<void> | undefined;
  return {
    start() {
      starting ??= (async () => {
        await registry.load();
        await Promise.all(links.map((l) => l.start()));
      })();
      return starting;
    },
    async stop() {
      await starting?.catch(() => {});
      await Promise.all(links.map((l) => l.stop()));
    },
    status: () => links.map((l) => l.status()),
    runtimes: () => registry.describe(),
  };
}
