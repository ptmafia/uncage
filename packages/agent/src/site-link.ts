import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CapabilityManifestSchema, PROTOCOL, manifestHash, type AgentHelloRequest, type GrantStatus, type ProtocolRange, type Report } from '@uncage/protocol';
import { z } from 'zod';
import { AuditLog, type AuditInput } from './audit.js';
import { processCommand, type CommandDeps } from './commands.js';
import { Spool } from './files.js';
import type { GrantGuard } from './grants.js';
import type { AgentLogger } from './logger.js';
import { Outbox, type OutgoingReport } from './outbox.js';
import { siteDir, siteKey } from './paths.js';
import { defaultRunEnvironment, type RunEnvironment } from './runtime/environment.js';
import { RuntimeHost, type ReportSink } from './runtime/host.js';
import type { RuntimeRegistry } from './runtime/registry.js';
import { SiteState } from './state.js';
import { fileStamp, type GrantStore } from './trust/grant-store.js';
import { hubFiles, type HubFiles } from './transport/files.js';
import { errorFromStatus, resolveToken, tryJson, unavailable } from './transport/types.js';
import {
  TransportError,
  autoTransport,
  defaultWsUrl,
  httpTransport,
  wsTransport,
  type AgentTransport,
  type TokenSource,
} from './transport/index.js';

/** One hub the agent connects to. */
export type SiteOptions = {
  /** The hub's base URL including its base path, e.g. `https://site.example/uncage`. */
  hubUrl: string;
  token: TokenSource;
  /** Default `auto` (WebSocket when offered, else HTTP). */
  transport?: 'auto' | 'ws' | 'http';
  /** Default `defaultWsUrl(hubUrl)`. */
  wsUrl?: string;
};

export type SiteLinkOptions = {
  site: SiteOptions;
  /** The agent's home directory; state lives under `<home>/.uncage/sites/<siteKey>`. */
  home: string;
  /** Shared by every site; must be loaded before `start()`. */
  registry: RuntimeRegistry;
  /** Where runs execute. Default `defaultRunEnvironment({ home })`. */
  environment?: RunEnvironment;
  guard: GrantGuard;
  hello: Omit<AgentHelloRequest, 'runtimes' | 'protocol'>;
  protocolRange?: ProtocolRange;
  outbox?: { maxBytes?: number; maxAgeMs?: number };
  /** The site's spool bound (default 512 MiB); see `AgentOptions.spool`. */
  spool?: { maxBytes?: number };
  logger: AgentLogger;
  fetch?: typeof fetch;
  /** Reconnect backoff (exponential, full jitter). Default 250 ms to 30 s. */
  backoff?: { minMs: number; maxMs: number };
  /** How long the flush loop waits after the first new report, to batch. Default 20 ms. */
  flushDelayMs?: number;
  /**
   * Uploads of a spilled field that fail transiently (network, timeout, 5xx, 408/429) are retried with
   * `backoff`. After `maxAttempts` failures that happened while the hub otherwise answered (a pull
   * answered or a batch was acked since the previous failure), the field falls back inline (truncated,
   * the run `run.incomplete`). While the hub is down entirely nothing is counted. Default 10.
   */
  spillRetry?: { maxAttempts: number };
  /**
   * Where a manifest the hub serves but the user has not accepted is kept (pending). Without it the
   * link never fetches the hub's manifest (`grantUpdate` only makes the guard re-read).
   */
  grants?: GrantStore;
  /** A new manifest awaits local confirmation (`uncage sites accept`); called after it was stored. */
  onGrantPending?: (e: GrantPendingEvent) => void;
  /**
   * The hub revoked this machine (a `revoke` command, or a 401 `machine_revoked`; never a plain
   * `unauthorized`, ledger X10): forget the site locally (`removeSite`). Called once, after the link stopped.
   */
  onRevoked?: (siteKey: string) => Promise<void>;
};

/** A manifest the hub serves was stored as pending: what it is and what it would replace. */
export type GrantPendingEvent = {
  site: string;
  origin: string | undefined;
  version: number;
  hash: string;
  /** The accepted grant's manifest hash, null when the site has none. */
  acceptedHash: string | null;
};

const ServedManifestSchema = z.looseObject({ manifest: CapabilityManifestSchema, manifestHash: z.string() });

