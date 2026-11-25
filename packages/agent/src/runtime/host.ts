import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  MAX_EXTENSIONS_BYTES,
  MAX_REPORTS_BODY_BYTES,
  compactArgs,
  parseRuntimeEvent,
  type ApprovalAnswer,
  type ApprovalRequest,
  type AttachmentRef,
  type ErrorBody,
  type RunContext,
  type RunExec,
  type RunInput,
  type RunAttachment,
  type RunPermission,
  type Runtime,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimeInfo,
  type SiteMcpEndpoint,
  type SiteToolOutcome,
  type SkillSpec,
  type ToolDescriptor,
} from '@uncage/protocol';
import { LINGER_KILL_MS, STOP_WAIT_MS } from '@uncage/protocol/node';
import { jsonBytes, type AuditEntry, type AuditLog } from '../audit.js';
import { AttachmentError, checkAttachments, downloadAttachments } from '../files.js';
import type { GrantAction, GrantDecision, GrantGuard, RuntimeActionRequest, RuntimeActionTarget } from '../grants.js';
import { silentLogger, type AgentLogger } from '../logger.js';
import type { OutgoingReport } from '../outbox.js';
import type { SiteState } from '../state.js';
import type { HubFiles } from '../transport/files.js';
import { RunUnavailableError, type PreparedExec, type RunEnvironment } from './environment.js';
import type { RuntimeRegistry } from './registry.js';
import { startSiteMcpServer } from './site-mcp.js';

/** Where the host puts its reports (the site's `Outbox`). */
export type ReportSink = { enqueue(r: OutgoingReport): Promise<number> };

/** A validated `run.start` command. */
export type StartRunArgs = {
  commandId: string;
  sessionId: string;
  runId: string;
  prompt: string;
  permission: RunPermission;
  tools: ToolDescriptor[];
  runtime: string;
  settings: Record<string, unknown>;
  skills: SkillSpec[];
  /** Files attached to the run, downloaded into `<scratchDir>/attachments` before the runtime starts. */
  attachments?: AttachmentRef[];
  /**
   * The command named attachments the agent could not read (malformed, too many): the run fails
   * `invalid_request` and never runs without them.
   */
  attachmentsInvalid?: boolean;
};

/** Safe scalar audit detail (never prompt text or tool inputs, only lengths). */
export type AuditDetail = NonNullable<AuditEntry['detail']>;

const DEFAULT_CANCEL_GRACE_MS = 5000;
/** Largest site tool call input (JSON bytes): its report must fit a report batch with room to spare. */
export const MAX_TOOL_INPUT_BYTES = MAX_REPORTS_BODY_BYTES - 64 * 1024;
/** Events a runtime yields after `run.ended` that are still read (and dropped) before the host stops reading. */
const MAX_DRAIN_EVENTS = 1000;
/**
 * How long a stopped run (cancel, stop, cut off) waits for the runtime's iterator to finish (its
 * backend has exited) before the host cleans up anyway, and how long a run of a session waits for
 * the previous run's backend: `STOP_WAIT_MS` (SIGTERM after 3 s, SIGKILL after 6 s, plus 1 s).
 */
export const DEFAULT_SETTLE_MS = STOP_WAIT_MS;
/**
 * How long a run whose runtime reported its end waits for the runtime's iterator to finish before
 * the host cleans up anyway: the backend may linger `LINGER_KILL_MS`, then is stopped like an abort.
 */
export const DEFAULT_LINGER_MS = LINGER_KILL_MS + STOP_WAIT_MS;
/** How long the host keeps reading (and dropping) a runtime's events after `run.ended`: `LINGER_KILL_MS`. */
export const DEFAULT_DRAIN_MS = 10_000;

type Terminal = { type: 'run.completed' | 'run.failed' | 'run.cancelled' | 'run.incomplete'; payload: Record<string, unknown> };

type Waiter<T> = { resolve(v: T): void; reject(e: unknown): void };

type ActiveRun = {
  runId: string;
  sessionId: string;
  runtime: string;
  permission: RunPermission;
  tools: ToolDescriptor[];
  startedAt: number;
  /**
   * The runtime's signal (`RunContext.signal`): aborted on cancel, at a terminal event the host
   * decided, and for a run whose runtime reported its end only when the linger bound fires or
   * `stopAll` hurries it.
   */
  ac: AbortController;
  /** Aborted when the host stops reading the runtime's events (the one listener per run, P2-T8). */
  cut: AbortController;
  /** Set once cancel was asked for; the terminal event becomes `run.cancelled`. */
  cancelled: boolean;
  /** Set once the terminal event is decided; later runtime events are dropped. */
  ended: boolean;
  graceTimer?: ReturnType<typeof setTimeout>;
  approvals: Set<string>;
  toolCalls: Set<string>;
  /** The run's environment, once prepared (cleaned up after the terminal event). */
  prepared?: PreparedExec;
  /** The run's site MCP server (`mcp-http` runtimes with offered tools), closed at the terminal event. */
  mcp?: { close(): Promise<void> };
  /** Next `chunkIndex` per message id. */
  chunks: Map<string, number>;
  /** The files attached to this run (in its scratch dir), once downloaded: path → its real path and inode then. */
  attachmentPaths?: Map<string, AttachmentStamp>;
  /** An `extensions_dropped` warning was reported for this run. */
  extensionsDropped: boolean;
  /** Resolves when the terminal event is enqueued and the run is removed from state. */
  done?: Promise<void>;
  /**
   * Resolves once the runtime's iterator has ended (normal end, drain end, or `return()` settled), or
   * when no runtime was started. The run's end waits for it (bounded) before cleanup.
   */
  settled: Promise<void>;
  settle(): void;
  /** The previous run of the same session, until its runtime has ended: this run waits for it (bounded). */
  previous?: Promise<void>;
  /** The runtime reported the run's end itself (not stopped): its backend may linger (`lingerMs`). */
  reportedEnd: boolean;
  /** `stopAll` cut the wait for the runtime's end down to `settleMs`. */
  hurried: boolean;
  /** Set while the run's end waits for its runtime: arms the `settleMs` bound (`stopAll`). */
  hurry?: () => void;
};

const CANCELLED = (runId: string): Terminal => ({ type: 'run.cancelled', payload: { runId } });
const FAILED = (runId: string, error: ErrorBody): Terminal => ({ type: 'run.failed', payload: { runId, error } });

