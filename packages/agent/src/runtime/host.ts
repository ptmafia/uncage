import { randomUUID } from 'node:crypto';
import { MAX_REPORTS_BODY_BYTES, type ErrorBody, type RunPermission, type ToolDescriptor } from '@uncage/protocol';
import { jsonBytes, type AuditEntry, type AuditLog } from '../audit.js';
import type { GrantAction, GrantDecision, GrantGuard } from '../grants.js';
import { silentLogger, type AgentLogger } from '../logger.js';
import type { OutgoingReport } from '../outbox.js';
import type { SiteState } from '../state.js';
import type { RuntimeRegistry } from './registry.js';
import type { HostedRuntime, HostRunContext, HostRunInput, HostRuntimeEvent, SiteToolOutcome } from './types.js';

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
};

/** Safe scalar audit detail (never prompt text or tool inputs, only lengths). */
export type AuditDetail = NonNullable<AuditEntry['detail']>;

const DEFAULT_CANCEL_GRACE_MS = 5000;
/** Largest site tool call input (JSON bytes): its report must fit a report batch with room to spare. */
export const MAX_TOOL_INPUT_BYTES = MAX_REPORTS_BODY_BYTES - 64 * 1024;

/** Runtime event types forwarded to the hub as-is (§7.1: a fixed set; extras go in payload fields). */
const FORWARDED: ReadonlySet<string> = new Set([
  'message.started',
  'message.delta',
  'message.completed',
  'tool.started',
  'tool.updated',
  'tool.completed',
  'tool.failed',
  'system.warning',
]);

type Terminal = { type: 'run.completed' | 'run.failed' | 'run.cancelled' | 'run.incomplete'; payload: Record<string, unknown> };

type Waiter<T> = { resolve(v: T): void; reject(e: unknown): void };

type ActiveRun = {
  runId: string;
  sessionId: string;
  tools: ToolDescriptor[];
  startedAt: number;
  ac: AbortController;
  /** Set once cancel was asked for; the terminal event becomes `run.cancelled`. */
  cancelled: boolean;
  /** Set once the terminal event is decided; later runtime events are dropped. */
  ended: boolean;
  /** Resolves when the host stops consuming the runtime's iterator. */
  abandon: () => void;
  abandoned: Promise<void>;
  graceTimer?: ReturnType<typeof setTimeout>;
  approvals: Set<string>;
  toolCalls: Set<string>;
  /** Resolves when the terminal event is enqueued and the run is removed from state. */
  done?: Promise<void>;
};

const abortError = (): Error => new DOMException('run is no longer active', 'AbortError');
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isErrorBody = (v: unknown): v is ErrorBody =>
  isRecord(v) && typeof v.code === 'string' && typeof v.message === 'string';

const unavailableRuntime = (id: string, why: string): ErrorBody => ({
  code: 'runtime_unavailable',
  message: `runtime "${id}": ${why}`,
});

/**
 * Phase-2 internal runtime interface (unstable; its runtime seam is replaced by the protocol
 * `Runtime` contract in phase 3).
 *
 * Drives runtimes for one site: starts runs, maps their events to reports, brokers approvals and
 * site tool calls, and passes every runtime action through the `GrantGuard` with one audit entry.
 *
 * Each run reports `run.started`, the runtime's events, then exactly one terminal event, and is
 * removed from `SiteState` after that terminal event is enqueued. Every event carries `runId`.
 */
export class RuntimeHost {
  /** The site this host acts for (the name grants and audit entries use). */
  readonly site: string;
  private readonly registry: RuntimeRegistry;
  private readonly guard: GrantGuard;
  private readonly audit: AuditLog;
  private readonly state: SiteState;
  private readonly sink: ReportSink;
  private readonly logger: AgentLogger;
  private readonly cancelGraceMs: number;
  private readonly now: () => Date;

