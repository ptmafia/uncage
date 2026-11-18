import {
  CreateSessionRequestSchema,
  DecisionRequestSchema,
  StartRunRequestSchema,
  permissionWithin,
  type CancelRunResponse,
  type CreateSessionResponse,
  type DecisionResponse,
  type EventsResponse,
  type HubEvent,
  type MachineView,
  type MachinesListResponse,
  type SessionsListResponse,
  type StartRunResponse,
  type RunView,
  type ToolDescriptor,
} from '@uncage/protocol';
import { z } from 'zod';
import type { ServedManifest } from './agent-core.js';
import { decide } from './approvals.js';
import { publishHints } from './hints.js';
import { waitForLog, type Bus } from './bus/index.js';
import { HubHttpError, errorResponse, jsonResponse as json, readJson } from './http/errors.js';
import type { Router } from './http/router.js';
import type { Hint } from './ingest.js';
import type { BrowserAuth } from './pairing.js';
import type { HubLogger } from './logger.js';
import { eventStream } from './sse.js';
import { isTerminalRunState, type HubStore, type HubTx, type MachineRecord, type RunRecord, type SessionRecord } from './store/types.js';
import type { SiteTool } from './tools.js';

export type BrowserApiDeps = {
  store: HubStore;
  /** Origin of the site's `publicUrl`; a browser POST with another `Origin` is refused (CSRF). */
  publicOrigin: string;
  bus: Bus;
  getUser: (req: Request) => Promise<{ id: string } | null>;
  tools: SiteTool[];
  /** The served manifest: its `maxPermission` caps run permissions (display/precheck; the agent enforces, I4). */
  served: () => Promise<ServedManifest>;
  longPollMs: number;
  streamMaxMs: number;
  pollIntervalMs: number;
  /** SSE comment heartbeat interval. */
  heartbeatMs: number;
  now: () => Date;
  logger: HubLogger;
  /** Aborted when the hub closes: open long-polls and SSE streams end at once. */
  closeSignal?: AbortSignal;
};

/** A machine counts as online when it was seen within this window. */
export const ONLINE_WINDOW_MS = 60_000;
/** Most events in one long-poll response or one SSE read. */
export const EVENT_BATCH = 500;
const SESSION_BODY_BYTES = 64 * 1024;
const RUN_BODY_BYTES = 1024 * 1024;
const DECISION_BODY_BYTES = 4 * 1024;


function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HubHttpError(400, { code: 'invalid_request', message: z.prettifyError(r.error) });
  return r.data;
}

const notFound = (what: string) => new HubHttpError(404, { code: 'not_found', message: `${what} not found` });

/** `run_` / `ses_` + 128 random bits as base62-ish alphanumerics (Web Crypto). */
function randomId(prefix: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(22));
  return prefix + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

/** A cursor is a non-negative safe integer in plain digits; `null` when absent or blank. */
function parseCursor(raw: string | null, name: string): number | null {
  if (raw === null || raw.trim() === '') return null;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n)) {
    throw new HubHttpError(400, { code: 'invalid_request', message: `\`${name}\` must be a non-negative integer` });
  }
  return n;
}

/** The descriptor an agent sees for a site tool; its JSON Schema describes the accepted input. */
export function toolDescriptor(t: SiteTool): ToolDescriptor {
  return {
    name: t.name,
    description: t.description,
    inputSchema: z.toJSONSchema(t.input, { io: 'input' }),
    ...(t.requiresConfirmation !== undefined ? { requiresConfirmation: t.requiresConfirmation } : {}),
  };
}

/** A run as the browser sees it: the offered tool names stay internal (the agent got the descriptors). */
function runView(run: RunRecord): RunView {
  const view: Partial<RunRecord> = { ...run };
  delete view.tools;
  return view as RunView;
}

/** The user's session, else 404 (another user's session is indistinguishable from a missing one). */
async function ownSession(t: HubTx, userId: string, sessionId: string): Promise<SessionRecord> {
  const s = await t.getSession(sessionId);
  if (!s || s.userId !== userId) throw notFound('Session');
  return s;
}

/**
 * Cross-site request forgery guard for browser POSTs (they act with the user's cookies):
 * the body must be declared `application/json`, which a cross-site form cannot send without a CORS
 * preflight, and an `Origin` header, when present, must be the site's own.
 */
export function csrfRefusal(req: Request, publicOrigin: string): Response | null {
  const mediaType = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return errorResponse(415, { code: 'invalid_request', message: 'Content-Type must be application/json' });
  }
  const origin = req.headers.get('origin');
  if (origin !== null && origin !== publicOrigin) {
    return errorResponse(403, { code: 'unauthorized', message: 'Cross-origin request refused' });
  }
  return null;
}