const abortError = (): Error => new DOMException('run is no longer active', 'AbortError');
const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const unavailableRuntime = (id: string, why: string): ErrorBody => ({
  code: 'runtime_unavailable',
  message: `runtime "${id}": ${why}`,
});

/** Audit name of an action. */
function actionName(action: GrantAction): string {
  switch (action.kind) {
    case 'command':
      return `command.${action.op}`;
    case 'siteTool':
      return `tool.${action.name}`;
    case 'approval':
      return 'approval.decide';
    case 'runtimeAction':
      return `runtime.${String(action.category).slice(0, 64)}`;
  }
}

const PROXY_VARS = new Set(['https_proxy', 'http_proxy', 'no_proxy', 'all_proxy']);

/**
 * `env` routed through the agent's proxy: every case variant of the user's own proxy variables
 * (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `ALL_PROXY`) is dropped, so a tool preferring either
 * case cannot go around it, then both cases are set. `NO_PROXY` keeps the loopback site MCP server
 * reachable.
 */
export function withProxyEnv(env: Record<string, string>, url: string): Record<string, string> {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !PROXY_VARS.has(k.toLowerCase())));
  const noProxy = '127.0.0.1,localhost';
  return { ...out, HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url, NO_PROXY: noProxy, no_proxy: noProxy };
}

/** Whether the runtime's own sandbox runs inside this run (`standalone-only`: only without an outer sandbox). */
export function innerSandboxFor(caps: RuntimeCapabilities, outerSandbox: boolean): boolean {
  const mode = caps.enforcement.innerSandbox;
  return mode === 'nests' || (mode === 'standalone-only' && !outerSandbox);
}

/**
 * Drives runtimes (the protocol `Runtime` contract) for one site: prepares each run's environment,
 * starts runs, maps their events to reports, brokers approvals and site tool calls, and passes
 * every runtime action through the `GrantGuard` with one audit entry (I4).
 *
 * Each run reports `run.started`, the mapped runtime events, then exactly one terminal event, and is
 * removed from `SiteState` after that terminal event is enqueued. Every event carries `runId`.
 */
export class RuntimeHost {
  /** The site this host acts for (the name grants and audit entries use). */
  readonly site: string;
  /** The site's directory key (`siteKey(hubUrl)`). */
  readonly siteKey: string;
  /** The site's origin (scheme, host, port), when known: grants are keyed by it (§6.5). */
  readonly origin: string | undefined;
  private readonly registry: RuntimeRegistry;
  private readonly environment: RunEnvironment;
  private readonly guard: GrantGuard;
  private readonly audit: AuditLog;
  private readonly state: SiteState;
  private readonly sink: ReportSink;
  private readonly logger: AgentLogger;
  private readonly files: Pick<HubFiles, 'download'> | undefined;
  private readonly cancelGraceMs: number;
  private readonly settleMs: number;
  private readonly lingerMs: number;
  private readonly drainMs: number;
  private readonly now: () => Date;

  private readonly runs = new Map<string, ActiveRun>();
  /**
   * Per session, the newest run's `settled` until its runtime has ended: the next run of the session
   * (which may resume the same native session) waits for it before it prepares (bounded by `settleMs`).
   */
  private readonly streams = new Map<string, Promise<void>>();
  /** The state isolation each runtime was announced with (`describeRuntimes`, sent in `hello`). */
  private readonly forecasts = new Map<string, 'isolated' | 'shared'>();
  private readonly approvals = new Map<string, Waiter<ApprovalAnswer> & { run: ActiveRun; request: RuntimeActionRequest }>();
  private readonly toolCalls = new Map<string, Waiter<SiteToolOutcome> & { run: ActiveRun }>();
  /**
   * Set by `stopAll` (reason) or `discardAll` (silent): a run launched afterwards never reaches its
   * runtime; it is reported `run.incomplete` with that reason, or (silent) not at all.
   */
  private halted: { reason: string; silent: boolean } | undefined;
  /** Reports are enqueued strictly in call order. */
  private emitChain: Promise<unknown> = Promise.resolve();

  constructor(o: {
    site: string;
    siteKey: string;
    origin?: string;
    registry: RuntimeRegistry;
    environment: RunEnvironment;
    guard: GrantGuard;
    audit: AuditLog;
    state: SiteState;
    sink: ReportSink;
    logger?: AgentLogger;
    /** The hub's agent file routes (run attachments are downloaded through them). */
    files?: Pick<HubFiles, 'download'>;
    cancelGraceMs?: number;
    /**
     * Bound on waiting for a stopped run's runtime to end before cleanup, and for the previous run
     * of the same session (default `DEFAULT_SETTLE_MS`).
     */
    settleMs?: number;
    /** Bound on waiting for the runtime of a run that reported its end, before cleanup (default `DEFAULT_LINGER_MS`). */
    lingerMs?: number;
    /** Bound on reading a runtime's events after `run.ended` (default `DEFAULT_DRAIN_MS`). */
    drainMs?: number;
    now?: () => Date;
  }) {
    this.site = o.site;
    this.siteKey = o.siteKey;
    this.origin = o.origin;
    this.registry = o.registry;
    this.environment = o.environment;
    this.guard = o.guard;
    this.audit = o.audit;
    this.state = o.state;
    this.sink = o.sink;
    this.logger = o.logger ?? silentLogger;
    this.files = o.files;
    this.cancelGraceMs = o.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.settleMs = o.settleMs ?? DEFAULT_SETTLE_MS;
    this.lingerMs = o.lingerMs ?? DEFAULT_LINGER_MS;
    this.drainMs = o.drainMs ?? DEFAULT_DRAIN_MS;
    this.now = o.now ?? (() => new Date());
  }

  /**
   * Re-reads what the run environment answers synchronously (the site's grant, the sandbox kind,
   * runtime logins) for the loaded runtimes. Called before `describeRuntimes` (each `hello`) and when
   * the site's grant changes; a failure is logged and the previous answers stay.
   */
  async refreshEnvironment(): Promise<void> {
    if (!this.environment.refresh) return;
    const metas = this.registry.describe().flatMap((info) => {
      const entry = this.registry.get(info.id);
      return entry ? [entry.runtime.meta] : [];
    });
    try {
      await this.environment.refresh(this.site, metas);
    } catch (e) {
      this.logger.warn('could not refresh the run environment', { error: errMessage(e) });
    }
  }

