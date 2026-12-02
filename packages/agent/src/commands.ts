import {
  CommandArgsSchemas,
  ID_PATTERN,
  type AttachmentRef,
  type Command,
  type CommandOp,
  type ErrorBody,
  type RunPermission,
  type SkillSpec,
  type ToolDescriptor,
} from '@uncage/protocol';
import { jsonBytes, type AuditLog } from './audit.js';
import type { GrantGuard } from './grants.js';
import type { AgentLogger } from './logger.js';
import type { AuditDetail, ReportSink, RuntimeHost } from './runtime/host.js';
import type { SiteState } from './state.js';

/** What `processCommand` works with (one site). */
export type CommandDeps = {
  host: RuntimeHost;
  state: SiteState;
  sink: ReportSink;
  guard: GrantGuard;
  /** Kept for callers; commands are audited only through `host.check` (one guard + audit path). */
  audit: AuditLog;
  logger: AgentLogger;
};

type Args = {
  createSession: { sessionId: string; runtime: string; title?: string };
  startRun: {
    sessionId: string;
    runId: string;
    prompt: string;
    permission: RunPermission;
    tools: ToolDescriptor[];
    runtime?: string;
    settings?: Record<string, unknown>;
    skills: SkillSpec[];
    attachments?: AttachmentRef[];
  };
  cancelRun: { runId: string };
  decide: { approvalId: string; decision: 'allow' | 'deny' };
  toolResult: { toolCallId: string; ok: boolean; result?: unknown; error?: ErrorBody };
  updateSettings: { sessionId: string; settings: Record<string, unknown> };
  grantUpdate: Record<string, unknown>;
  revoke: Record<string, unknown>;
};

const isOp = (op: string): op is CommandOp => Object.hasOwn(CommandArgsSchemas, op);

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * Whether a `startRun` names attachments the agent cannot use: present in the raw args but dropped
 * by the schema's `.catch` (malformed, too many), or with an id or SHA-256 the agent will not put in
 * a URL or trust. Such a run fails; it never runs without its attachments.
 */
function attachmentsInvalid(raw: unknown, parsed: AttachmentRef[] | undefined): boolean {
  const named = typeof raw === 'object' && raw !== null && (raw as Record<string, unknown>).attachments !== undefined;
  if (!named) return false;
  if (parsed === undefined) return true;
  return parsed.some((r) => !ID_PATTERN.test(r.fileId) || !SHA256.test(r.sha256));
}

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Applies one hub command for a site. Commands must be processed one at a time, in `seq` order.
 *
 * - A command id already seen only advances the cursor.
 * - Unknown ops are logged and skipped (I5); every other op is audited through `host.check`.
 *   `cancelRun` is applied before its audit and never blocked (fail-safe); a denied `updateSettings` is answered
 *   `commandResult { ok: false }` with the guard's error.
 * - A `startRun` the hub marks `stale` (its run already left `queued`) is audited as `info` and
 *   committed, never launched and never answered.
 * - A `startRun` at or below the state's replay floor (commands redelivered after the agent lost its
 *   state) never launches: it is audited as a deny and answered `ok: false` (`invalid_request`).
 * - Args that fail their schema answer `commandResult { ok: false, error: { code: 'invalid_request' } }`.
 * - Immediate reports are enqueued first, then the cursor is committed; side effects that must not
 *   repeat (launching a run) start only after the commit.
 * - `revoke` is only audited and committed here; the site link stops itself afterwards.
 *
 * Rejects only when the state cannot be written (the command is then processed again later).
 */