/** What a site link is doing. */
export type SiteStatus = {
  site: string;
  hubUrl: string;
  state: 'starting' | 'online' | 'offline' | 'revoked' | 'incompatible' | 'stopped';
  transport?: 'http' | 'ws';
  lastError?: string;
  outbox: ReturnType<Outbox['stats']>;
  activeRuns: number;
};

const STOP_FLUSH_MS = 2000;
/** Longest stop() waits for a command being processed before it stops the runs anyway. */
const STOP_COMMAND_MS = 5000;

/** Thrown by the pull loop after a `revoke` command. */
class Revoked extends Error {
  constructor() {
    super('the hub revoked this machine');
  }
}

const shortError = (e: unknown): string => {
  const m = e instanceof Error ? e.message : String(e);
  return m.length > 200 ? `${m.slice(0, 197)}...` : m;
};

/** Resolves after `ms`, or as soon as `signal` aborts. */
/** `{ origin }` of the site (its hub's URL origin: the hub runs inside the site), or `{}` when unparsable. */
function originOf(hubUrl: string): { origin?: string } {
  try {
    const origin = new URL(hubUrl).origin;
    return origin === 'null' ? {} : { origin };
  } catch {
    return {};
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Resolves `true` when `p` settles within `ms`, else `false` after `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    p.then(
      () => true,
      () => true,
    ),
    new Promise<false>((r) => (timer = setTimeout(() => r(false), ms))),
  ]);
  clearTimeout(timer);
  return settled;
}

type Session = { pull: AbortController; flush: AbortController; pulling?: Promise<void> };

/**
 * The agent's connection to one hub: owns the site's state, audit log, outbox and runtime host,
 * and runs `hello` → (pull loop ‖ flush loop) until a transport error, then reconnects with backoff.
 *
 * `unauthorized` or a `revoke` command ends the link for good as `revoked`; `incompatible` as
 * `incompatible`. The pull and flush loops share one transport; when one fails the other is
 * aborted and awaited before the next `hello`, so `Outbox.adopt` never runs with a post pending.
 *
 * Only a `revoke` command or a 401 `machine_revoked` calls `onRevoked` (the site is forgotten); a
 * plain `unauthorized` keeps everything and invalidates a cached token (ledger X10/X29).
 *
 * Grants (ledger X8): `hello` reports `guard.status()`; when the hub serves another manifest (hello's
 * `manifest.hash`, or a `grantUpdate` command), the link fetches `GET /agent/manifest`, checks its
 * hash, stores it as pending in `grants`, calls `onGrantPending`, `guard.refresh` and reports the new
 * status (`POST /agent/grant`).
 */
/** Retry state of a spool entry whose upload failed transiently. */
type SpillRetry = {
  failures: number;
  /** Failures that count toward `spillRetry.maxAttempts` (the hub answered in between). */
  counted: number;
  /** `progress` at the previous failure. */
  progressSeen: number;
  nextAt: number;
  /** Chunks the hub accepted (a retry sends only the rest). */
  sent: Set<number>;
};

export class SiteLink {
  private readonly o: SiteLinkOptions;
  private readonly key: string;
  private readonly dir: string;
  private readonly backoff: { minMs: number; maxMs: number };
  private readonly flushDelayMs: number;

  private st: SiteStatus['state'] = 'starting';
  private transportKind: 'http' | 'ws' | undefined;
  private lastError: string | undefined;

  private state!: SiteState;
  private outbox!: Outbox;
  private spool!: Spool;
  private files!: HubFiles;
  /** Set while a spill is being written: later reports queue behind it, so the outbox keeps their order. */
  private spillTail: Promise<void> | undefined;
  /** Spool entries whose upload failed transiently, by file id (in memory: a restart retries afresh). */
  private readonly spillRetries = new Map<string, SpillRetry>();
  /** Bumped whenever the hub answers a pull or acks a batch (the hub is up). */
  private progress = 0;
  private audit!: AuditLog;
  private host!: RuntimeHost;
  private transport!: AgentTransport;
  private deps!: CommandDeps;

  private starting: Promise<void> | undefined;
  private loop: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  /** No new pulls (stop in progress). */
  private draining = false;
  /** The loop must end (stopped, abandoned, revoked or incompatible). */
  private halted = false;
  /** Reports are no longer accepted (crash simulation). */
  private abandoned = false;
  private readonly halt = new AbortController();
  private session: Session | undefined;
  private readonly wakers = new Set<() => void>();
  /** Failed connection attempts since the last progress (a pull answered or a batch acked). */
  private attempt = 0;
  /** The grant and pending files' stamps when the guard and environment last read them (review B3). */
  private grantStamp: string | null = null;
  /** The first successful hello has decided whether this process starts with a replay floor. */
  private floorChecked = false;

  constructor(o: SiteLinkOptions) {
    this.o = o;
    this.key = siteKey(o.site.hubUrl);
    this.dir = siteDir(o.home, this.key);
    this.backoff = o.backoff ?? { minMs: 250, maxMs: 30_000 };
    this.flushDelayMs = o.flushDelayMs ?? 20;
  }

  /**
   * Opens the site's state, audit log and outbox, reports runs left over by a previous process as
   * `run.incomplete` (`agent_restarted`), and starts the connection loop. Resolves once the loop
   * has started (not once connected).
   *
   * With `sweepRuns` (the caller holds the agent lock, so no other agent process uses this home),
   * the run scratch dirs a crashed process left under `<site dir>/runs/` are removed first, before
   * any command is accepted.
   */
  start(o: { sweepRuns?: boolean } = {}): Promise<void> {
    this.starting ??= this.open(o.sweepRuns ?? false);
    return this.starting;
  }

  private async open(sweepRuns: boolean): Promise<void> {
    const { logger } = this.o;
    if (sweepRuns) {
      // No run of this process has started yet: everything here was left by a previous one.
      await rm(join(this.dir, 'runs'), { recursive: true, force: true }).catch((e: unknown) => {
        logger.warn('could not remove run dirs left by a previous agent process', { site: this.key, error: shortError(e) });
      });
    }
    this.state = await SiteState.open(this.dir);
    this.audit = new AuditLog(join(this.dir, 'audit.jsonl'), this.key, {
      onError: (e) => logger.error('audit: write failed', { site: this.key, error: shortError(e) }),
    });
    this.outbox = await Outbox.open(join(this.dir, 'outbox.jsonl'), { ...this.o.outbox, logger });
    // An evicted or unreadable spool entry is reported like an upload that failed after its retries:
    // the report keeps its preview, marked truncated, and its run ends `run.incomplete`; no report
    // names a file that never arrives (review M9, L5-T5).
    const fileGone = async (fileId: string, bytes?: number) => {
      this.spillRetries.delete(fileId);
      const ref = this.outbox.spilledField(fileId);
      if (ref) await this.outbox.unspill(fileId, ref.field, null, bytes ?? ref.bytes);
      this.notify();
    };
    this.spool = await Spool.open(join(this.dir, 'spool'), logger, {
      ...(this.o.spool?.maxBytes !== undefined && { maxBytes: this.o.spool.maxBytes }),
      onEvict: (e) => fileGone(e.fileId, e.bytes),
    });
    for (const id of this.spool.lost()) {
      logger.warn('a spilled report field was lost; its report is sent truncated', { site: this.key, fileId: id });
      await fileGone(id);
    }
    // File bytes always go over HTTP, also when commands and reports use the WebSocket (ledger ruling).
    this.files = hubFiles({ hubUrl: this.o.site.hubUrl, token: this.o.site.token, ...(this.o.fetch && { fetch: this.o.fetch }) });
    const sink: ReportSink = { enqueue: (r) => this.enqueue(r) };
    this.host = new RuntimeHost({
      site: this.key,
      siteKey: this.key,
      ...originOf(this.o.site.hubUrl),
      registry: this.o.registry,
      environment: this.o.environment ?? defaultRunEnvironment({ home: this.o.home }),
      guard: this.o.guard,
      audit: this.audit,
      state: this.state,
      sink,
      logger,
      files: this.files,
    });
    this.deps = { host: this.host, state: this.state, sink, guard: this.o.guard, audit: this.audit, logger };
    await this.host.refreshEnvironment();
    for (const r of this.host.describeRuntimes()) {
      // `shared`: the runtime uses the user's own native state, visible across sites (§6.4, C9).
      if (r.isolation) logger.info('runtime: state isolation', { site: this.key, runtime: r.id, isolation: r.isolation, available: r.available });
    }

    for (const { runId, sessionId } of this.state.activeRuns()) {
      logger.warn('run left over by a previous agent process; reporting it incomplete', { site: this.key, runId });
      // The outbox adds the run's lossy count (reports it dropped) to `droppedReports`.
      await this.enqueue({
        kind: 'event',
        sessionId,
        runId,
        type: 'run.incomplete',
        payload: { runId, reason: 'agent_restarted', droppedReports: 0 },
        at: new Date().toISOString(),
      });
      await this.state.removeRun(runId);
    }

    this.transport = this.makeTransport();
    if (this.halted) return;
    this.loop = this.run().catch((e: unknown) => {
      logger.error('site link loop failed', { site: this.key, error: shortError(e) });
      this.st = 'offline';
      this.lastError = shortError(e);
    });
  }

  /**
   * Stops the link: every active run ends as `run.incomplete` (`agent_stopped`) and its runtime is
   * waited for (each at most `STOP_WAIT_MS`, so its backend has exited before the process may exit;
   * also a run that already ended and whose backend lingers), queued reports are
   * flushed for up to 2 s while online, then the transport is closed. A command being processed is
   * waited for up to 5 s first.
   */
  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async shutdown(): Promise<void> {
    await this.starting?.catch(() => {});
    if (!this.loop) {
      this.halted = true;
      this.st = 'stopped';
      return;
    }
    this.draining = true;
    this.session?.pull.abort();
    // Let a command being processed settle first (bounded: a guard can hang). A startRun that
    // launches after stopAll is still never run: the host is halted then.
    const pulling = this.session?.pulling;
    const stuck = pulling !== undefined && !(await within(pulling, STOP_COMMAND_MS));
    if (!this.halted) {
      await this.host.stopAll('agent_stopped');
      const deadline = Date.now() + STOP_FLUSH_MS;
      while (this.st === 'online' && this.outbox.stats().count > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    // A stuck command holds the loop: do not wait for it a second time.
    await this.end(stuck ? 0 : STOP_COMMAND_MS);
    await this.outbox.flush().catch(() => {});
    await this.audit.flush();
    if (this.st !== 'revoked' && this.st !== 'incompatible') this.st = 'stopped';
  }

  /**
   * @internal Test hook (simulates a crash): ends the loops without reporting or flushing. Active
   * runs are aborted silently and stay in state, so the next start reports them `agent_restarted`.
   */
  async abandon(): Promise<void> {
    await this.starting?.catch(() => {});
    this.abandoned = true;
    this.host?.discardAll();
    await this.end();
    this.st = 'stopped';
  }

  /** Ends the loop and closes the transport; waits up to `loopMs` for the loop to finish. */
  private async end(loopMs = STOP_COMMAND_MS): Promise<void> {
    this.halted = true;
    this.halt.abort();
    this.session?.pull.abort();
    this.session?.flush.abort();
    this.notify();
    await this.transport?.close().catch(() => {});
    // The loop ends at once unless a command is stuck (e.g. a guard check that never answers).
    if (this.loop) await within(this.loop, loopMs);
  }

  status(): SiteStatus {
    return {
      site: this.key,
      hubUrl: this.o.site.hubUrl,
      state: this.st,
      ...(this.transportKind !== undefined && { transport: this.transportKind }),
      ...(this.lastError !== undefined && { lastError: this.lastError }),
      outbox: this.outbox?.stats() ?? { count: 0, bytes: 0, dropped: 0 },
      activeRuns: this.host?.active().length ?? 0,
    };
  }

  // ---- connection loop -------------------------------------------------------------------------

  private makeTransport(): AgentTransport {
    const { site, fetch, logger } = this.o;
    switch (site.transport ?? 'auto') {
      case 'http':
        return httpTransport({ hubUrl: site.hubUrl, token: site.token, ...(fetch && { fetch }) });
      case 'ws':
        return wsTransport({ url: site.wsUrl ?? defaultWsUrl(site.hubUrl), token: site.token, logger });
      case 'auto':
        return autoTransport({
          hubUrl: site.hubUrl,
          token: site.token,
          logger,
          ...(site.wsUrl !== undefined && { wsUrl: site.wsUrl }),
          ...(fetch && { fetch }),
        });
    }
  }

  private async run(): Promise<void> {
    const { logger } = this.o;
    while (!this.halted) {
      try {
        this.grantStamp = await this.grantFilesStamp();
        const grant = await this.grantStatus();
        await this.host.refreshEnvironment();
        const res = await this.transport.hello({
          ...this.o.hello,
          protocol: this.o.protocolRange ?? PROTOCOL,
          runtimes: this.host.describeRuntimes(),
          ...(grant && { grant }),
        });
        if (this.halted) break;
        // The hub serves a manifest other than the one reported: fetch it (a transport failure reconnects).
        if (res.manifest && res.manifest.hash !== grant?.hash) await this.syncManifest();
        if (this.halted) break;
        this.transportKind = this.transport.kind;
        // Nothing is in flight here: the previous session's loops have ended.
        await this.outbox.adopt(res.reportCursor);
        if (res.commandCursorHint < this.state.commandCursor) {
          logger.warn('hub command log is behind the local cursor; reading it again from the start', {
            site: this.key,
            local: this.state.commandCursor,
            hub: res.commandCursorHint,
          });
          // The hub lost its log. Every command in its new log may be one this agent never saw
          // (the hint is the newest seq, not the oldest unseen one), so read it all again; the
          // recent command ids keep already processed ones from running twice, and the replay
          // floor keeps any startRun in it from launching.
          await this.state.setReplayFloor(res.commandCursorHint);
          await this.state.resetCursor(0);
        } else if (this.state.startedEmpty && !this.floorChecked && res.reportCursor > 0) {
          // This agent lost its state, yet the hub has its reports: the commands in the log up to
          // the hint were delivered before and may have run. A brand-new machine (no reports yet)
          // runs what was queued for it.
          logger.warn('agent state was lost; commands already in the hub log will not start runs', {
            site: this.key,
            replayFloor: res.commandCursorHint,
          });
          await this.state.setReplayFloor(res.commandCursorHint);
        }
        this.floorChecked = true;
        this.st = 'online';
        logger.info('connected', { site: this.key, transport: this.transport.kind });
        await this.connected();
      } catch (e) {
        if (this.halted) break;
        this.lastError = shortError(e);
        if (e instanceof Revoked || (e instanceof TransportError && e.kind === 'unauthorized')) {
          const byHub = e instanceof Revoked || e.body?.code === 'machine_revoked';
          // A cached keychain token is read again next time (ledger X29).
          const token = this.o.site.token;
          if (typeof token === 'function' && 'invalidate' in token && typeof token.invalidate === 'function') token.invalidate();
          await this.revoked(byHub);
          return;
        }
        if (e instanceof TransportError && e.kind === 'incompatible') {
          logger.error('the hub speaks no protocol version this agent supports; upgrade the agent', {
            site: this.key,
            error: this.lastError,
          });
          this.st = 'incompatible';
          this.halted = true;
          await this.transport.close().catch(() => {});
          return;
        }
        this.st = 'offline';
        // `attempt` resets only on progress, so a hub that answers hello but fails every pull or
        // post is still backed off.
        const cap = Math.min(this.backoff.maxMs, this.backoff.minMs * 2 ** Math.min(this.attempt, 30));
        this.attempt++;
        const delay = Math.random() * cap;
        logger.warn('hub connection lost; retrying', { site: this.key, error: this.lastError, delayMs: Math.round(delay) });
        await sleep(delay, this.halt.signal);
      }
    }
  }

  /** Stops the link for good; `byHub`: the hub revoked this machine (else its token was refused). */
  private async revoked(byHub: boolean): Promise<void> {
    const { logger } = this.o;
    if (byHub) logger.error('the hub revoked this machine; the site link stops (pair again to reconnect)', { site: this.key });
    else logger.error('the hub refused the machine token; the site link stops (the grant is kept)', { site: this.key });
    this.st = 'revoked';
    this.halted = true;
    await this.host.stopAll('machine_revoked');
    await this.audit.append({ action: 'site.revoked', grantRef: null, decision: 'info', ...(!byHub && { detail: { reason: 'unauthorized' } }) });
    await this.transport.close().catch(() => {});
    if (byHub && this.o.onRevoked) {
      await this.o.onRevoked(this.key).catch((e: unknown) => {
        logger.error('could not remove the revoked site locally', { site: this.key, error: shortError(e) });
      });
    }
  }

  // ---- grants ----------------------------------------------------------------------------------

  /** The guard's view of the site's grant (sent in hello), or undefined without one or on failure. */
  private async grantStatus(): Promise<GrantStatus | undefined> {
    if (!this.o.guard.status) return undefined;
    try {
      return await this.o.guard.status(this.key);
    } catch (e) {
      this.o.logger.warn('could not read the grant status', { site: this.key, error: shortError(e) });
      return undefined;
    }
  }

  /**
   * Fetches the manifest the hub serves (ledger X8). One whose hash checks out and that is not the
   * accepted grant is stored as pending (the accepted grant keeps deciding), audited
   * `grant.pending`, announced with `onGrantPending`, re-read by the guard and reported to the hub.
   * One equal to the accepted grant clears a stale pending manifest. Transport failures reject
   * (the caller reconnects); a manifest that does not match its hash is logged and ignored.
   */
  private async syncManifest(): Promise<void> {
    const grants = this.o.grants;
    if (!grants) return;
    const { logger } = this.o;
    const token = await resolveToken(this.o.site.token);
    const fetchFn = this.o.fetch ?? fetch;
    // The machine token never follows a redirect (review A6/B9: `redirect: 'error'` on each call).
    const auth = { authorization: `Bearer ${token}` };
    let res: Response;
    try {
      res = await fetchFn(`${this.o.site.hubUrl}/agent/manifest`, { headers: { ...auth, accept: 'application/json' }, redirect: 'error', signal: this.halt.signal });
    } catch (e) {
      throw unavailable('Could not fetch the site manifest', e);
    }
    const body = tryJson(await res.text().catch(() => ''));
    if (!res.ok) throw errorFromStatus(res.status, body);
    const parsed = ServedManifestSchema.safeParse(body);
    if (!parsed.success || (await manifestHash(parsed.data.manifest)) !== parsed.data.manifestHash) {
      logger.error('the hub served a manifest that does not match its hash; ignored', { site: this.key });
      return;
    }
    const { manifest, manifestHash: hash } = parsed.data;
    const [grant, pending] = await Promise.all([grants.get(this.key), grants.getPending(this.key)]);
    if (grant?.manifestHash === hash) {
      if (pending) await grants.clearPending(this.key, pending.manifestHash);
    } else if (pending?.manifestHash !== hash) {
      await grants.setPending(this.key, { manifest, manifestHash: hash });
      await this.audit.append({
        action: 'grant.pending',
        grantRef: grant?.manifestHash ?? null,
        decision: 'info',
        detail: { version: manifest.version, hash },
      });
      logger.warn('the site asks for new capabilities; run `uncage sites accept` to review them', { site: this.key, version: manifest.version });
      try {
        this.o.onGrantPending?.({
          site: this.key,
          origin: originOf(this.o.site.hubUrl).origin,
          version: manifest.version,
          hash,
          acceptedHash: grant?.manifestHash ?? null,
        });
      } catch (e) {
        logger.error('onGrantPending failed', { site: this.key, error: shortError(e) });
      }
    } else {
      return;
    }
    await this.o.guard.refresh?.(this.key);
    await this.host.refreshEnvironment();
    const status = await this.grantStatus();
    if (status) {
      await fetchFn(`${this.o.site.hubUrl}/agent/grant`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify(status),
        redirect: 'error',
        signal: this.halt.signal,
      }).then(
        (r) => r.body?.cancel(),
        () => {},
      );
    }
  }

  /** Runs the pull and flush loops until one fails (rethrown) or both end (link halted). */
  private async connected(): Promise<void> {
    const s: Session = { pull: new AbortController(), flush: new AbortController() };
    this.session = s;
    if (this.draining) s.pull.abort();
    let failure: { e: unknown } | undefined;
    const fail = (e: unknown) => {
      failure ??= { e };
      s.pull.abort();
      s.flush.abort();
      this.notify();
    };
    s.pulling = this.pullLoop(s.pull.signal).catch(fail);
    await Promise.all([s.pulling, this.flushLoop(s.flush.signal).catch(fail)]);
    this.session = undefined;
    if (failure) throw failure.e;
  }

  /** The stamps of this site's grant and pending manifest files (null without a grant store). */
  /**
   * Appends one entry to this site's audit log (the link's own writer, ledger X14), for others that
   * audit on the site's behalf (the grant store's `grant.invalid`). Dropped before `start` opened it.
   */
  appendAudit(e: AuditInput): void {
    // (Unset until `start` opens it.)
    if (!(this.audit as AuditLog | undefined)) return;
    void this.audit.append(e);
  }

  private async grantFilesStamp(): Promise<string | null> {
    const g = this.o.grants;
    if (!g) return null;
    return `${await fileStamp(g.grantPath(this.key))}|${await fileStamp(g.pendingPath(this.key))}`;
  }

  /**
   * A grant accepted (or a manifest stored) by another process (`uncage sites accept`) changes the
   * files without a `grantUpdate` or a new hello: once per command poll, when the files changed, the
   * guard and the run environment re-read them (ledger "Ruling (final B3)").
   */
  private async rereadChangedGrant(): Promise<void> {
    const stamp = await this.grantFilesStamp().catch(() => null);
    if (stamp === null || stamp === this.grantStamp) return;
    this.grantStamp = stamp;
    await this.o.guard.refresh?.(this.key);
    await this.host.refreshEnvironment();
  }

  private async pullLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let commands;
      try {
        commands = await this.transport.pull(this.state.commandCursor, signal);
      } catch (e) {
        if (signal.aborted) return;
        throw e;
      }
      this.attempt = 0;
      this.progress++;
      await this.rereadChangedGrant();
      for (const cmd of commands) {
        if (signal.aborted) return;
        if (cmd.seq <= this.state.commandCursor) continue;
        // The hub serves a new manifest: store it as pending before the guard re-reads (ledger X8).
        if (cmd.op === 'grantUpdate' && !this.state.seen(cmd.id)) await this.syncManifest();
        await processCommand(cmd, this.deps);
        if (cmd.op === 'revoke') throw new Revoked();
      }
    }
  }

  private async flushLoop(signal: AbortSignal): Promise<void> {
    const { logger } = this.o;
    for (;;) {
      await this.waitForReports(signal);
      if (signal.aborted) return;
      await sleep(this.flushDelayMs, signal);
      if (signal.aborted) return;
      // A report goes out only once the files it names are on the hub (`stopAt`); the reports before
      // the first such one go first, then the pending uploads run.
      const stopAt = (r: Report) => this.spool.blocks(r);
      let batch = await this.outbox.next({ stopAt });
      if (signal.aborted) return;
      if (batch.length === 0 && this.spool.entries().length > 0) {
        const retryAt = await this.uploadSpills(signal);
        if (signal.aborted) return;
        batch = await this.outbox.next({ stopAt });
        if (signal.aborted) return;
        // Blocked by an upload that is backing off: wait for its retry (or a new report).
        if (batch.length === 0 && retryAt !== undefined) await this.waitUntil(retryAt, signal);
      }
      // [] while reports are queued means "not durable yet" (or waiting for an upload): retry after the flush delay.
      if (batch.length === 0) continue;
      let cursor: number;
      try {
        cursor = (await this.transport.post(this.outbox.cursor, batch)).cursor;
      } catch (e) {
        if (e instanceof TransportError && e.kind === 'gap' && e.cursor !== undefined) {
          logger.info('hub report cursor differs; renumbering', { site: this.key, local: this.outbox.cursor, hub: e.cursor });
          await this.outbox.adopt(e.cursor);
          continue;
        }
        if (e instanceof TransportError && e.kind === 'rejected') {
          logger.error('hub rejected a report batch; keeping it and backing off', {
            site: this.key,
            error: shortError(e),
            first: batch[0]?.seq,
            count: batch.length,
          });
        }
        throw e;
      }
      await this.outbox.ack(cursor);
      this.attempt = 0;
      this.progress++;
    }
  }

  /**
   * Uploads every due spooled field (create → chunks → complete; repeats are no-ops on the hub), then
   * forgets it. A hub that refuses the file (`rejected`: 404 from an older hub, 413 over its
   * `maxFileBytes`) gets the field back inline in its report, which then goes the pre-files way
   * (`Outbox.unspill`: whole, or truncated with the run `run.incomplete`). A transient failure keeps
   * the entry and backs it off (`backoff`, per entry; the other entries, the pulls and the reports
   * before it go on); after `spillRetry.maxAttempts` counted failures it falls back like `rejected`.
   * Only `unauthorized` and `incompatible` reject (the link's own handling). Resolves with the
   * earliest time a backed-off entry is due, if any.
   */
  private async uploadSpills(signal: AbortSignal): Promise<number | undefined> {
    const { logger } = this.o;
    const maxAttempts = this.o.spillRetry?.maxAttempts ?? 10;
    let retryAt: number | undefined;
    for (const e of this.spool.entries()) {
      if (signal.aborted) return undefined;
      // Evicted meanwhile (already reported).
      if (!this.spool.has(e.fileId)) continue;
      let r = this.spillRetries.get(e.fileId);
      if (r && r.nextAt > Date.now()) {
        retryAt = Math.min(retryAt ?? Infinity, r.nextAt);
        continue;
      }
      try {
        await this.spool.upload(this.files, e, signal, r?.sent);
      } catch (err) {
        if (signal.aborted) return undefined;
        if (err instanceof TransportError && (err.kind === 'unauthorized' || err.kind === 'incompatible')) throw err;
        const rejected = err instanceof TransportError && err.kind === 'rejected';
        if (!rejected) {
          r ??= { failures: 0, counted: 0, progressSeen: this.progress, nextAt: 0, sent: new Set() };
          this.spillRetries.set(e.fileId, r);
          r.failures++;
          // Counted only when the hub answered something since the previous failure: a hub that is
          // down entirely makes the reports wait (as they always did), never truncates them.
          if (r.progressSeen !== this.progress || r.failures === 1) r.counted++;
          r.progressSeen = this.progress;
          this.lastError = shortError(err);
          if (r.counted < maxAttempts) {
            const cap = Math.min(this.backoff.maxMs, this.backoff.minMs * 2 ** Math.min(r.failures - 1, 30));
            r.nextAt = Date.now() + Math.random() * cap;
            retryAt = Math.min(retryAt ?? Infinity, r.nextAt);
            logger.warn('could not upload a spilled report field; retrying', {
              site: this.key,
              fileId: e.fileId,
              attempt: r.counted,
              delayMs: Math.round(r.nextAt - Date.now()),
              error: this.lastError,
            });
            continue;
          }
        }
        logger.warn(
          rejected
            ? 'the hub refused a spilled report field; sending it inline (truncated when too large)'
            : 'could not upload a spilled report field after retries; sending it inline (truncated when too large)',
          {
            site: this.key,
            fileId: e.fileId,
            bytes: e.bytes,
            ...(err instanceof TransportError && { status: err.status }),
            error: shortError(err),
          },
        );
        const value = await this.spool.value(e).catch(() => null);
        await this.outbox.unspill(e.fileId, e.field, value, e.bytes);
      }
      this.spillRetries.delete(e.fileId);
      await this.spool.remove(e);
    }
    return retryAt;
  }

  /** Resolves at `at`, on a new report (`notify`), or when `signal` aborts. */
  private waitUntil(at: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakers.delete(done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, at - Date.now()));
      this.wakers.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  // ---- outbox wiring ---------------------------------------------------------------------------

  /**
   * Spills oversized fields to the spool (`Spool.spill`), then enqueues. While a spill is written,
   * later reports wait behind it, so the outbox order is the call order. A spill that cannot be
   * written leaves the report as it is (the outbox truncates it when too large).
   */
  private enqueue(r: OutgoingReport): Promise<number> {
    if (this.abandoned) return Promise.resolve(0);
    const spill = this.spool.needsSpill(r);
    if (!spill && this.spillTail === undefined) return this.enqueueNow(r);
    const prev = this.spillTail ?? Promise.resolve();
    const p = prev.then(async () => {
      let out = r;
      if (spill) {
        try {
          out = await this.spool.spill(r);
        } catch (e) {
          this.o.logger.error('could not spool an oversized report field; sending it as is', { site: this.key, error: shortError(e) });
        }
      }
      return this.enqueueNow(out);
    });
    const tail = p.then(
      () => {},
      () => {},
    );
    this.spillTail = tail;
    void tail.then(() => {
      if (this.spillTail === tail) this.spillTail = undefined;
    });
    return p;
  }

  private async enqueueNow(r: OutgoingReport): Promise<number> {
    if (this.abandoned) return 0;
    try {
      return await this.outbox.enqueue(r);
    } finally {
      this.notify();
    }
  }

  private notify(): void {
    for (const w of [...this.wakers]) w();
  }

  /** Resolves once the outbox holds reports, or `signal` aborts. */
  private waitForReports(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.outbox.stats().count > 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        if (!signal.aborted && this.outbox.stats().count === 0) return;
        this.wakers.delete(done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      this.wakers.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