  /**
   * The runtimes as this site sees them (what `hello.runtimes` carries): each loaded runtime with its
   * state `isolation` (a forecast: each run's isolation is the one its prepared environment reports,
   * and a run that differs warns `isolation_changed`), the OS sandbox runs are confined by
   * (`outerSandbox`) and whether the runtime's own sandbox runs inside it (`innerSandbox`, off when
   * the two cannot nest), and unavailable (shown, never degraded, §6.4) when the site's shell is
   * `none` and the runtime cannot enforce it, or the run environment cannot run it for this site
   * (no login usable in the sandbox, no per-site state).
   */
  describeRuntimes(): RuntimeInfo[] {
    const kind = this.environment.sandboxKind?.();
    return this.registry.describe().map((info) => {
      const entry = this.registry.get(info.id);
      if (!entry) return info;
      const isolation = this.environment.isolation(entry.runtime.meta);
      this.forecasts.set(info.id, isolation);
      const out: RuntimeInfo = { ...info, isolation };
      if (kind !== undefined) {
        out.outerSandbox = kind;
        out.innerSandbox = innerSandboxFor(entry.caps, kind !== 'none' && kind !== 'weak');
      }
      const gated = this.gate(info.id, entry);
      if (gated) {
        out.available = false;
        out.reason = gated.message;
        const hint = (gated.details as { hint?: unknown } | undefined)?.hint;
        if (typeof hint === 'string') out.hint = hint;
      }
      return out;
    });
  }

  /** `runtime_unavailable` when this site's shell is `none` and the runtime cannot enforce it, or the environment cannot run it. */
  private gate(id: string, entry: { runtime: Runtime; caps: RuntimeCapabilities }): ErrorBody | null {
    if (this.environment.siteShell(this.site) === 'none' && !entry.caps.enforcement.shellNone) {
      return { code: 'runtime_unavailable', message: `runtime "${id}" cannot enforce shell: none` };
    }
    const why = this.environment.unavailable?.(this.site, entry.runtime.meta);
    if (!why) return null;
    return { code: 'runtime_unavailable', message: `runtime "${id}": ${why.reason}`, ...(why.hint !== undefined && { details: { hint: why.hint } }) };
  }

  /**
   * Ask the guard about `action` and write one audit entry (`command.<op>`, `tool.<name>`,
   * `approval.decide` or `runtime.<category>`). A guard that throws counts as a `grant_denied` deny
   * (fail closed). `ctx.detail` must hold only safe scalars (lengths, never prompt text or tool inputs).
   */
  async check(
    action: GrantAction,
    ctx: { sessionId?: string; runId?: string; detail?: AuditDetail },
  ): Promise<GrantDecision> {
    let d: GrantDecision;
    try {
      d = await this.guard.check(this.site, action, this.origin !== undefined ? { origin: this.origin } : {});
    } catch (e) {
      this.logger.error('grant guard threw; denying', { error: errMessage(e) });
      d = { allow: false, grantRef: null, code: 'grant_denied', message: 'grant check failed' };
    }
    const detail: AuditDetail = { ...ctx.detail };
    switch (action.kind) {
      case 'command':
        if (action.runtime !== undefined) detail.runtime = action.runtime;
        if (action.permission !== undefined) detail.permission = action.permission;
        break;
      case 'approval':
        detail.requested = action.decision;
        break;
      case 'runtimeAction':
        detail.runtime = action.runtime;
        break;
      case 'siteTool':
        break;
    }
    if (!d.allow) detail.code = d.code;
    const sessionId = ctx.sessionId ?? action.sessionId;
    const runId = ctx.runId ?? action.runId;
    await this.audit.append({
      ...(sessionId !== undefined && { sessionId }),
      ...(runId !== undefined && { runId }),
      action: actionName(action),
      grantRef: d.grantRef,
      decision: d.allow ? 'allow' : 'deny',
      ...(Object.keys(detail).length > 0 && { detail }),
    });
    return d;
  }

  /**
   * Audit an action the host refuses on its own (never asked of the guard): one `deny` entry named
   * like `check` names it, with `detail.code` set to `code`.
   */
  async refuse(
    action: GrantAction,
    code: string,
    ctx: { sessionId?: string; runId?: string; detail?: AuditDetail } = {},
  ): Promise<void> {
    await this.appendUnguarded(action, 'deny', { ...ctx, detail: { ...ctx.detail, code } });
  }

  private async appendUnguarded(
    action: GrantAction,
    decision: 'deny' | 'info',
    ctx: { sessionId?: string; runId?: string; detail?: AuditDetail },
  ): Promise<void> {
    const sessionId = ctx.sessionId ?? action.sessionId;
    const runId = ctx.runId ?? action.runId;
    await this.audit.append({
      ...(sessionId !== undefined && { sessionId }),
      ...(runId !== undefined && { runId }),
      action: actionName(action),
      grantRef: null,
      decision,
      ...(ctx.detail && Object.keys(ctx.detail).length > 0 && { detail: ctx.detail }),
    });
  }

  /**
   * Audit an action the host records without asking the guard (nothing is allowed or denied): one
   * `info` entry named like `check` names it.
   */
  async note(action: GrantAction, ctx: { sessionId?: string; runId?: string; detail?: AuditDetail } = {}): Promise<void> {
    await this.appendUnguarded(action, 'info', ctx);
  }

  /**
   * Validate a run synchronously: the runtime must be loaded and available (`runtime_unavailable`)
   * and the session must have no active run (`session_busy`). The caller commits its state, then
   * calls `launch()`, which runs the run in the background and never throws.
   */
  startRun(a: StartRunArgs): { ok: true; launch: () => void } | { ok: false; error: ErrorBody } {
    const entry = this.registry.get(a.runtime);
    if (!entry) return { ok: false, error: this.runtimeError(a.runtime) ?? unavailableRuntime(a.runtime, 'unavailable') };
    const gated = this.gate(a.runtime, entry);
    if (gated) return { ok: false, error: gated };
    if (this.runs.has(a.runId)) {
      return { ok: false, error: { code: 'invalid_request', message: `run ${a.runId} is already active` } };
    }
    for (const r of this.runs.values()) {
      // A run whose terminal event is decided no longer holds its session (its runtime may still be
      // ending, and the hub may already know the run ended, e.g. from an outbox overflow).
      if (r.sessionId === a.sessionId && !r.ended) {
        return { ok: false, error: { code: 'session_busy', message: `session already has an active run (${r.runId})` } };
      }
    }
    let launched = false;
    return {
      ok: true,
      launch: () => {
        if (launched) return;
        launched = true;
        this.launch(entry, a);
      },
    };
  }

