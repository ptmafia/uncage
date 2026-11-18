import { silentLogger, type AgentLogger } from '../logger.js';
import type { HostedRuntime, RuntimeInfo, RuntimeSource } from './types.js';

const DEFAULT_TIMEOUT_MS = 15_000;
/** Longest runtime `reason` kept: it travels in the hello body, which the hub caps (64 KiB). */
export const MAX_REASON_CHARS = 512;

type Entry = { info: RuntimeInfo; runtime?: HostedRuntime };

const clip = (s: string): string => (s.length > MAX_REASON_CHARS ? `${s.slice(0, MAX_REASON_CHARS - 3)}...` : s);
const reasonOf = (e: unknown): string => clip(e instanceof Error ? e.message : String(e));

/** Reject with `timed out after <ms>ms` unless `p` settles first. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Phase-2 internal runtime interface (unstable; its runtime seam is replaced by the protocol
 * `Runtime` contract in phase 3).
 *
 * The runtimes this agent can host. Each source is loaded and probed in isolation (§7.3): a throw
 * from `load` or `probe`, a timeout, or `available: false` marks only that runtime unavailable,
 * with a `reason`. A second source with an id already seen is unavailable and never loaded.
 */
export class RuntimeRegistry {
  private entries: Entry[] = [];
  private readonly logger: AgentLogger;
  private readonly timeoutMs: number;

  constructor(
    private readonly sources: RuntimeSource[],
    logger?: AgentLogger,
    opts: { timeoutMs?: number } = {},
  ) {
    this.logger = logger ?? silentLogger;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Load and probe every source concurrently (each bounded by the timeout). Never rejects. */
  async load(): Promise<void> {
    const seen = new Set<string>();
    this.entries = await Promise.all(
      this.sources.map(async (s): Promise<Entry> => {
        if (seen.has(s.id)) {
          this.logger.warn('runtime: duplicate id, ignored', { runtime: s.id });
          return { info: { id: s.id, available: false, reason: 'duplicate runtime id' } };
        }
        seen.add(s.id);
        try {
          const runtime = await within(
            Promise.resolve().then(() => s.load()),
            this.timeoutMs,
          );
          const probe = await within(
            Promise.resolve().then(() => runtime.probe()),
            this.timeoutMs,
          );
          const info: RuntimeInfo = { id: s.id, available: probe.available === true };
          if (probe.version !== undefined) info.version = clip(String(probe.version));
          if (!info.available) info.reason = clip(String(probe.reason ?? 'unavailable'));
          else if (probe.reason !== undefined) info.reason = clip(String(probe.reason));
          this.logger.info('runtime: loaded', { runtime: s.id, available: info.available, reason: info.reason });
          return info.available ? { info, runtime } : { info };
        } catch (e) {
          const reason = reasonOf(e);
          this.logger.warn('runtime: unavailable', { runtime: s.id, reason });
          return { info: { id: s.id, available: false, reason } };
        }
      }),
    );
  }

  /** The loaded, available runtime with this id. */
  get(id: string): HostedRuntime | undefined {
    return this.entries.find((e) => e.info.id === id && e.runtime)?.runtime;
  }

  /** Every source's status, in source order. */
  describe(): RuntimeInfo[] {
    return this.entries.map((e) => ({ ...e.info }));
  }
}