/** The browser route wrapper: POSTs pass `csrfRefusal`, every route needs `getUser`. */
export function browserAuth(publicOrigin: string, getUser: (req: Request) => Promise<{ id: string } | null>): BrowserAuth {
  return (fn) => async (ctx) => {
    if (ctx.req.method === 'POST') {
      const refused = csrfRefusal(ctx.req, publicOrigin);
      if (refused) return refused;
    }
    const user = await getUser(ctx.req);
    if (!user) return errorResponse(401, { code: 'unauthorized', message: 'Sign in required' });
    return fn(ctx, user.id);
  };
}

/** A machine as the browser sees it. */
function machineView(m: MachineRecord, nowMs: number): MachineView {
  return {
    id: m.id,
    name: m.name,
    os: m.os,
    lastSeenAt: m.lastSeenAt,
    online: nowMs - Date.parse(m.lastSeenAt) <= ONLINE_WINDOW_MS,
    createdAt: m.createdAt,
    ip: m.connectIp ?? null,
    connectedVia: m.connectedVia ?? null,
    ...(m.grantState ? { grant: { state: m.grantState, version: m.grantVersion ?? null, hash: m.grantHash ?? null } } : {}),
  };
}

/**
 * Registers the browser API (all routes need `getUser`):
 * `GET /api/machines`, `POST /api/machines/:id/revoke`, `POST|GET /api/sessions`, `POST /api/sessions/:id/runs`,
 * `POST /api/runs/:id/cancel`, `POST /api/approvals/:id/decision`, `GET /api/sessions/:id/events` (SSE or JSON long-poll).
 *
 * Lock order in every transaction: the machine row (taken by `appendCommand`) before any session
 * row (taken by `insertSession` / `appendEvent`), the same order agent report ingest uses, so the
 * two never deadlock. Bus hints are published only after commit.
 */
