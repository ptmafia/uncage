import { EVENT_TYPE_PATTERN, HUB_ONLY_EVENT_TYPES, parseEvent, parseReport, type HubEvent, type Report } from '@uncage/protocol';
import { logKey, type LogRef } from './bus/index.js';
import { HubHttpError } from './http/errors.js';
import { silentLogger, type HubLogger } from './logger.js';
import type { HubStore, HubTx, MachineRecord, RunRecord, RunState, SessionRecord, ToolCallRecord } from './store/types.js';
import { deepLinkOf, type Attention } from './attention.js';
import { refuseUnoffered } from './tools.js';

/** "Log `log` reached `seq`": published on the bus after the ingest transaction commits. */
export type Hint = { log: LogRef; seq: number };

/** `toolCalls`: ids of tool calls inserted by this batch that are runnable (run them after commit). */
export type IngestResult = { cursor: number; skipped: number; hints: Hint[]; toolCalls: string[]; attention: Attention[] };

/** `tools`: names of the site tools registered on this hub (default none: every tool call is refused). */
export type IngestOptions = { now?: string; logger?: HubLogger; tools?: ReadonlySet<string>; attentionContent?: boolean };

/** How each run lifecycle event moves its run. Terminal runs never move (see `transitionRun`). */
const RUN_TRANSITIONS: Record<string, { from: RunState[]; to: RunState }> = {
  'run.started': { from: ['queued'], to: 'running' },
  'run.completed': { from: ['queued', 'running'], to: 'completed' },
  'run.failed': { from: ['queued', 'running'], to: 'failed' },
  'run.cancelled': { from: ['queued', 'running'], to: 'cancelled' },
  'run.incomplete': { from: ['queued', 'running'], to: 'incomplete' },
};

/** Thrown inside the transaction when a concurrent POST moved the report cursor first. */
class CursorMoved extends Error {}

type EventReport = Extract<Report, { kind: 'event' }>;
type Ctx = {
  t: HubTx;
  machine: MachineRecord;
  now: string;
  logger: HubLogger;
  hints: Map<string, Hint>;
  skipped: number;
  tools: ReadonlySet<string>;
  toolCalls: string[];
  attention: Attention[];
  attentionContent: boolean;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

const HUB_ONLY: ReadonlySet<string> = new Set(HUB_ONLY_EVENT_TYPES);

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** An agent's `at` when it is an ISO-8601 date-time that parses, else the hub's clock. */
function validAt(at: string, now: string): string {
  return ISO_8601.test(at) && Number.isFinite(Date.parse(at)) ? at : now;
}

/** A report is routable when it is an object with an integer `seq >= 1`: only then can the cursor move over it. */
function routableSeq(raw: unknown): number | null {
  if (!isRecord(raw)) return null;
  const { seq } = raw;
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 1 ? seq : null;
}

/**
 * Applies one batch of agent reports inside `t`. Reports at or below the machine's report cursor were
 * applied before and are ignored; the rest must continue the cursor without a gap (else 409 with the
 * cursor). The cursor is compare-and-set to the last report before anything else is written, so the
 * machine row is always locked before any session row.
 *
 * Reports that cannot be applied (unknown kind, malformed known kind, another machine's session, ...)
 * still advance the cursor; they are logged and counted in `skipped`.
 */
export async function ingestReports(
  t: HubTx,
  machine: MachineRecord,
  from: number,
  reports: readonly unknown[],
  opts: IngestOptions = {},
): Promise<IngestResult> {
  const seqs = reports.map(routableSeq);
  const bad = seqs.indexOf(null);
  if (bad !== -1) {
    throw new HubHttpError(400, {
      code: 'invalid_request',
      message: `reports[${bad}] has no integer seq >= 1`,
      details: { index: bad },
    });
  }
  const cursor = await t.getReportCursor(machine.id);
  const gap = () =>
    new HubHttpError(409, {
      code: 'invalid_request',
      message: `Reports must continue the hub cursor ${cursor} without a gap`,
      details: { cursor },
    });
  if (from > cursor) throw gap();
  const fresh: unknown[] = [];
  let next = cursor + 1;
  reports.forEach((raw, i) => {
    const seq = seqs[i]!;
    if (seq <= cursor) return;
    if (seq !== next) throw gap();
    fresh.push(raw);
    next++;
  });
  if (fresh.length === 0) return { cursor, skipped: 0, hints: [], toolCalls: [], attention: [] };

  const to = next - 1;
  if (!(await t.advanceReportCursor(machine.id, cursor, to))) throw new CursorMoved();

  const ctx: Ctx = {
    t,
    machine,
    now: opts.now ?? new Date().toISOString(),
    logger: opts.logger ?? silentLogger,
    hints: new Map(),
    skipped: 0,
    tools: opts.tools ?? new Set(),
    toolCalls: [],
    attention: [],
    attentionContent: opts.attentionContent === true,
  };
  for (const raw of fresh) await applyIsolated(ctx, raw);
  return { cursor: to, skipped: ctx.skipped, hints: [...ctx.hints.values()], toolCalls: ctx.toolCalls, attention: ctx.attention };
}

/**
 * One POST: `ingestReports` in a single transaction. When a concurrent POST
 * from the same machine wins the cursor, retries once against the new cursor; if it loses again,
 * applies nothing and answers the stored cursor so the agent resends from there.
 */
export async function ingest(
  store: HubStore,
  machine: MachineRecord,
  from: number,
  reports: readonly unknown[],
  opts: IngestOptions = {},
): Promise<IngestResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await store.tx((t) => ingestReports(t, machine, from, reports, opts));
    } catch (e) {
      if (!(e instanceof CursorMoved)) throw e;
    }
  }
  const cursor = await store.tx((t) => t.getReportCursor(machine.id));
  return { cursor, skipped: 0, hints: [], toolCalls: [], attention: [] };
}