  /** Why runtime `id` cannot run (`runtime_unavailable`), or null when it is loaded and available. */
  runtimeError(id: string): ErrorBody | null {
    const entry = this.registry.get(id);
    if (entry) return this.gate(id, entry);
    const info = this.registry.describe().find((r) => r.id === id);
    return unavailableRuntime(id, info ? (info.reason ?? 'unavailable') : 'not installed on this machine');
  }

  /** Cancel a run: abort it, reject its pending waits, and report `run.cancelled` (at the latest after the grace). */
  cancelRun(runId: string): void {
    const run = this.runs.get(runId);
    if (!run || run.ended || run.cancelled) {
      this.logger.debug('cancel: run not active', { runId });
      return;
    }
    run.cancelled = true;
    run.ac.abort();
    this.rejectWaits(run);
    run.graceTimer = setTimeout(() => {
      if (run.ended) return;
      this.logger.warn('runtime ignored cancel; cutting it off', { runId, graceMs: this.cancelGraceMs });
      void this.finish(run, CANCELLED(runId));
    }, this.cancelGraceMs);
  }

  /** Apply an approval decision from the site, after the guard check (a denied check answers `deny`). */
  async decide(a: { approvalId: string; decision: 'allow' | 'deny' }): Promise<void> {
    const w = this.approvals.get(a.approvalId);
    if (!w) {
      this.logger.debug('decide: unknown approval', { approvalId: a.approvalId });
      await this.audit.append({ action: 'approval.decide', grantRef: null, decision: 'info', detail: { unknown: true } });
      return;
    }
    const { run } = w;
    // The decision is checked together with the request it answers: an `allow` outside the grant is refused.
    const d = await this.check(
      { kind: 'approval', approvalId: a.approvalId, decision: a.decision, sessionId: run.sessionId, runId: run.runId, request: w.request },
      { sessionId: run.sessionId, runId: run.runId },
    );
    // The run may have ended (and rejected the wait) during the check.
    if (this.approvals.get(a.approvalId) !== w) return;
    this.approvals.delete(a.approvalId);
    run.approvals.delete(a.approvalId);
    w.resolve(d.allow ? a.decision : 'deny');
  }

  /** Deliver a site tool result; an unknown `toolCallId` is ignored. */
  toolResult(a: { toolCallId: string; ok: boolean; result?: unknown; error?: ErrorBody }): void {
    const w = this.toolCalls.get(a.toolCallId);
    if (!w) {
      this.logger.debug('toolResult: unknown tool call', { toolCallId: a.toolCallId });
      return;
    }
    this.toolCalls.delete(a.toolCallId);
    w.run.toolCalls.delete(a.toolCallId);
    w.resolve(
      a.ok
        ? { ok: true, result: a.result }
        : { ok: false, error: a.error ?? { code: 'internal', message: 'site tool failed' } },
    );
  }

  /** Ids of the runs this host is driving. */
  active(): string[] {
    return [...this.runs.keys()];
  }

  /**
   * Abort every run and report `run.incomplete { runId, reason, droppedReports: 0 }` as its terminal
   * event. Resolves once every run's runtime has ended and its environment is cleaned up. Each wait
   * is bounded by `settleMs`, also for a run that already ended and whose backend still lingers.
   */
  async stopAll(reason: string): Promise<void> {
    if (!this.halted) this.halted = { reason, silent: false };
    await Promise.all(
      [...this.runs.values()].map((run) => {
        if (!run.ended) return this.finish(run, { type: 'run.incomplete', payload: { runId: run.runId, reason, droppedReports: 0 } });
        if (!run.hurried) {
          run.hurried = true;
          // Stop a backend that may still linger after its run's end (ledger "Ruling (final B1)").
          run.ac.abort();
          run.hurry?.();
        }
        return run.done;
      }),
    );
  }

  /**
   * Crash simulation (test hook): abort every run and stop consuming it, without reporting anything
   * or writing state. Runs launched later are dropped silently.
   */
  discardAll(): void {
    this.halted = { reason: 'discarded', silent: true };
    for (const run of this.runs.values()) {
      if (run.ended) continue;
      run.ended = true;
      clearTimeout(run.graceTimer);
      run.ac.abort();
      this.rejectWaits(run);
      run.cut.abort();
    }
    this.runs.clear();
    this.streams.clear();
  }

  /** The session and run of a pending site tool call, when this host issued it. */
  toolCallRun(toolCallId: string): { sessionId: string; runId: string } | undefined {
    const w = this.toolCalls.get(toolCallId);
    return w ? { sessionId: w.run.sessionId, runId: w.run.runId } : undefined;
  }

  private launch(entry: { runtime: Runtime; caps: RuntimeCapabilities }, a: StartRunArgs): void {
    if (this.halted) {
      if (this.halted.silent) return;
      // Stopped between validation and launch: the run never starts; end it so the hub does not wait.
      const reason = this.halted.reason;
      this.logger.warn('run launched after stop; reporting it incomplete', { runId: a.runId, reason });
      void (async () => {
        await this.emit({
          kind: 'event',
          sessionId: a.sessionId,
          runId: a.runId,
          type: 'run.incomplete',
          payload: { runId: a.runId, reason, droppedReports: 0 },
          at: this.now().toISOString(),
        });
        await this.state.removeRun(a.runId).catch((e: unknown) => {
          this.logger.error('could not remove run from state', { runId: a.runId, error: errMessage(e) });
        });
      })();
      return;
    }
    let settle!: () => void;
    const settled = new Promise<void>((r) => (settle = r));
    const previous = this.streams.get(a.sessionId);
    this.streams.set(a.sessionId, settled);
    void settled.then(() => {
      if (this.streams.get(a.sessionId) === settled) this.streams.delete(a.sessionId);
    });
    const run: ActiveRun = {
      settled,
      settle,
      ...(previous !== undefined && { previous }),
      reportedEnd: false,
      hurried: false,
      runId: a.runId,
      sessionId: a.sessionId,
      runtime: a.runtime,
      permission: a.permission,
      tools: a.tools,
      startedAt: Date.now(),
      ac: new AbortController(),
      cut: new AbortController(),
      cancelled: false,
      ended: false,
      approvals: new Set(),
      toolCalls: new Set(),
      chunks: new Map(),
      extensionsDropped: false,
    };
    this.runs.set(run.runId, run);
    void this.drive(run, entry, a).catch((e: unknown) => {
      this.logger.error('run driver failed', { runId: run.runId, error: errMessage(e) });
    });
  }