export function registerBrowserRoutes(router: Router, deps: BrowserApiDeps): void {
  const { store, bus, logger } = deps;
  // Converted once: a tool whose input cannot be expressed as JSON Schema fails at createHub.
  const tools = deps.tools.map(toolDescriptor);
  const nowIso = () => deps.now().toISOString();

  const authed = browserAuth(deps.publicOrigin, deps.getUser);

  router.add(
    'GET',
    '/api/machines',
    authed(async (_ctx, userId) => {
      const now = deps.now().getTime();
      const machines = await store.tx((t) => t.listMachines(userId));
      return json(200, {
        machines: machines.filter((m) => !m.revokedAt).map((m) => machineView(m, now)),
      } satisfies MachinesListResponse);
    }),
  );

  router.add(
    'POST',
    '/api/machines/:id/revoke',
    authed(async ({ params }, userId) => {
      const hints = await store.tx(async (t) => {
        // The machine row is locked first (lock order), so concurrent revokes see each other.
        const machine = await t.lockMachine(params.id!);
        if (!machine || machine.userId !== userId) throw notFound('Machine');
        if (machine.revokedAt) return [] as Hint[];
        // The revoke command reaches an agent waiting on its log at once; every later request with
        // the token is refused 401 machine_revoked.
        const cmd = await t.appendCommand(machine.id, { id: 'revoke', op: 'revoke', args: { reason: 'revoked from the site' }, at: nowIso() });
        await t.updateMachine(machine.id, { revokedAt: nowIso() });
        return [{ log: { kind: 'machine', id: machine.id }, seq: cmd.seq }] as Hint[];
      });
      await publishHints(bus, hints, logger);
      return new Response(null, { status: 204 });
    }),
  );

  router.add(
    'POST',
    '/api/sessions',
    authed(async ({ req }, userId) => {
      const body = parse(CreateSessionRequestSchema, await readJson(req, SESSION_BODY_BYTES));
      const at = nowIso();
      const sessionId = randomId('ses_');
      const { session, hints } = await store.tx(async (t) => {
        const machine = await t.getMachine(body.machineId);
        if (!machine || machine.userId !== userId || machine.revokedAt) throw notFound('Machine');
        // Lock order: machine row first (appendCommand), then the new session row and its event.
        const cmd = await t.appendCommand(machine.id, {
          id: `session:${sessionId}`,
          op: 'createSession',
          args: { sessionId, runtime: body.runtime, ...(body.title !== undefined ? { title: body.title } : {}) },
          at,
        });
        // Re-read under the lock: a revoke that committed after the first read refuses (and rolls back).
        if ((await t.getMachine(machine.id))?.revokedAt) throw notFound('Machine');
        const record: SessionRecord = {
          id: sessionId,
          userId,
          machineId: machine.id,
          runtime: body.runtime,
          ...(body.title !== undefined ? { title: body.title } : {}),
          status: 'pending',
          settings: {},
          lastSeq: 0,
          createdAt: at,
        };
        await t.insertSession(record);
        const ev = await t.appendEvent({
          sessionId,
          type: 'session.created',
          v: machine.protocol,
          at,
          payload: {
            session: {
              id: sessionId,
              ...(body.title !== undefined ? { title: body.title } : {}),
              machineId: machine.id,
              runtime: body.runtime,
              status: 'pending',
            },
          },
        });
        const hints: Hint[] = [
          { log: { kind: 'machine', id: machine.id }, seq: cmd.seq },
          { log: { kind: 'session', id: sessionId }, seq: ev.seq },
        ];
        return { session: { ...record, lastSeq: ev.seq }, hints };
      });
      await publishHints(bus, hints, logger);
      return json(201, { session } satisfies CreateSessionResponse);
    }),
  );

  router.add(
    'GET',
    '/api/sessions',
    authed(async (_ctx, userId) => json(200, { sessions: await store.tx((t) => t.listSessions(userId)) } satisfies SessionsListResponse)),
  );

  router.add(
    'POST',
    '/api/sessions/:id/runs',
    authed(async ({ req, params }, userId) => {
      const body = parse(StartRunRequestSchema, await readJson(req, RUN_BODY_BYTES));
      // Ledger X28: the default is the lower of `write` and the manifest's maximum; an explicit
      // permission above the maximum is refused here (a precheck; the agent's grant decides, I4).
      const { maxPermission } = (await deps.served()).manifest;
      if (body.permission !== undefined && !permissionWithin(body.permission, maxPermission)) {
        throw new HubHttpError(403, {
          code: 'grant_denied',
          message: `Permission ${body.permission} exceeds this site's maximum (${maxPermission})`,
        });
      }
      const permission = body.permission ?? (permissionWithin('write', maxPermission) ? 'write' : maxPermission);
      const at = nowIso();
      const runId = randomId('run_');
      const { run, hints } = await store.tx(async (t) => {
        const session = await ownSession(t, userId, params.id!);
        // Lock order: machine row first (appendCommand), then the run. The command id makes the
        // request idempotent: a replay gets the stored command back and answers the run it names.
        const cmd = await t.appendCommand(session.machineId, {
          id: `run:${session.id}:${body.idempotencyKey}`,
          op: 'startRun',
          args: { sessionId: session.id, runId, prompt: body.prompt, permission, tools, runtime: session.runtime, settings: session.settings },
          at,
        });
        const storedRunId = (cmd.args as { runId?: unknown } | null)?.runId;
        if (storedRunId !== runId) {
          if ((cmd.args as { prompt?: unknown } | null)?.prompt !== body.prompt) {
            throw new HubHttpError(409, { code: 'invalid_request', message: 'idempotencyKey was already used with a different prompt' });
          }
          const existing = typeof storedRunId === 'string' ? await t.getRun(storedRunId) : null;
          if (!existing) throw new Error(`startRun replay: command ${cmd.id} names no stored run`);
          return { run: existing, hints: [] as Hint[] };
        }
        // A new run (checked after the replay branch, so a retry of an active run still gets it).
        // Each refusal throws and rolls back the command appended above.
        // Session status and machine are re-read under the lock (ingest settles them while holding it).
        const machine = await t.getMachine(session.machineId);
        if (!machine || machine.revokedAt) throw notFound('Session');
        const status = (await t.getSession(session.id))!.status;
        if (status !== 'ready') {
          throw new HubHttpError(409, { code: 'invalid_request', message: `Session ${session.id} is ${status}, not ready` });
        }
        const active = await t.activeRun(session.id);
        if (active) {
          throw new HubHttpError(409, {
            code: 'session_busy',
            message: `Session ${session.id} already has an active run`,
            details: { runId: active.id },
          });
        }
        const record: RunRecord = { id: runId, sessionId: session.id, state: 'queued', createdAt: at, tools: tools.map((d) => d.name) };
        await t.insertRun(record);
        // Lock order: the session row (appendEvent) after the machine row (appendCommand above).
        const ev = await t.appendEvent({
          sessionId: session.id,
          runId,
          type: 'run.queued',
          v: machine.protocol,
          at,
          payload: { run: { id: runId, state: 'queued' }, prompt: body.prompt, permission },
        });
        const hints: Hint[] = [
          { log: { kind: 'machine', id: session.machineId }, seq: cmd.seq },
          { log: { kind: 'session', id: session.id }, seq: ev.seq },
        ];
        return { run: record, hints };
      });
      await publishHints(bus, hints, logger);
      return json(202, { run: runView(run) } satisfies StartRunResponse);
    }),
  );

  router.add(
    'POST',
    '/api/runs/:id/cancel',
    authed(async ({ params }, userId) => {
      const at = nowIso();
      const { run, hints } = await store.tx(async (t) => {
        const found = await t.getRun(params.id!);
        if (!found) throw notFound('Run');
        const session = await t.getSession(found.sessionId);
        if (!session || session.userId !== userId) throw notFound('Run');
        // Lock the machine row (appendCommand) before judging the run: report ingest moves runs
        // only while holding that lock, so the state read below is current. A refusal rolls the
        // command back with the transaction.
        const cmd = await t.appendCommand(session.machineId, {
          id: `cancel:${found.id}`,
          op: 'cancelRun',
          args: { runId: found.id },
          at,
        });
        const run = (await t.getRun(found.id))!;
        if (isTerminalRunState(run.state)) {
          throw new HubHttpError(409, { code: 'run_not_active', message: `Run ${run.id} is already ${run.state}` });
        }
        const hints: Hint[] = [{ log: { kind: 'machine', id: session.machineId }, seq: cmd.seq }];
        if (run.state !== 'queued') return { run, hints };
        // A queued run has not started: it ends here, so the session is free at once. The agent still
        // gets cancelRun; a run.started it reports later is refused (the run is terminal).
        await t.transitionRun(run.id, ['queued'], 'cancelled', at);
        const machine = (await t.getMachine(session.machineId))!;
        const ev = await t.appendEvent({
          sessionId: session.id,
          runId: run.id,
          type: 'run.cancelled',
          v: machine.protocol,
          at,
          payload: { runId: run.id },
        });
        hints.push({ log: { kind: 'session', id: session.id }, seq: ev.seq });
        return { run: (await t.getRun(run.id))!, hints };
      });
      await publishHints(bus, hints, logger);
      return json(202, { run: runView(run) } satisfies CancelRunResponse);
    }),
  );

  router.add(
    'POST',
    '/api/approvals/:id/decision',
    authed(async ({ req, params }, userId) => {
      const { decision, machineId } = parse(DecisionRequestSchema, await readJson(req, DECISION_BODY_BYTES));
      const r = await store.tx((t) => decide(t, params.id!, decision, userId, deps.now(), machineId));
      if (r.outcome === 'missing') throw notFound('Approval');
      if (r.outcome === 'ambiguous') {
        throw new HubHttpError(400, {
          code: 'invalid_request',
          message: `Several of your machines have an approval ${params.id}; pass machineId`,
        });
      }
      if (r.outcome === 'run_not_active') {
        throw new HubHttpError(409, {
          code: 'run_not_active',
          message: `Run ${r.approval.runId} of approval ${r.approval.id} is ${r.runState}`,
        });
      }
      if (r.outcome === 'lost') {
        throw new HubHttpError(409, {
          code: 'approval_already_decided',
          message: `Approval ${r.approval.id} was already decided`,
          details: { decision: r.approval.decision },
        });
      }
      await publishHints(bus, r.hints, logger);
      return json(200, { approval: r.approval } satisfies DecisionResponse);
    }),
  );

  router.add(
    'GET',
    '/api/sessions/:id/events',
    authed(async ({ req, url, params }, userId) => {
      const session = await store.tx((t) => ownSession(t, userId, params.id!));
      const after =
        parseCursor(req.headers.get('last-event-id'), 'Last-Event-ID') ?? parseCursor(url.searchParams.get('after'), 'after') ?? 0;
      const log = { kind: 'session', id: session.id } as const;
      const signal = deps.closeSignal ? AbortSignal.any([req.signal, deps.closeSignal]) : req.signal;
      const read = (a: number): Promise<HubEvent[]> => store.tx((t) => t.readEvents(session.id, a, EVENT_BATCH));

      if ((req.headers.get('accept') ?? '').includes('text/event-stream')) {
        const body = eventStream({
          bus,
          log,
          after,
          read,
          maxMs: deps.streamMaxMs,
          pollIntervalMs: deps.pollIntervalMs,
          heartbeatMs: deps.heartbeatMs,
          signal,
          logger,
        });
        return new Response(body, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
          },
        });
      }
      const events = await waitForLog({
        bus,
        log,
        after,
        read,
        timeoutMs: deps.longPollMs,
        pollIntervalMs: deps.pollIntervalMs,
        signal,
      });
      return json(200, { events } satisfies EventsResponse);
    }),
  );
}