/** SQLSTATE class 40 (rollback), 08 (connection), 57 (operator intervention) or 55P03 (lock not available). */
export function isTransientDbError(e: unknown): boolean {
  const code = isRecord(e) ? e.code : undefined;
  return typeof code === 'string' && (/^(40|08|57)/.test(code) || code === '55P03');
}

/**
 * Applies one report inside a savepoint: a database error while applying it (a value the store
 * refuses, a constraint) undoes only that report's writes, and the report is skipped like any other
 * report the hub cannot apply. The batch, and the cursor move over it, still commit.
 */
async function applyIsolated(ctx: Ctx, raw: unknown): Promise<void> {
  const hints = new Map(ctx.hints);
  const toolCalls = ctx.toolCalls.length;
  const attention = ctx.attention.length;
  try {
    await ctx.t.savepoint(() => applyReport(ctx, raw));
  } catch (e) {
    // A transient error (deadlock, connection loss, lock timeout) says nothing about the report: fail the
    // batch so the agent resends it, rather than skipping a report that would apply on retry.
    if (isTransientDbError(e)) throw e;
    ctx.hints = hints;
    ctx.toolCalls.length = toolCalls;
    ctx.attention.length = attention; // only state that committed may notify (I3)
    skip(ctx, raw, `failed to apply: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function skip(ctx: Ctx, raw: unknown, reason: string): void {
  ctx.skipped++;
  ctx.logger.warn('uncage hub: skipped agent report', {
    machineId: ctx.machine.id,
    seq: isRecord(raw) ? raw.seq : undefined,
    kind: isRecord(raw) ? raw.kind : undefined,
    reason,
  });
}

function hint(ctx: Ctx, log: LogRef, seq: number): void {
  const key = logKey(log);
  const prev = ctx.hints.get(key);
  if (!prev || prev.seq < seq) ctx.hints.set(key, { log, seq });
}

/** The session when it exists and belongs to the reporting machine, else null. */
async function ownSession(ctx: Ctx, sessionId: string): Promise<SessionRecord | null> {
  const s = await ctx.t.getSession(sessionId);
  return s && s.machineId === ctx.machine.id ? s : null;
}

async function append(ctx: Ctx, e: Omit<HubEvent, 'seq' | 'v'>): Promise<void> {
  const stored = await ctx.t.appendEvent({ ...e, v: ctx.machine.protocol });
  hint(ctx, { kind: 'session', id: stored.sessionId }, stored.seq);
}

async function applyReport(ctx: Ctx, raw: unknown): Promise<void> {
  const d = parseReport(raw);
  if (d.kind === 'unknown') return skip(ctx, raw, `unknown report kind "${d.type}"`);
  if (d.kind === 'invalid') return skip(ctx, raw, `malformed report: ${d.error}`);
  const r = d.value;
  switch (r.kind) {
    case 'event':
      return applyEvent(ctx, raw, r);
    case 'commandResult':
      return applyCommandResult(ctx, raw, r);
    case 'toolCall': {
      const session = await ownSession(ctx, r.sessionId);
      if (!session) return skip(ctx, raw, `session ${r.sessionId} is not this machine's`);
      const run = await sessionRun(ctx, session, r.runId);
      if (!run) return skip(ctx, raw, `run ${r.runId} is not in session ${session.id}`);
      return applyToolCall(ctx, run, r);
    }
  }
}

/**
 * Records the call once (a repeated report of the same id changes nothing). A call whose tool the
 * run was not offered, or that this hub does not register, is answered `tool_not_offered` in this
 * transaction; any other is left pending for `runToolCall` after commit.
 */
