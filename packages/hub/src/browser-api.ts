import {
  CreateSessionRequestSchema,
  DecisionRequestSchema,
  ID_PATTERN,
  MAX_RUN_ATTACHMENTS,
  StartRunRequestSchema,
  UpdateSettingsRequestSchema,
  permissionWithin,
  type AttachmentRef,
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
  type SiteInfoResponse,
  type ToolDescriptor,
  type UpdateSettingsResponse,
} from '@uncage/protocol';
import { z } from 'zod';
import type { ServedManifest } from './agent-core.js';
import { decide } from './approvals.js';
import { publishHints } from './hints.js';
import { waitForLog, type Bus } from './bus/index.js';
import { HubHttpError, errorResponse, jsonResponse as json, readJson } from './http/errors.js';
import type { Router } from './http/router.js';
import type { Hint } from './ingest.js';
import type { BrowserAuth, HubUser } from './pairing.js';
import type { HubLogger } from './logger.js';
import { eventStream } from './sse.js';
import { isTerminalRunState, type HubStore, type HubTx, type MachineRecord, type RunRecord, type SessionRecord } from './store/types.js';
import { releaseBlobs } from './sweep.js';
import type { SiteTool } from './tools.js';

export type BrowserApiDeps = {
  store: HubStore;
  externalBlobs?: boolean;
  /** Origin of the site's `publicUrl`; a browser POST with another `Origin` is refused (CSRF). */
  publicOrigin: string;
  /** Extra exact origins allowed past the CSRF guard (`createHub({ trustedOrigins })`). */
  trustedOrigins?: ReadonlySet<string>;
  bus: Bus;
  getUser: (req: Request) => Promise<HubUser | null>;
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
const SETTINGS_BODY_BYTES = 16 * 1024;
/** Largest `wait=` (seconds) a JSON long-poll may ask for. */
export const MAX_WAIT_SECONDS = 25;


function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HubHttpError(400, { code: 'invalid_request', message: z.prettifyError(r.error) });
  return r.data;
}

const notFound = (what: string) => new HubHttpError(404, { code: 'not_found', message: `${what} not found` });

/** `run_` / `ses_` / `file_` + 22 random base62-ish alphanumerics (Web Crypto). */
export function randomId(prefix: string): string {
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

/** `wait=` seconds of a JSON long-poll: 0-25 in plain digits, null when absent. */
function parseWait(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(n <= MAX_WAIT_SECONDS)) {
    throw new HubHttpError(400, { code: 'invalid_request', message: `\`wait\` must be an integer from 0 to ${MAX_WAIT_SECONDS}` });
  }
  return n;
}

/** The session settings a runtime reads (`updateSettings` keeps only these). */
const SETTINGS_KEYS = ['model', 'effort'] as const;

/** The parts of a runtime's capabilities the settings route checks; anything unreadable is ignored (I5). */
const SettingsCapsSchema = z.looseObject({
  models: z.array(z.looseObject({ id: z.string() })).optional().catch(undefined),
  modelsAuthoritative: z.boolean().optional().catch(undefined),
  efforts: z.array(z.string()).optional().catch(undefined),
});

/**
 * Refuses a `model` / `effort` the session's runtime does not offer, judged by the capabilities its
 * machine last reported: models only when the list is authoritative, efforts when the list is not
 * empty. Without a report (an older agent) everything is accepted; the agent decides.
 */
function checkSettings(machine: MachineRecord, runtime: string, settings: Record<string, unknown>): void {
  const reported = machine.runtimes?.find((r) => r.id === runtime)?.capabilities;
  const caps = reported ? SettingsCapsSchema.safeParse(reported) : null;
  if (!caps?.success) return;
  const { models, modelsAuthoritative, efforts } = caps.data;
  const model = settings.model;
  if (typeof model === 'string' && modelsAuthoritative === true && models && !models.some((m) => m.id === model)) {
    throw new HubHttpError(400, { code: 'invalid_request', message: `Model ${model} is not offered by runtime ${runtime}`, details: { models: models.map((m) => m.id) } });
  }
  const effort = settings.effort;
  if (typeof effort === 'string' && efforts && efforts.length > 0 && !efforts.includes(effort)) {
    throw new HubHttpError(400, { code: 'invalid_request', message: `Effort ${effort} is not offered by runtime ${runtime}`, details: { efforts } });
  }
}