  private readonly runs = new Map<string, ActiveRun>();
  private readonly approvals = new Map<string, Waiter<'allow' | 'deny'> & { run: ActiveRun }>();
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
    registry: RuntimeRegistry;
    guard: GrantGuard;
    audit: AuditLog;
    state: SiteState;
    sink: ReportSink;
    logger?: AgentLogger;
    cancelGraceMs?: number;
    now?: () => Date;
  }) {
    this.site = o.site;
    this.registry = o.registry;
    this.guard = o.guard;
    this.audit = o.audit;
    this.state = o.state;
    this.sink = o.sink;
    this.logger = o.logger ?? silentLogger;
    this.cancelGraceMs = o.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.now = o.now ?? (() => new Date());
  }

  /**
   * Ask the guard about `action` and write one audit entry (`command.<op>`, `tool.<name>` or
   * `approval.decide`). A guard that throws counts as a `grant_denied` deny (fail closed).
   * `ctx.detail` must hold only safe scalars (lengths, never prompt text or tool inputs).
   */
  async check(
    action: GrantAction,
    ctx: { sessionId?: string; runId?: string; detail?: AuditDetail },
  ): Promise<GrantDecision> {
    let d: GrantDecision;
    try {
      d = await this.guard.check(this.site, action);
    } catch (e) {
      this.logger.error('grant guard threw; denying', { error: e instanceof Error ? e.message : String(e) });
      d = { allow: false, grantRef: null, code: 'grant_denied', message: 'grant check failed' };
    }
    const detail: AuditDetail = { ...ctx.detail };
    let name: string;
    switch (action.kind) {
      case 'command':
        name = `command.${action.op}`;
        if (action.runtime !== undefined) detail.runtime = action.runtime;
        if (action.permission !== undefined) detail.permission = action.permission;
        break;
      case 'siteTool':
        name = `tool.${action.name}`;
        break;
      case 'approval':
        name = 'approval.decide';
        detail.requested = action.decision;
        break;
    }
    if (!d.allow) detail.code = d.code;
    const sessionId = ctx.sessionId ?? action.sessionId;
    const runId = ctx.runId ?? action.runId;
    await this.audit.append({
      ...(sessionId !== undefined && { sessionId }),
      ...(runId !== undefined && { runId }),
      action: name,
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
    const name = action.kind === 'command' ? `command.${action.op}` : action.kind === 'siteTool' ? `tool.${action.name}` : 'approval.decide';
    const sessionId = ctx.sessionId ?? action.sessionId;
    const runId = ctx.runId ?? action.runId;
    await this.audit.append({
      ...(sessionId !== undefined && { sessionId }),
      ...(runId !== undefined && { runId }),
      action: name,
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
    const runtime = this.registry.get(a.runtime);
    if (!runtime) return { ok: false, error: this.runtimeError(a.runtime) ?? unavailableRuntime(a.runtime, 'unavailable') };
    if (this.runs.has(a.runId)) {
      return { ok: false, error: { code: 'invalid_request', message: `run ${a.runId} is already active` } };
    }
    for (const r of this.runs.values()) {
      if (r.sessionId === a.sessionId) {
        return { ok: false, error: { code: 'session_busy', message: `session already has an active run (${r.runId})` } };
      }
    }
    let launched = false;
    return {
      ok: true,
      launch: () => {
        if (launched) return;
        launched = true;
        this.launch(runtime, a);
      },
    };
  }

  /** Why runtime `id` cannot run (`runtime_unavailable`), or null when it is loaded and available. */
  runtimeError(id: string): ErrorBody | null {
    if (this.registry.get(id)) return null;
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
      void this.finish(run, { type: 'run.cancelled', payload: { runId } });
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
    const d = await this.check(
      { kind: 'approval', approvalId: a.approvalId, decision: a.decision, sessionId: run.sessionId, runId: run.runId },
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

  /** Abort every run and report `run.incomplete { runId, reason, droppedReports: 0 }` as its terminal event. */
  async stopAll(reason: string): Promise<void> {
    if (!this.halted) this.halted = { reason, silent: false };
    await Promise.all(
      [...this.runs.values()].map((run) =>
        run.ended
          ? run.done
          : this.finish(run, { type: 'run.incomplete', payload: { runId: run.runId, reason, droppedReports: 0 } }),
      ),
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
      run.abandon();
    }
    this.runs.clear();
  }

  /** The session and run of a pending site tool call, when this host issued it. */
  toolCallRun(toolCallId: string): { sessionId: string; runId: string } | undefined {
    const w = this.toolCalls.get(toolCallId);
    return w ? { sessionId: w.run.sessionId, runId: w.run.runId } : undefined;
  }

  private launch(runtime: HostedRuntime, a: StartRunArgs): void {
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
          this.logger.error('could not remove run from state', { runId: a.runId, error: e instanceof Error ? e.message : String(e) });
        });
      })();
      return;
    }
    let abandon!: () => void;
    const abandoned = new Promise<void>((r) => (abandon = r));
    const run: ActiveRun = {
      runId: a.runId,
      sessionId: a.sessionId,
      tools: a.tools,
      startedAt: Date.now(),
      ac: new AbortController(),
      cancelled: false,
      ended: false,
      abandon,
      abandoned,
      approvals: new Set(),
      toolCalls: new Set(),
    };
    this.runs.set(run.runId, run);
    const nativeRef = this.state.session(a.sessionId)?.nativeRef;
    const input: HostRunInput = {
      sessionId: a.sessionId,
      runId: a.runId,
      prompt: a.prompt,
      permission: a.permission,
      tools: a.tools,
      settings: a.settings,
      ...(nativeRef !== undefined && { nativeRef }),
    };
    void this.drive(run, runtime, input).catch((e: unknown) => {
      this.logger.error('run driver failed', { runId: run.runId, error: e instanceof Error ? e.message : String(e) });
    });
  }

  private async drive(run: ActiveRun, runtime: HostedRuntime, input: HostRunInput): Promise<void> {
    void this.emit({
      kind: 'event',
      sessionId: run.sessionId,
      runId: run.runId,
      type: 'run.started',
      payload: { run: { id: run.runId, sessionId: run.sessionId, prompt: input.prompt } },
      at: this.now().toISOString(),
    });
    const ctx: HostRunContext = {
      signal: run.ac.signal,
      requestApproval: (req) => this.requestApproval(run, req),
      callSiteTool: (name, toolInput) => this.callSiteTool(run, name, toolInput),
    };
    let iterator: AsyncIterator<HostRuntimeEvent> | undefined;
    const CUT = Symbol('cut');
    // One listener per run on `abandoned` (not one per event): it ends whichever step is pending.
    let cutStep: (() => void) | undefined;
    void run.abandoned.then(() => cutStep?.());
    try {
      iterator = runtime.run(input, ctx)[Symbol.asyncIterator]();
      const it = iterator;
      for (;;) {
        if (run.ended) break;
        const step = await new Promise<IteratorResult<HostRuntimeEvent> | typeof CUT>((resolve, reject) => {
          cutStep = () => resolve(CUT);
          it.next().then(resolve, reject);
        });
        cutStep = undefined;
        if (step === CUT || run.ended) break;
        if (step.done) break;
        const terminal = await this.onEvent(run, step.value);
        if (terminal) {
          // A failure reported in response to a cancel is still a cancellation.
          await this.finish(run, run.cancelled ? { type: 'run.cancelled', payload: { runId: run.runId } } : terminal);
          break;
        }
      }
    } catch (e) {
      if (!run.ended) {
        if (run.cancelled) {
          await this.finish(run, { type: 'run.cancelled', payload: { runId: run.runId } });
        } else {
          const message = e instanceof Error ? e.message : String(e);
          await this.finish(run, { type: 'run.failed', payload: { runId: run.runId, error: { code: 'runtime_error', message } } });
        }
      }
      return;
    }
    if (run.ended) {
      // Cut off (cancel grace, stopAll, runtime run.failed): stop the runtime best-effort, don't wait for it.
      if (iterator?.return) {
        try {
          void Promise.resolve(iterator.return()).catch(() => {});
        } catch {
          /* ignore */
        }
      }
      return;
    }
    await this.finish(
      run,
      run.cancelled
        ? { type: 'run.cancelled', payload: { runId: run.runId } }
        : { type: 'run.completed', payload: { runId: run.runId, durationMs: Date.now() - run.startedAt } },
    );
  }

  /** Map one runtime event; returns a terminal event when the runtime reported a failure. */
  private async onEvent(run: ActiveRun, ev: HostRuntimeEvent): Promise<Terminal | undefined> {
    const type: unknown = isRecord(ev) ? ev.type : undefined;
    if (type === 'native.ref') {
      const ref = (ev as { ref?: unknown }).ref;
      if (typeof ref === 'string' && ref) {
        try {
          await this.state.setSession(run.sessionId, { nativeRef: ref });
        } catch (e) {
          this.logger.error('could not store native ref', { runId: run.runId, error: e instanceof Error ? e.message : String(e) });
        }
      } else {
        this.logger.warn('runtime sent a native.ref without a ref; dropped', { runId: run.runId });
      }
      return undefined;
    }
    if (type === 'run.failed') {
      const error = (ev as { error?: unknown }).error;
      return {
        type: 'run.failed',
        payload: {
          runId: run.runId,
          error: isErrorBody(error) ? error : { code: 'runtime_error', message: 'runtime failed' },
        },
      };
    }
    if (typeof type !== 'string' || !FORWARDED.has(type)) {
      this.logger.warn('runtime sent an event type the host does not forward; dropped', {
        runId: run.runId,
        type: typeof type === 'string' ? type.slice(0, 128) : typeof type,
      });
      return undefined;
    }
    const payload = (ev as { payload?: unknown }).payload;
    if (!isRecord(payload)) {
      this.logger.warn('runtime event without an object payload; dropped', { runId: run.runId, type });
      return undefined;
    }
    void this.emit({
      kind: 'event',
      sessionId: run.sessionId,
      runId: run.runId,
      type,
      payload,
      at: this.now().toISOString(),
    });
    return undefined;
  }

  private requestApproval(run: ActiveRun, req: { title: string; detail?: unknown }): Promise<'allow' | 'deny'> {
    if (run.ended || run.cancelled) return Promise.reject(abortError());
    const id = `apr_${randomUUID()}`;
    const p = new Promise<'allow' | 'deny'>((resolve, reject) => {
      this.approvals.set(id, { resolve, reject, run });
      run.approvals.add(id);
    });
    const reported = this.emit({
      kind: 'event',
      sessionId: run.sessionId,
      runId: run.runId,
      type: 'approval.requested',
      payload: {
        approval: { id, runId: run.runId, title: req.title, ...(req.detail !== undefined && { detail: req.detail }) },
      },
      at: this.now().toISOString(),
    });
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
    if (!run.tools.some((t) => t.name === name)) {
      await this.refuse(action, 'tool_not_offered', { detail: { inputBytes } });
      return { ok: false, error: { code: 'tool_not_offered', message: `tool "${name}" was not offered to this run` } };
    }
    // Its report could never be delivered (the hub refuses oversized batches): refuse it here.
    if (inputBytes > MAX_TOOL_INPUT_BYTES) {
      await this.refuse(action, 'invalid_request', { detail: { inputBytes } });
      return { ok: false, error: { code: 'invalid_request', message: 'tool input too large' } };
    }
    const d = await this.check(
      action,
      { sessionId: run.sessionId, runId: run.runId, detail: { inputBytes } },
    );
    if (!d.allow) return { ok: false, error: { code: d.code, message: d.message } };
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

  /** End a run once: enqueue its terminal event, stop the runtime, then forget the run. */
  private finish(run: ActiveRun, terminal: Terminal): Promise<void> {
    if (run.ended) return run.done ?? Promise.resolve();
    run.ended = true;
    clearTimeout(run.graceTimer);
    run.ac.abort();
    this.rejectWaits(run);
    run.abandon();
    run.done = (async () => {
      await this.emit({
        kind: 'event',
        sessionId: run.sessionId,
        runId: run.runId,
        type: terminal.type,
        payload: terminal.payload,
        at: this.now().toISOString(),
      });
      try {
        await this.state.removeRun(run.runId);
      } catch (e) {
        this.logger.error('could not remove finished run from state', {
          runId: run.runId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
      this.runs.delete(run.runId);
    })();
    return run.done;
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
          error: e instanceof Error ? e.message : String(e),
        });
        return false;
      },
    );
  }
}