  private async drive(run: ActiveRun, { runtime, caps }: { runtime: Runtime; caps: RuntimeCapabilities }, a: StartRunArgs): Promise<void> {
    this.report(run, 'run.started', { run: { id: run.runId, sessionId: run.sessionId, prompt: a.prompt } });

    if (run.previous) {
      // The previous run of this session may still be flushing the native session this run resumes.
      await this.waitPrevious(run, run.previous);
      delete run.previous;
      if (run.ended) {
        run.settle();
        return;
      }
      if (run.cancelled) {
        run.settle();
        await this.finish(run, CANCELLED(run.runId));
        return;
      }
    }

    // Attachments the runtime cannot take fail the run before anything is prepared (never a silent drop).
    const refs = a.attachments ?? [];
    const refused: ErrorBody | null = a.attachmentsInvalid
      ? { code: 'invalid_request', message: 'the run\'s attachments could not be read; it is not run without them' }
      : (checkAttachments(refs, caps.attachments, run.runtime) ??
        (refs.length > 0 && !this.files ? { code: 'internal', message: 'this agent cannot fetch attachments from the hub' } : null));
    if (refused) {
      run.settle();
      this.logger.warn('run attachments refused', { runId: run.runId, error: refused.message });
      await this.finish(run, run.cancelled ? CANCELLED(run.runId) : FAILED(run.runId, refused));
      return;
    }

    // The site MCP server starts before the environment is prepared: the OS sandbox lets the run
    // reach exactly its port (ledger X11).
    let mcp: SiteMcpEndpoint | null = null;
    if (caps.siteTools === 'mcp-http' && a.tools.length > 0) {
      try {
        const server = await startSiteMcpServer({
          tools: a.tools,
          call: (name, toolInput) => this.callSiteTool(run, name, toolInput),
          signal: run.ac.signal,
          logger: this.logger,
        });
        run.mcp = server;
        mcp = { name: server.name, url: server.url, token: server.token };
      } catch (e) {
        run.settle();
        this.logger.error('could not start the site MCP server', { runId: run.runId, error: errMessage(e) });
        await this.finish(run, run.cancelled ? CANCELLED(run.runId) : FAILED(run.runId, { code: 'runtime_error', message: 'could not start the site tool server' }));
        return;
      }
      if (run.ended || run.cancelled) {
        run.settle();
        if (!run.ended) await this.finish(run, CANCELLED(run.runId));
        return;
      }
    }

    let prepared: PreparedExec;
    try {
      prepared = await this.environment.prepare({
        site: this.site,
        siteKey: this.siteKey,
        ...(this.origin !== undefined && { origin: this.origin }),
        runtime: runtime.meta,
        skills: a.skills.map((s) => s.name),
        caps,
        sessionId: run.sessionId,
        runId: run.runId,
        permission: run.permission,
        ...(mcp && { loopbackPorts: [Number(new URL(mcp.url).port)] }),
        audit: (e) => void this.audit.append(e),
      });
    } catch (e) {
      run.settle();
      if (e instanceof RunUnavailableError) {
        this.logger.warn('runtime unavailable for this run', { runId: run.runId, error: e.message });
        const error: ErrorBody = { code: 'runtime_unavailable', message: e.message, ...(e.hint !== undefined && { details: { hint: e.hint } }) };
        await this.finish(run, run.cancelled ? CANCELLED(run.runId) : FAILED(run.runId, error));
        return;
      }
      this.logger.error('could not prepare the run environment', { runId: run.runId, error: errMessage(e) });
      await this.finish(run, run.cancelled ? CANCELLED(run.runId) : FAILED(run.runId, { code: 'runtime_error', message: 'could not prepare the run environment' }));
      return;
    }
    if (run.ended) {
      // Cut off (stopAll, cancel grace) while preparing: finish already ran without it.
      run.settle();
      await this.cleanup(run.runId, prepared);
      return;
    }
    run.prepared = prepared;
    if (run.cancelled) {
      run.settle();
      await this.finish(run, CANCELLED(run.runId));
      return;
    }
    // The grant may have changed since `startRun` was validated: the shell this run gets is the one
    // that must be enforceable (§6.4).
    if (prepared.shell === 'none' && !caps.enforcement.shellNone) {
      run.settle();
      await this.finish(run, FAILED(run.runId, { code: 'runtime_unavailable', message: `runtime "${run.runtime}" cannot enforce shell: none` }));
      return;
    }
    // The run's state isolation is the one its prepared environment has (the hello value is a forecast).
    await this.audit.append({
      sessionId: run.sessionId,
      runId: run.runId,
      action: 'run.started',
      grantRef: null,
      decision: 'info',
      detail: { runtime: run.runtime, isolation: prepared.isolation },
    });
    const forecast = this.forecasts.get(run.runtime) ?? this.environment.isolation(runtime.meta);
    if (prepared.isolation !== forecast) {
      this.report(run, 'system.warning', {
        code: 'isolation_changed',
        message: `runtime "${run.runtime}" runs with ${prepared.isolation} state, not ${forecast} as announced`,
      });
    }

    // Attachments go into the run's scratch dir, which the sandbox lets the run read and write.
    let attachments: RunAttachment[] = [];
    if (refs.length > 0 && this.files) {
      try {
        attachments = await downloadAttachments(this.files, refs, join(prepared.scratchDir, 'attachments'), caps.attachments.maxBytes, run.ac.signal);
        run.attachmentPaths = new Map(await Promise.all(attachments.map(async (f): Promise<[string, AttachmentStamp]> => [f.path, await stampOf(f.path)])));
      } catch (e) {
        run.settle();
        if (run.ended) return;
        const error: ErrorBody = e instanceof AttachmentError ? e.error : { code: 'internal', message: `could not download the run's attachments: ${errMessage(e)}` };
        this.logger.warn('run attachments failed', { runId: run.runId, error: error.message });
        await this.finish(run, run.cancelled ? CANCELLED(run.runId) : FAILED(run.runId, error));
        return;
      }
      if (run.ended || run.cancelled) {
        run.settle();
        if (!run.ended) await this.finish(run, CANCELLED(run.runId));
        return;
      }
    }

    const nativeRef = this.state.session(run.sessionId)?.nativeRef;
    const env = prepared.proxy ? withProxyEnv(prepared.env, prepared.proxy.url) : prepared.env;
    const exec: RunExec = {
      workspace: prepared.workspace,
      scratchDir: prepared.scratchDir,
      stateDir: prepared.stateDir,
      env,
      shell: prepared.shell,
      network: prepared.network,
      proxy: prepared.proxy,
      innerSandbox: innerSandboxFor(caps, prepared.outerSandbox),
      wrap: prepared.wrap,
    };
    const input: RunInput = {
      sessionId: run.sessionId,
      runId: run.runId,
      prompt: a.prompt,
      attachments,
      siteTools: { tools: a.tools, mcp },
      skills: a.skills,
      permission: run.permission,
      settings: a.settings,
      ...(nativeRef !== undefined && { nativeRef }),
      exec,
    };
    const ctx: RunContext = {
      signal: run.ac.signal,
      requestApproval: (req) => this.requestApproval(run, req),
      callSiteTool: (name, toolInput) => this.callSiteTool(run, name, toolInput),
    };

    let iterator: AsyncIterator<RuntimeEvent> | undefined;
    const CUT = Symbol('cut');
    // One listener per run on `cut` (not one per event, P2-T8): it ends whichever read is pending.
    let cutStep: (() => void) | undefined;
    run.cut.signal.addEventListener('abort', () => cutStep?.(), { once: true });
    let ending: Promise<void> | undefined;
    try {
      iterator = runtime.run(input, ctx)[Symbol.asyncIterator]();
      const it = iterator;
      for (;;) {
        if (run.ended) break;
        const step = await new Promise<IteratorResult<RuntimeEvent> | typeof CUT>((resolve, reject) => {
          cutStep = () => resolve(CUT);
          it.next().then(resolve, reject);
        });
        cutStep = undefined;
        if (step === CUT || run.ended) break;
        if (step.done) {
          run.settle();
          break;
        }
        const terminal = await this.onEvent(run, step.value);
        if (terminal) {
          // The runtime ended the run itself: its backend may linger a while (`lingerMs`).
          run.reportedEnd = !run.cancelled;
          // A failure reported in response to a cancel is still a cancellation. `finish` waits for
          // the drain below (the runtime's end) before it cleans up.
          ending = this.finish(run, run.cancelled ? CANCELLED(run.runId) : terminal);
          break;
        }
      }
    } catch (e) {
      run.settle();
      if (!run.ended) {
        await this.finish(run, run.cancelled ? CANCELLED(run.runId) : FAILED(run.runId, { code: 'runtime_error', message: errMessage(e) }));
      }
      await ending;
      return;
    }
    if (ending && iterator) {
      this.drain(run, iterator);
      await ending;
      return;
    }
    if (run.ended) {
      // Cut off (cancel grace, stopAll): ask the runtime to stop; `finish` waits for it (bounded).
      this.stopIterator(run, iterator);
      return;
    }
    await this.finish(
      run,
      run.cancelled ? CANCELLED(run.runId) : FAILED(run.runId, { code: 'runtime_error', message: 'runtime ended without a result' }),
    );
  }