/** Run attachment ids: well-formed, distinct, at most `MAX_RUN_ATTACHMENTS` (400 otherwise). */
function checkAttachmentIds(ids: string[]): void {
  const bad = (message: string) => new HubHttpError(400, { code: 'invalid_request', message });
  if (ids.length > MAX_RUN_ATTACHMENTS) throw bad(`At most ${MAX_RUN_ATTACHMENTS} attachments per run`);
  if (!ids.every((id) => ID_PATTERN.test(id))) throw bad('An attachment id is malformed');
  if (new Set(ids).size !== ids.length) throw bad('An attachment is listed twice');
}

/** The ready files of this session the ids name, as `AttachmentRef`s (400 for any other id). */
async function attachmentRefs(t: HubTx, sessionId: string, ids: string[]): Promise<AttachmentRef[]> {
  const refs: AttachmentRef[] = [];
  for (const id of ids) {
    const f = await t.getFile(id);
    if (!f || f.sessionId !== sessionId || f.state !== 'ready') {
      throw new HubHttpError(400, { code: 'invalid_request', message: `Attachment ${id} is not a ready file of this session` });
    }
    refs.push({ fileId: f.id, name: f.name, mediaType: f.mediaType, bytes: f.bytes, sha256: f.sha256 });
  }
  return refs;
}

/** The user's session, else 404 (another user's session is indistinguishable from a missing one). */
export async function ownSession(t: HubTx, userId: string, sessionId: string, options?: { forUpdate?: boolean }): Promise<SessionRecord> {
  const s = await t.getSession(sessionId, options);
  if (!s || s.userId !== userId) throw notFound('Session');
  return s;
}

/** No extra origins: only the site's own passes the CSRF guard. */
const NO_ORIGINS: ReadonlySet<string> = new Set();

const EXTENSION_ORIGIN = /^(chrome-extension|moz-extension|safari-web-extension):\/\/[A-Za-z0-9-]+$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Validates `createHub({ trustedOrigins })`: exact origins only, as a browser sends them in `Origin`
 * (`chrome-extension://<id>`, `moz-extension://<uuid>`, `safari-web-extension://<uuid>`, `https://host[:port]`,
 * or `http://` on localhost). No wildcards, paths or trailing slashes: a typo throws at startup
 * instead of silently trusting more (or nothing).
 */
export function trustedOriginSet(list: readonly string[] | undefined): ReadonlySet<string> {
  if (!list || list.length === 0) return NO_ORIGINS;
  const out = new Set<string>();
  for (const raw of list) {
    const bad = (why: string) => new Error(`createHub: trustedOrigins entry ${JSON.stringify(raw)} ${why}`);
    if (typeof raw !== 'string' || raw.includes('*')) throw bad('must be an exact origin (no wildcards)');
    if (EXTENSION_ORIGIN.test(raw)) {
      out.add(raw);
      continue;
    }
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw bad('is not an origin such as chrome-extension://<id> or https://app.example.com');
    }
    const https = url.protocol === 'https:';
    const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
    if (!https && !loopback) throw bad('must be https://, a browser extension origin, or http:// on localhost');
    if (url.origin !== raw) throw bad(`must be exactly ${url.origin} (no path, query or trailing slash)`);
    out.add(raw);
  }
  return out;
}

/** An `Origin` header that may act: absent (not a browser, or same-origin GET-like), the site's own, or a trusted one. */
const originAllowed = (origin: string | null, publicOrigin: string, trusted: ReadonlySet<string>): boolean =>
  origin === null || origin === publicOrigin || trusted.has(origin);

/**
 * Cross-site request forgery guard for browser POSTs (they act with the user's cookies):
 * the body must be declared `application/json`, which a cross-site form cannot send without a CORS
 * preflight, and an `Origin` header, when present, must be the site's own or one of `trustedOrigins`.
 */