async function applyToolCall(ctx: Ctx, run: RunRecord, r: Extract<Report, { kind: 'toolCall' }>): Promise<void> {
  const call: ToolCallRecord = {
    id: r.toolCallId,
    sessionId: run.sessionId,
    runId: run.id,
    machineId: ctx.machine.id,
    name: r.name,
    input: r.input,
    state: 'pending',
    createdAt: ctx.now,
  };
  if ((await ctx.t.insertToolCall(call)) === 'exists') return;
  const seq = await refuseUnoffered(ctx.t, call, run.tools, ctx.tools, ctx.now);
  if (seq === null) ctx.toolCalls.push(call.id);
  else hint(ctx, { kind: 'machine', id: ctx.machine.id }, seq);
}

/** Queues an attention for after commit; `content` only when the site opted in. */
function attend(ctx: Ctx, session: SessionRecord, a: Pick<Attention, 'kind' | 'runId' | 'approvalId'>, content: Attention['content']): void {
  const text = ctx.attentionContent && content && (content.title !== undefined || content.text !== undefined) ? { content } : {};
  ctx.attention.push({ kind: a.kind, userId: session.userId, sessionId: session.id, ...(a.runId ? { runId: a.runId } : {}), ...(a.approvalId ? { approvalId: a.approvalId } : {}), deepLink: deepLinkOf(session.id), ...text });
}

/** The run when it exists and belongs to `session`, else null. */
async function sessionRun(ctx: Ctx, session: SessionRecord, runId: string | undefined): Promise<RunRecord | null> {
  const run = runId === undefined ? null : await ctx.t.getRun(runId);
  return run && run.sessionId === session.id ? run : null;
}

function runIdOf(r: EventReport): string | undefined {
  if (r.runId !== undefined) return r.runId;
  if (!isRecord(r.payload)) return undefined;
  return str(r.payload.runId) ?? (isRecord(r.payload.run) ? str(r.payload.run.id) : undefined);
}

function approvalPayloadRunId(payload: unknown): string | undefined {
  return isRecord(payload) && isRecord(payload.approval) ? str(payload.approval.runId) : undefined;
}

/**
 * The run id an event is stored under, before checking that the run belongs to the session:
 * - run lifecycle events: the envelope's, else the payload's `runId` / `run.id`;
 * - `approval.requested`: the envelope's, else `payload.approval.runId` (the row and the event share
 *   it); both present and different is a malformed report (`conflict`);
 * - anything else: the envelope's.
 */
function eventRunId(r: EventReport, lifecycle: boolean): { runId: string | undefined } | 'conflict' {
  if (lifecycle) return { runId: runIdOf(r) };
  if (r.type !== 'approval.requested') return { runId: r.runId };
  const inPayload = approvalPayloadRunId(r.payload);
  if (r.runId !== undefined && inPayload !== undefined && r.runId !== inPayload) return 'conflict';
  return { runId: r.runId ?? inPayload };
}