export async function processCommand(cmd: Command, deps: CommandDeps): Promise<void> {
  const { host, state, sink, logger } = deps;
  const commit = (addRun?: { runId: string; sessionId: string }) =>
    state.commit({ seq: cmd.seq, id: cmd.id, ...(addRun && { addRun }) });
  const answer = (ok: boolean, error?: ErrorBody) =>
    sink.enqueue({
      kind: 'commandResult',
      commandId: cmd.id,
      ok,
      ...(error && { error }),
      at: new Date().toISOString(),
    });

  if (state.seen(cmd.id)) {
    logger.debug('command already processed', { seq: cmd.seq, id: cmd.id });
    return commit();
  }
  if (!isOp(cmd.op)) {
    logger.warn('unknown command op; ignored', { seq: cmd.seq, op: cmd.op.slice(0, 64) });
    return commit();
  }
  const parsed = CommandArgsSchemas[cmd.op].safeParse(cmd.args);
  if (!parsed.success) {
    logger.warn('command args are malformed', { seq: cmd.seq, op: cmd.op });
    await host.check({ kind: 'command', op: cmd.op }, { detail: { invalidArgs: true } });
    await answer(false, { code: 'invalid_request', message: `malformed ${cmd.op} args` });
    return commit();
  }

  const check = (
    extra: { sessionId?: string; runId?: string; runtime?: string; permission?: RunPermission; skills?: string[] },
    detail?: AuditDetail,
  ) =>
    host.check(
      {
        kind: 'command',
        op: cmd.op,
        ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined)),
      },
      detail ? { detail } : {},
    );
  const deny = (d: { code: string; message: string }) => ({ code: d.code, message: d.message });

  switch (cmd.op) {
    case 'createSession': {
      const a = parsed.data as Args['createSession'];
      const d = await check({ sessionId: a.sessionId, runtime: a.runtime });
      if (!d.allow) {
        await answer(false, deny(d));
        return commit();
      }
      const unavailable = host.runtimeError(a.runtime);
      if (unavailable) {
        await answer(false, unavailable);
        return commit();
      }
      await state.setSession(a.sessionId, { runtime: a.runtime });
      await answer(true);
      return commit();
    }

    case 'startRun': {
      const a = parsed.data as Args['startRun'];
      if (cmd.stale) {
        // The hub says the run already left `queued` (it ran, or was cancelled or failed): this is a
        // redelivery. Record it and never launch; the run's outcome is already known to the hub.
        logger.info('stale startRun recorded, not executed', { seq: cmd.seq, runId: a.runId });
        await host.note({ kind: 'command', op: cmd.op, sessionId: a.sessionId, runId: a.runId }, { detail: { stale: true } });
        return commit();
      }
      if (cmd.seq <= state.replayFloor) {
        // Redelivered from a log this agent lost track of (state lost or hub log reset): the run may
        // have run already. Refuse it; the hub fails the run if it is still queued.
        logger.warn('stale startRun not executed after agent state loss', { seq: cmd.seq, runId: a.runId });
        await host.refuse({ kind: 'command', op: cmd.op, sessionId: a.sessionId, runId: a.runId }, 'invalid_request', {
          detail: { stale: true },
        });
        await answer(false, { code: 'invalid_request', message: 'stale startRun not executed after agent state loss' });
        return commit();
      }
      const ref = state.session(a.sessionId);
      const runtime = a.runtime ?? ref?.runtime;
      const d = await check(
        { sessionId: a.sessionId, runId: a.runId, runtime, permission: a.permission, skills: a.skills.map((s) => s.name) },
        { promptBytes: Buffer.byteLength(a.prompt), tools: a.tools.length },
      );
      if (!d.allow) {
        await answer(false, deny(d));
        return commit();
      }
      if (runtime === undefined) {
        await answer(false, { code: 'runtime_unavailable', message: `session ${a.sessionId} names no runtime` });
        return commit();
      }
      const started = host.startRun({
        commandId: cmd.id,
        sessionId: a.sessionId,
        runId: a.runId,
        prompt: a.prompt,
        permission: a.permission,
        tools: a.tools,
        runtime,
        settings: a.settings ?? ref?.settings ?? {},
        skills: a.skills,
        ...(a.attachments !== undefined && a.attachments.length > 0 && { attachments: a.attachments }),
        ...(attachmentsInvalid(cmd.args, a.attachments) && { attachmentsInvalid: true }),
      });
      if (!started.ok) {
        await answer(false, started.error);
        return commit();
      }
      // The run is durable before it starts: a crash after this reports it as run.incomplete.
      await commit({ runId: a.runId, sessionId: a.sessionId });
      started.launch();
      return;
    }

    case 'cancelRun': {
      // Audited, but never blocked: stopping work is the fail-safe direction. The cancel is applied
      // first, so a guard that is slow (or hangs) never delays it.
      const a = parsed.data as Args['cancelRun'];
      host.cancelRun(a.runId);
      await check({ runId: a.runId });
      return commit();
    }

    case 'decide': {
      // host.decide passes the decision through the guard and audits it (`approval.decide`).
      await host.decide(parsed.data as Args['decide']);
      return commit();
    }

    case 'toolResult': {
      const a = parsed.data as Args['toolResult'];
      const d = await check({ ...host.toolCallRun(a.toolCallId) }, { ok: a.ok, resultBytes: jsonBytes(a.result) });
      if (d.allow) {
        host.toolResult(a);
      } else {
        host.toolResult({ toolCallId: a.toolCallId, ok: false, error: deny(d) });
      }
      return commit();
    }

    case 'updateSettings': {
      const a = parsed.data as Args['updateSettings'];
      const d = await check({ sessionId: a.sessionId });
      if (d.allow) await state.setSession(a.sessionId, { settings: a.settings });
      else await answer(false, deny(d));
      return commit();
    }

    case 'grantUpdate': {
      // The new manifest itself is fetched and stored as pending by the site link (ledger X8); here
      // the guard re-reads what is stored.
      const d = await check({});
      if (d.allow && deps.guard.refresh) {
        try {
          await deps.guard.refresh(host.site);
        } catch (e) {
          logger.error('grant refresh failed', { seq: cmd.seq, error: errMessage(e) });
        }
      }
      return commit();
    }

    case 'revoke': {
      await check({});
      return commit();
    }
  }
}
