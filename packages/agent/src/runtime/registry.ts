import { RuntimeCapabilitiesSchema, type Runtime, type RuntimeCapabilities, type RuntimeInfo } from '@uncage/protocol';
import { silentLogger, type AgentLogger } from '../logger.js';
import type { RuntimeSource } from './load.js';

const DEFAULT_TIMEOUT_MS = 15_000;
/** Longest runtime `reason` (and `hint`) kept: it travels in the hello body, which the hub caps (64 KiB). */
export const MAX_REASON_CHARS = 512;

type Entry = { info: RuntimeInfo; runtime?: Runtime; caps?: RuntimeCapabilities };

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
 * The runtimes this agent can host. Each source is loaded, probed and asked for its capabilities in
 * isolation (§7.3), each step bounded by the timeout: a throw, a timeout, `available: false`, a
 * `meta.id` other than the source's id (`id mismatch`) or capabilities that fail the protocol schema
 * (`invalid capabilities: <first issue>`) mark only that runtime unavailable, with a `reason`. A
 * second source with an id already seen is unavailable and never loaded.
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

  /** Load, probe and read the capabilities of every source concurrently. Never rejects. */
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
          const entry = await this.loadOne(s);
          this.logger.info('runtime: loaded', { runtime: s.id, available: entry.info.available, reason: entry.info.reason });
          return entry;
        } catch (e) {
          const reason = reasonOf(e);
          this.logger.warn('runtime: unavailable', { runtime: s.id, reason });
          return { info: { id: s.id, available: false, reason } };
        }
      }),
    );
  }

  private async loadOne(s: RuntimeSource): Promise<Entry> {
    const step = <T>(f: () => T | Promise<T>): Promise<T> => within(Promise.resolve().then(f), this.timeoutMs);
    const runtime = await step(() => s.load());
    if (runtime.meta.id !== s.id) throw new Error(`id mismatch: the runtime says "${clip(String(runtime.meta.id))}"`);
    const probe = await step(() => runtime.probe());
    const info: RuntimeInfo = { id: s.id, available: probe.available === true };
    if (typeof runtime.meta.displayName === 'string') info.displayName = clip(runtime.meta.displayName);
    if (probe.version !== undefined) info.version = clip(String(probe.version));
    if (probe.login !== undefined) info.login = probe.login;
    if (!info.available) info.reason = clip(String(probe.reason ?? 'unavailable'));
    else if (probe.reason !== undefined) info.reason = clip(String(probe.reason));
    if (probe.hint !== undefined) info.hint = clip(String(probe.hint));
    if (!info.available) return { info };
    const raw = await step(() => runtime.capabilities());
    const parsed = RuntimeCapabilitiesSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      throw new Error(`invalid capabilities: ${where}${issue?.message ?? 'unknown issue'}`);
    }
    const caps = parsed.data as RuntimeCapabilities;
    return { info: { ...info, capabilities: caps }, runtime, caps };
  }

  /** The loaded, available runtime with this id, with its validated capabilities. */
  get(id: string): { runtime: Runtime; caps: RuntimeCapabilities } | undefined {
    const e = this.entries.find((x) => x.info.id === id && x.runtime);
    return e?.runtime && e.caps ? { runtime: e.runtime, caps: e.caps } : undefined;
  }

  /** Every source's status, in source order. */
  describe(): RuntimeInfo[] {
    return this.entries.map((e) => ({ ...e.info }));
  }
}