export function csrfRefusal(req: Request, publicOrigin: string, trusted: ReadonlySet<string> = NO_ORIGINS): Response | null {
  const mediaType = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return errorResponse(415, { code: 'invalid_request', message: 'Content-Type must be application/json' });
  }
  if (!originAllowed(req.headers.get('origin'), publicOrigin, trusted)) {
    return errorResponse(403, { code: 'unauthorized', message: 'Cross-origin request refused' });
  }
  return null;
}

/**
 * CSRF guard for raw-body uploads (`POST /api/sessions/:id/files`): the body is the file, so instead of
 * a JSON content type the request must carry `x-uncage-upload: 1` (a custom header a cross-site form
 * cannot send without a CORS preflight); an `Origin`, when present, must be the site's own or trusted.
 */
export function uploadCsrfRefusal(req: Request, publicOrigin: string, trusted: ReadonlySet<string> = NO_ORIGINS): Response | null {
  if (req.headers.get('x-uncage-upload') !== '1') {
    return errorResponse(415, { code: 'invalid_request', message: 'Uploads must send the header x-uncage-upload: 1' });
  }
  if (!originAllowed(req.headers.get('origin'), publicOrigin, trusted)) {
    return errorResponse(403, { code: 'unauthorized', message: 'Cross-origin request refused' });
  }
  return null;
}

/**
 * The browser route wrapper: POSTs pass `refusal` (default `csrfRefusal`) with the trusted origins,
 * every route needs `getUser`. The handler gets the user's id and the user (with `label` when the
 * site gave one).
 */
export function browserAuth(
  publicOrigin: string,
  getUser: (req: Request) => Promise<HubUser | null>,
  refusal: (req: Request, publicOrigin: string, trusted: ReadonlySet<string>) => Response | null = csrfRefusal,
  trusted: ReadonlySet<string> = NO_ORIGINS,
): BrowserAuth {
  return (fn) => async (ctx) => {
    if (ctx.req.method === 'POST') {
      const refused = refusal(ctx.req, publicOrigin, trusted);
      if (refused) return refused;
    } else if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD' &&
        !originAllowed(ctx.req.headers.get('origin'), publicOrigin, trusted)) {
      return errorResponse(403, { code: 'unauthorized', message: 'Cross-origin request refused' });
    }
    const user = await getUser(ctx.req);
    if (!user) return errorResponse(401, { code: 'unauthorized', message: 'Sign in required' });
    return fn(ctx, user.id, user);
  };
}

/** A machine as the browser sees it. */
function machineView(m: MachineRecord, nowMs: number): MachineView {
  return {
    id: m.id,
    name: m.name,
    os: m.os,
    // Always a string on the wire (older clients require it): the pairing time until the agent's first call.
    lastSeenAt: m.lastSeenAt ?? m.createdAt,
    online: m.lastSeenAt !== null && nowMs - Date.parse(m.lastSeenAt) <= ONLINE_WINDOW_MS,
    ...(m.lastSeenAt === null ? { awaitingAgent: true } : {}),
    createdAt: m.createdAt,
    ip: m.connectIp ?? null,
    connectedVia: m.connectedVia ?? null,
    ...(m.grantState ? { grant: { state: m.grantState, version: m.grantVersion ?? null, hash: m.grantHash ?? null } } : {}),
    ...(m.runtimes ? { runtimes: m.runtimes } : {}),
    ...(m.runtimesReportedAt ? { runtimesReportedAt: m.runtimesReportedAt } : {}),
  };
}