  /** Ask a cut-off runtime to return; the run settles when `return()` settles. */
  private stopIterator(run: ActiveRun, it: AsyncIterator<RuntimeEvent> | undefined): void {
    if (!it?.return) {
      run.settle();
      return;
    }
    try {
      void Promise.resolve(it.return()).then(
        () => run.settle(),
        () => run.settle(),
      );
    } catch {
      run.settle();
    }
  }

  /**
   * After `run.ended`, read the rest of the runtime's events so it ends normally; they are dropped
   * (logged once). Stops after `MAX_DRAIN_EVENTS` events or `drainMs` and asks the runtime to return.
   * The run settles when the runtime's iterator ends.
   */
  private drain(run: ActiveRun, it: AsyncIterator<RuntimeEvent>): void {
    const runId = run.runId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((r) => {
      timer = setTimeout(() => r('timeout'), this.drainMs);
    });
    void (async () => {
      for (let n = 0; ; n++) {
        if (n >= MAX_DRAIN_EVENTS) break;
        const step = await Promise.race([it.next(), timedOut]);
        if (step === 'timeout') {
          this.logger.warn('runtime did not end after run.ended; stopping it', { runId, drainMs: this.drainMs });
          break;
        }
        if (step.done) {
          run.settle();
          return;
        }
        if (n === 0) this.logger.warn('runtime sent events after run.ended; dropped', { runId });
      }
      this.stopIterator(run, it);
    })()
      .catch((e: unknown) => {
        run.settle();
        this.logger.debug('runtime failed after run.ended', { runId, error: errMessage(e) });
      })
      .finally(() => clearTimeout(timer));
  }