async function applyEvent(ctx: Ctx, raw: unknown, r: EventReport): Promise<void> {
  if (!EVENT_TYPE_PATTERN.test(r.type)) return skip(ctx, raw, `event type ${JSON.stringify(r.type.slice(0, 200))} does not match EVENT_TYPE_PATTERN`);
  // The hub authors these itself while changing its own state (I1); an agent may not.
  if (HUB_ONLY.has(r.type)) return skip(ctx, raw, `${r.type} is authored by the hub only`);
  const session = await ownSession(ctx, r.sessionId);
  if (!session) return skip(ctx, raw, `session ${r.sessionId} is not this machine's`);
  const move = RUN_TRANSITIONS[r.type];
  const resolved = eventRunId(r, move !== undefined);
  if (resolved === 'conflict') {
    return skip(ctx, raw, `approval.requested: envelope runId ${r.runId ?? ''} differs from payload.approval.runId`);
  }
  let { runId } = resolved;
  // Any event but a lifecycle or approval one keeps its run id only when that run belongs to the
  // session (else it is stored without one); those two are skipped below when their run is not.
  if (!move && r.type !== 'approval.requested' && runId !== undefined && !(await sessionRun(ctx, session, runId))) runId = undefined;
  const envelope = {
    sessionId: session.id,
    ...(runId !== undefined ? { runId } : {}),
    type: r.type,
    at: validAt(r.at, ctx.now),
    payload: r.payload,
  };
  // Unknown event types are stored as they came; known ones must have a valid payload.
  const decoded = parseEvent({ ...envelope, seq: 0, v: ctx.machine.protocol });
  if (decoded.kind === 'invalid') return skip(ctx, raw, `malformed ${r.type} event: ${decoded.error}`);

  if (decoded.kind === 'known') {
    if (move) {
      // The hub is the authority on run state (I1): an event it refuses to apply is not recorded.
      const run = await sessionRun(ctx, session, runId);
      if (!run) return skip(ctx, raw, `${r.type}: run ${runId ?? '(none)'} is not in session ${session.id}`);
      if (!(await ctx.t.transitionRun(run.id, move.from, move.to, ctx.now))) {
        return skip(ctx, raw, `${r.type}: run ${run.id} cannot move from ${run.state} to ${move.to}`);
      }
      if (move.to === 'completed' || move.to === 'failed') {
        const err = isRecord(r.payload) && isRecord(r.payload.error) ? str(r.payload.error.message) : undefined;
        attend(ctx, session, { kind: move.to === 'failed' ? 'run.failed' : 'run.completed', runId: run.id }, {
          ...(session.title !== undefined ? { title: session.title } : {}),
          ...(err !== undefined ? { text: err } : {}),
        });
      }
    }
    if (r.type === 'approval.requested') {
      const a = (r.payload as { approval: Record<string, unknown> & { id: string } }).approval;
      const run = await sessionRun(ctx, session, runId);
      if (!run) return skip(ctx, raw, `approval.requested: run ${runId ?? '(none)'} is not in session ${session.id}`);
      const inserted = await ctx.t.insertApproval({
        id: a.id,
        sessionId: session.id,
        runId: run.id,
        machineId: ctx.machine.id,
        title: str(a.title) ?? 'Approval requested',
        ...(a.detail !== undefined ? { detail: a.detail } : {}),
        createdAt: ctx.now,
      });
      if (inserted === 'exists') return skip(ctx, raw, `approval ${a.id} already exists`);
      attend(ctx, session, { kind: 'approval', runId: run.id, approvalId: a.id }, {
        title: str(a.title) ?? 'Approval requested',
        ...(str(a.detail) !== undefined ? { text: str(a.detail)! } : {}),
      });
    }
  }
  await append(ctx, envelope);
}

async function applyCommandResult(ctx: Ctx, raw: unknown, r: Extract<Report, { kind: 'commandResult' }>): Promise<void> {
  const cmd = await ctx.t.getCommand(ctx.machine.id, r.commandId);
  if (!cmd) return skip(ctx, raw, `unknown command ${r.commandId}`);
  if (cmd.op === 'createSession') return settleSession(ctx, raw, r, cmd.id, cmd.args);
  if (cmd.op === 'startRun' && !r.ok) return failQueuedRun(ctx, raw, r, cmd.args);
  // other ops (and an ok startRun) report through events
}

async function settleSession(
  ctx: Ctx,
  raw: unknown,
  r: Extract<Report, { kind: 'commandResult' }>,
  commandId: string,
  args: unknown,
): Promise<void> {
  const sessionId = isRecord(args) ? str(args.sessionId) : undefined;
  const session = sessionId ? await ownSession(ctx, sessionId) : null;
  if (!session) return skip(ctx, raw, `createSession ${commandId} names no session of this machine`);
  if (session.status !== 'pending') return; // already settled
  const status = r.ok ? 'ready' : 'failed';
  await ctx.t.updateSession(session.id, { status });
  await append(ctx, {
    sessionId: session.id,
    type: 'session.updated',
    at: ctx.now,
    payload: {
      session: { id: session.id, ...(session.title !== undefined ? { title: session.title } : {}), status },
      ...(!r.ok && r.error ? { error: r.error } : {}),
    },
  });
}

/**
 * The agent could not start the run (`startRun` answered `ok: false`): a run still queued fails here,
 * with a hub-authored `run.failed`, so its session does not stay busy forever.
 */
async function failQueuedRun(ctx: Ctx, raw: unknown, r: Extract<Report, { kind: 'commandResult' }>, args: unknown): Promise<void> {
  const sessionId = isRecord(args) ? str(args.sessionId) : undefined;
  const session = sessionId ? await ownSession(ctx, sessionId) : null;
  const run = session ? await sessionRun(ctx, session, isRecord(args) ? str(args.runId) : undefined) : null;
  if (!session || !run) return skip(ctx, raw, `startRun ${r.commandId} names no run of this machine`);
  if (!(await ctx.t.transitionRun(run.id, ['queued'], 'failed', ctx.now))) return; // already moved on
  await append(ctx, {
    sessionId: session.id,
    runId: run.id,
    type: 'run.failed',
    at: ctx.now,
    payload: { runId: run.id, error: r.error ?? { code: 'internal', message: 'The agent could not start the run' } },
  });
  attend(ctx, session, { kind: 'run.failed', runId: run.id }, { text: r.error?.message ?? 'The agent could not start the run' });
}