/**
 * Registers the browser API (all routes need `getUser`):
 * `GET /api/machines`, `POST /api/machines/:id/revoke`, `POST|GET /api/sessions`, `POST /api/sessions/:id/runs`,
 * `DELETE /api/sessions/:id`, `POST /api/sessions/:id/settings`, `POST /api/runs/:id/cancel`, `POST /api/approvals/:id/decision`,
 * `GET /api/sessions/:id/events` (SSE or JSON long-poll, `wait=` seconds), `GET /api/site`.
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

  const authed = browserAuth(deps.publicOrigin, deps.getUser, csrfRefusal, deps.trustedOrigins);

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
    'DELETE',
    '/api/sessions/:id',
    authed(async ({ params }, userId) => {
      const deleted = await store.tx(async (t) => {
        const found = await ownSession(t, userId, params.id!);
        await t.lockMachine(found.machineId);
        const session = await ownSession(t, userId, found.id, { forUpdate: true });
        const active = await t.activeRun(session.id);
        if (active) {
          throw new HubHttpError(409, {
            code: 'session_busy',
            message: `Session ${session.id} has an active run. Cancel it and wait for it to end before deleting the session.`,
            details: { runId: active.id },
          });
        }
        const hashes = await t.deleteSession(session);
        await releaseBlobs(t, hashes, deps.externalBlobs ?? false, nowIso());
        return session;
      });
      await publishHints(bus, [{ log: { kind: 'session', id: deleted.id }, seq: deleted.lastSeq }], logger);
      return new Response(null, { status: 204 });
    }),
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
          code: 'policy_denied',
          message: `Permission ${body.permission} exceeds this site's maximum (${maxPermission})`,
        });
      }
      const permission = body.permission ?? (permissionWithin('write', maxPermission) ? 'write' : maxPermission);
      const attachmentIds = body.attachments ?? [];
      checkAttachmentIds(attachmentIds);
      const at = nowIso();
      const runId = randomId('run_');
      const { run, hints } = await store.tx(async (t) => {
        const found = await ownSession(t, userId, params.id!);
        const machine = await t.lockMachine(found.machineId);
        if (!machine) throw notFound('Session');
        const session = await ownSession(t, userId, found.id);
        // Plain reads (no locks): only ready files of this session may be attached.
        const attachments = await attachmentRefs(t, session.id, attachmentIds);
        // Lock order: machine row first (appendCommand), then the run. The command id makes the
        // request idempotent: a replay gets the stored command back and answers the run it names.
        const cmd = await t.appendCommand(session.machineId, {
          id: `run:${session.id}:${body.idempotencyKey}`,
          op: 'startRun',
          args: {
            sessionId: session.id,
            runId,
            prompt: body.prompt,
            permission,
            tools,
            runtime: session.runtime,
            settings: session.settings,
            ...(attachments.length > 0 ? { attachments } : {}),
          },
          at,
        });
        const stored = cmd.args as { runId?: unknown; prompt?: unknown; attachments?: Array<{ fileId?: unknown }> } | null;
        const storedRunId = stored?.runId;
        if (storedRunId !== runId) {
          const storedIds = (stored?.attachments ?? []).map((a) => a.fileId);
          if (stored?.prompt !== body.prompt || JSON.stringify(storedIds) !== JSON.stringify(attachmentIds)) {
            throw new HubHttpError(409, { code: 'invalid_request', message: 'idempotencyKey was already used with a different prompt or attachments' });
          }
          const existing = typeof storedRunId === 'string' ? await t.getRun(storedRunId) : null;
          if (!existing) throw new Error(`startRun replay: command ${cmd.id} names no stored run`);
          return { run: existing, hints: [] as Hint[] };
        }
        // A new run (checked after the replay branch, so a retry of an active run still gets it).
        // Each refusal throws and rolls back the command appended above.
        if (machine.revokedAt) throw notFound('Session');
        const status = session.status;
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
        // The agent may download exactly these files (GET /agent/files/:id).
        await t.attachRunFiles(runId, attachmentIds);
        // Lock order: the session row (appendEvent) after the machine row (appendCommand above).
        const ev = await t.appendEvent({
          sessionId: session.id,
          runId,
          type: 'run.queued',
          v: machine.protocol,
          at,
          payload: { run: { id: runId, state: 'queued' }, prompt: body.prompt, permission, ...(attachments.length > 0 ? { attachments } : {}) },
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
    '/api/sessions/:id/settings',
    authed(async ({ req, params }, userId) => {
      const body = parse(UpdateSettingsRequestSchema, await readJson(req, SETTINGS_BODY_BYTES));
      const at = nowIso();
      const { session, hints } = await store.tx(async (t) => {
        const found = await ownSession(t, userId, params.id!);
        // Lock order: the machine row first, then the session row (updateSession / appendEvent).
        const machine = await t.lockMachine(found.machineId);
        if (!machine || machine.revokedAt) throw notFound('Session');
        const current = await ownSession(t, userId, found.id);
        checkSettings(machine, current.runtime, body.settings);
        // Only the keys runtimes read are kept: anything else (from a newer client, or a hand-made
        // request) is dropped, never stored or replayed to the agent (I5: tolerated, not an error).
        const settings: Record<string, unknown> = {};
        for (const k of SETTINGS_KEYS) if (current.settings[k] !== undefined) settings[k] = current.settings[k];
        for (const k of SETTINGS_KEYS) {
          const v = body.settings[k];
          if (v === null) delete settings[k];
          else if (v !== undefined) settings[k] = v;
        }
        // The cap is per request on the body and on the merged result, so keys added one request at a
        // time cannot grow every later updateSettings / startRun command without bound.
        const merged = new TextEncoder().encode(JSON.stringify(settings)).byteLength;
        if (merged > SETTINGS_BODY_BYTES) {
          throw new HubHttpError(413, {
            code: 'invalid_request',
            message: `A session's settings are at most ${SETTINGS_BODY_BYTES} bytes of JSON (these would be ${merged}); clear some with null`,
          });
        }
        const cmd = await t.appendCommand(machine.id, {
          id: randomId('settings_'),
          op: 'updateSettings',
          args: { sessionId: current.id, settings },
          at,
        });
        await t.updateSession(current.id, { settings });
        const ev = await t.appendEvent({
          sessionId: current.id,
          type: 'session.updated',
          v: machine.protocol,
          at,
          payload: { session: { id: current.id, ...(current.title !== undefined ? { title: current.title } : {}), settings } },
        });
        const hints: Hint[] = [
          { log: { kind: 'machine', id: machine.id }, seq: cmd.seq },
          { log: { kind: 'session', id: current.id }, seq: ev.seq },
        ];
        return { session: { ...current, settings, lastSeq: ev.seq }, hints };
      });
      await publishHints(bus, hints, logger);
      return json(200, { session } satisfies UpdateSettingsResponse);
    }),
  );

  router.add(
    'GET',
    '/api/site',
    authed(async () => {
      const served = await deps.served();
      return json(200, { origin: deps.publicOrigin, manifest: served.manifest, manifestHash: served.hash } satisfies SiteInfoResponse);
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
        // Ingest and session deletion take this lock before modifying runs.
        const machine = await t.lockMachine(session.machineId);
        const run = await t.getRun(found.id);
        if (!machine || !run) throw notFound('Run');
        const cmd = await t.appendCommand(session.machineId, {
          id: `cancel:${found.id}`,
          op: 'cancelRun',
          args: { runId: found.id },
          at,
        });
        if (isTerminalRunState(run.state)) {
          throw new HubHttpError(409, { code: 'run_not_active', message: `Run ${run.id} is already ${run.state}` });
        }
        const hints: Hint[] = [{ log: { kind: 'machine', id: session.machineId }, seq: cmd.seq }];
        if (run.state !== 'queued') return { run, hints };
        // A queued run has not started: it ends here, so the session is free at once. The agent still
        // gets cancelRun; a run.started it reports later is refused (the run is terminal).
        await t.transitionRun(run.id, ['queued'], 'cancelled', at);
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
      const wait = parseWait(url.searchParams.get('wait'));
      const log = { kind: 'session', id: session.id } as const;
      const signal = deps.closeSignal ? AbortSignal.any([req.signal, deps.closeSignal]) : req.signal;
      const read = (a: number): Promise<HubEvent[]> => store.tx(async (t) => {
        await ownSession(t, userId, session.id);
        return t.readEvents(session.id, a, EVENT_BATCH);
      });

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
        // `wait` (seconds) caps this request's wait; the hub's longPollMs stays the upper bound.
        timeoutMs: wait === null ? deps.longPollMs : Math.min(wait * 1000, deps.longPollMs),
        pollIntervalMs: deps.pollIntervalMs,
        signal,
      });
      return json(200, { events } satisfies EventsResponse);
    }),
  );
}