  /** Map one runtime event to its report; returns the terminal event for `run.ended`. */
  private async onEvent(run: ActiveRun, raw: unknown): Promise<Terminal | undefined> {
    const decoded = parseRuntimeEvent(raw);
    if (decoded.kind !== 'known') {
      this.logger.warn('runtime sent an invalid or unknown event; dropped', {
        runId: run.runId,
        ...(decoded.kind === 'unknown' ? { type: decoded.type.slice(0, 128) } : { error: decoded.error.slice(0, 256) }),
      });
      return undefined;
    }
    let ev: RuntimeEvent = decoded.value;
    if (ev.extensions !== undefined) {
      const bytes = jsonBytes(ev.extensions);
      if (bytes < 0 || bytes > MAX_EXTENSIONS_BYTES) {
        const rest: Partial<RuntimeEvent> = { ...ev };
        delete rest.extensions;
        ev = rest as RuntimeEvent;
        if (!run.extensionsDropped) {
          run.extensionsDropped = true;
          this.report(run, 'system.warning', {
            code: 'extensions_dropped',
            message: `runtime event extensions over ${MAX_EXTENSIONS_BYTES} bytes were dropped`,
          });
        }
      }
    }
    const ext = ev.extensions !== undefined ? { extensions: ev.extensions } : {};
    switch (ev.type) {
      case 'message.started':
        this.report(run, ev.type, { messageId: ev.messageId, role: 'assistant', ...ext });
        return undefined;
      case 'message.delta': {
        const chunkIndex = run.chunks.get(ev.messageId) ?? 0;
        run.chunks.set(ev.messageId, chunkIndex + 1);
        this.report(run, ev.type, { messageId: ev.messageId, chunkIndex, text: ev.text, ...ext });
        return undefined;
      }
      case 'message.completed':
      case 'tool.started':
      case 'tool.updated':
      case 'tool.completed':
      case 'tool.failed': {
        const { type, ...payload } = ev;
        this.report(run, type, payload);
        return undefined;
      }
      case 'warning':
        this.report(run, 'system.warning', { code: ev.code, message: ev.message, ...ext });
        return undefined;
      case 'session.ref':
        if (ev.ref) await this.setNativeRef(run, ev.ref);
        else this.logger.warn('runtime sent an empty session.ref; dropped', { runId: run.runId });
        return undefined;
      case 'run.ended':
        if (ev.outcome === 'completed') {
          return { type: 'run.completed', payload: { runId: run.runId, durationMs: Date.now() - run.startedAt, ...ext } };
        }
        if (ev.error.code === 'native_session_lost') await this.setNativeRef(run, undefined);
        return FAILED(run.runId, ev.error);
    }
  }

  private async setNativeRef(run: ActiveRun, ref: string | undefined): Promise<void> {
    try {
      if (ref === undefined) await this.state.clearNativeRef(run.sessionId);
      else await this.state.setSession(run.sessionId, { nativeRef: ref });
    } catch (e) {
      this.logger.error('could not store the native session ref', { runId: run.runId, error: errMessage(e) });
    }
  }

  /**
   * A runtime asks before acting: guard (`runtime.<kind>`), then auto-allow in the `grant` tier
   * (audited `approval.auto`), else ask the site (`approval.requested`) and wait for `decide`.
   */
  private async requestApproval(run: ActiveRun, req: ApprovalRequest, siteTool?: string): Promise<ApprovalAnswer> {
    if (run.ended || run.cancelled) throw abortError();
    const kind = String(req.kind).slice(0, 64);
    const ids = { sessionId: run.sessionId, runId: run.runId };
    const target: RuntimeActionTarget = {
      ...(req.command !== undefined && { command: req.command }),
      ...(req.path !== undefined && { path: req.path }),
      ...(req.host !== undefined && { host: req.host }),
      ...(req.url !== undefined && { url: req.url }),
      ...(siteTool !== undefined && { tool: siteTool }),
    };
    const request: RuntimeActionRequest = {
      category: req.kind,
      runtime: run.runtime,
      ...(Object.keys(target).length > 0 && { target }),
    };
    // The user attached these files to this very run: reading them needs neither the workspace
    // grant (they live in the run's scratch dir) nor another question.
    if (req.kind === 'read' && req.path !== undefined && (await isOwnAttachment(run, req.path))) {
      if (run.ended || run.cancelled) throw abortError();
      await this.audit.append({ ...ids, action: 'approval.auto', grantRef: null, decision: 'allow', detail: { kind, attachment: true } });
      return 'allow';
    }
    const d = await this.check({ kind: 'runtimeAction', ...ids, ...request }, ids);
    if (!d.allow) return 'deny';
    if (run.ended || run.cancelled) throw abortError();
    if (run.permission === 'grant') {
      await this.audit.append({ ...ids, action: 'approval.auto', grantRef: d.grantRef, decision: 'allow', detail: { kind } });
      return 'allow';
    }
    const id = `apr_${randomUUID()}`;
    const p = new Promise<ApprovalAnswer>((resolve, reject) => {
      this.approvals.set(id, { resolve, reject, run, request });
      run.approvals.add(id);
    });
    const detail = {
      ...(req.command !== undefined && { command: req.command }),
      ...(req.path !== undefined && { path: req.path }),
      ...(req.host !== undefined && { host: req.host }),
      ...(req.url !== undefined && { url: req.url }),
      ...(req.description !== undefined && { description: req.description }),
    };
    const reported = this.report(run, 'approval.requested', { approval: { id, runId: run.runId, title: req.title, kind, detail } });
    void reported.then((ok) => {
      const w = this.approvals.get(id);
      if (ok || !w) return;
      this.approvals.delete(id);
      run.approvals.delete(id);
      w.reject(new Error('could not report the approval request'));
    });
    return p;
  }

  private async callSiteTool(run: ActiveRun, name: string, input: unknown): Promise<SiteToolOutcome> {
    if (run.ended || run.cancelled) throw abortError();
    const action: GrantAction = { kind: 'siteTool', name, sessionId: run.sessionId, runId: run.runId };
    const inputBytes = jsonBytes(input);
    const descriptor = run.tools.find((t) => t.name === name);
    if (!descriptor) {
      await this.refuse(action, 'tool_not_offered', { detail: { inputBytes } });
      return { ok: false, error: { code: 'tool_not_offered', message: `tool "${name}" was not offered to this run` } };
    }
    // Its report could never be delivered (the hub refuses oversized batches): refuse it here.
    if (inputBytes > MAX_TOOL_INPUT_BYTES) {
      await this.refuse(action, 'invalid_request', { detail: { inputBytes } });
      return { ok: false, error: { code: 'invalid_request', message: 'tool input too large' } };
    }
    const d = await this.check(action, { sessionId: run.sessionId, runId: run.runId, detail: { inputBytes } });
    if (!d.allow) return { ok: false, error: { code: d.code, message: d.message } };
    if (descriptor.requiresConfirmation) {
      const answer = await this.requestApproval(
        run,
        { kind: 'site', title: descriptor.description || name, command: `${name}(${compactArgs(input)})` },
        name,
      );
      if (answer !== 'allow') return { ok: false, error: { code: 'tool_declined', message: `site tool "${name}" was declined` } };
    }
    if (run.ended || run.cancelled) throw abortError();
    const toolCallId = `tc_${randomUUID()}`;
    const p = new Promise<SiteToolOutcome>((resolve, reject) => {
      this.toolCalls.set(toolCallId, { resolve, reject, run });
      run.toolCalls.add(toolCallId);
    });
    const reported = this.emit({
      kind: 'toolCall',
      toolCallId,
      sessionId: run.sessionId,
      runId: run.runId,
      name,
      input,
      at: this.now().toISOString(),
    });
    void reported.then((ok) => {
      const w = this.toolCalls.get(toolCallId);
      if (ok || !w) return;
      this.toolCalls.delete(toolCallId);
      run.toolCalls.delete(toolCallId);
      w.resolve({ ok: false, error: { code: 'internal', message: 'could not report the tool call' } });
    });
    return p;
  }

  private rejectWaits(run: ActiveRun): void {
    for (const id of run.approvals) {
      this.approvals.get(id)?.reject(abortError());
      this.approvals.delete(id);
    }
    run.approvals.clear();
    for (const id of run.toolCalls) {
      this.toolCalls.get(id)?.reject(abortError());
      this.toolCalls.delete(id);
    }
    run.toolCalls.clear();
  }

  private async cleanup(runId: string, prepared: PreparedExec): Promise<void> {
    try {
      await prepared.cleanup();
    } catch (e) {
      this.logger.error('could not clean up the run environment', { runId, error: errMessage(e) });
    }
  }

  /**
   * End a run once: enqueue its terminal event, stop the runtime and wait for it to end (at most
   * `settleMs`), clean up, then forget the run.
   */
  private finish(run: ActiveRun, terminal: Terminal): Promise<void> {
    if (run.ended) return run.done ?? Promise.resolve();
    run.ended = true;
    clearTimeout(run.graceTimer);
    // A run whose runtime reported its end keeps its signal: the backend may linger to flush its
    // native session (the adapters kill it after `LINGER_KILL_MS`). It is aborted only when the
    // linger bound fires or `stopAll` hurries it (ledger "Ruling (final B1)").
    if (!run.reportedEnd) run.ac.abort();
    this.rejectWaits(run);
    run.cut.abort();
    run.done = (async () => {
      await this.report(run, terminal.type, terminal.payload);
      if (run.mcp) {
        await run.mcp.close().catch((e: unknown) => {
          this.logger.error('could not close the site MCP server', { runId: run.runId, error: errMessage(e) });
        });
      }
      await this.waitSettled(run);
      if (run.prepared) await this.cleanup(run.runId, run.prepared);
      try {
        await this.state.removeRun(run.runId);
      } catch (e) {
        this.logger.error('could not remove finished run from state', { runId: run.runId, error: errMessage(e) });
      }
      this.runs.delete(run.runId);
    })();
    return run.done;
  }

  /**
   * Wait until the run's runtime has ended: at most `lingerMs` when the runtime reported the end
   * itself, else (or once `stopAll` hurries it) at most `settleMs`.
   */
  private async waitSettled(run: ActiveRun): Promise<void> {
    const ms = run.reportedEnd && !run.hurried ? this.lingerMs : this.settleMs;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let timeUp!: () => void;
    const late = new Promise<true>((r) => (timeUp = () => r(true)));
    const arm = (after: number) => timers.push(setTimeout(timeUp, after));
    arm(ms);
    run.hurry = () => arm(this.settleMs);
    const wasLate = await Promise.race([run.settled.then(() => false), late]);
    delete run.hurry;
    for (const t of timers) clearTimeout(t);
    if (wasLate) {
      run.ac.abort();
      this.logger.warn('runtime did not end in time; cleaning up anyway', { runId: run.runId, waitedMs: ms });
    }
  }

  /** Wait (at most `settleMs`, or until the run is cancelled or cut off) for the previous run of the session to end. */
  private async waitPrevious(run: ActiveRun, previous: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onCut: (() => void) | undefined;
    const late = await Promise.race([
      previous.then(() => false),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(true), this.settleMs);
        onCut = () => r(false);
        run.ac.signal.addEventListener('abort', onCut, { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (onCut) run.ac.signal.removeEventListener('abort', onCut);
    if (late) {
      this.logger.warn('the previous run of this session did not end in time; starting anyway', { runId: run.runId, settleMs: this.settleMs });
    }
  }

  /** Enqueue one event of `run`. */
  private report(run: ActiveRun, type: string, payload: Record<string, unknown>): Promise<boolean> {
    return this.emit({ kind: 'event', sessionId: run.sessionId, runId: run.runId, type, payload, at: this.now().toISOString() });
  }

  /** Enqueue a report after every earlier one; resolves `false` (logged, never thrown) if the sink failed. */
  private emit(r: OutgoingReport): Promise<boolean> {
    const next = this.emitChain.then(() => this.sink.enqueue(r));
    this.emitChain = next.catch(() => {});
    return next.then(
      () => true,
      (e: unknown) => {
        this.logger.error('could not enqueue report', {
          kind: r.kind,
          type: r.kind === 'event' ? r.type : undefined,
          error: errMessage(e),
        });
        return false;
      },
    );
  }
}

/** Where an attachment was when the host downloaded it: its real path and its inode. */
type AttachmentStamp = { real: string; dev: number; ino: number };

async function stampOf(path: string): Promise<AttachmentStamp> {
  const st = await lstat(path);
  return { real: await realpath(path), dev: st.dev, ino: st.ino };
}

/**
 * Whether `path` is one of the files the host downloaded for `run`, still that same file: a regular
 * file (not a symlink the run put in its place) with one link (not a hard link to something else),
 * the same inode (not replaced) and resolving where it did when downloaded (no swapped parent dir).
 */
async function isOwnAttachment(run: ActiveRun, path: string): Promise<boolean> {
  const was = isAbsolute(path) ? run.attachmentPaths?.get(path) : undefined;
  if (was === undefined) return false;
  try {
    const st = await lstat(path);
    return st.isFile() && st.nlink === 1 && st.dev === was.dev && st.ino === was.ino && (await realpath(path)) === was.real;
  } catch {
    return false;
  }
}
