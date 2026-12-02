/**
 * Request and response bodies of the hub's HTTP API, shared by the hub (which parses requests with
 * these schemas) and its clients (agents, browsers). All object schemas are loose: unknown fields
 * are kept by the parser and ignored by readers (I5).
 */
import { z } from 'zod';
import type { Command } from './commands.js';
import type { HubEvent } from './events.js';
import { HubEventSchema } from './events.js';
import { RUN_PERMISSIONS, type RunPermission } from './permission.js';
import { RuntimeViewSchema, type RuntimeView } from './runtime.js';
import { MAX_RUN_ATTACHMENTS } from './files.js';
import { GrantStatusSchema, type GrantStatus } from './pairing.js';
import { ProtocolRangeSchema, VersionSchema, type ProtocolRange, type ProtocolVersion } from './version.js';

const Seq = z.number().int().nonnegative();

/** Most reports the hub accepts in one POST or frame. */
/** The hub writes an SSE comment at least this often on an open event stream. */
export const SSE_HEARTBEAT_MS = 15_000;
/**
 * A client drops an event stream that sent no byte for this long. At least twice the heartbeat, so one
 * late or lost heartbeat never drops a healthy stream.
 */
export const SSE_IDLE_TIMEOUT_MS = 45_000;

export const MAX_REPORTS = 1000;
/** Largest report body (bytes) the hub accepts. */
export const MAX_REPORTS_BODY_BYTES = 4 * 1024 * 1024;

/* ------------------------------------------------------------------ agent API (machine token) */

/** `POST /agent/hello` body. The hub keeps at most 256 characters of `agentVersion`, `name` and `os`. */
export const AgentHelloRequestSchema = z.looseObject({
  protocol: ProtocolRangeSchema,
  agentVersion: z.string(),
  name: z.string(),
  os: z.string(),
  runtimes: z.array(z.unknown()),
  /**
   * What the agent holds for this site; absent from agents that predate phase 4. One that cannot be
   * read is dropped (I5): the hub only displays it, and never rejects the hello for it.
   */
  grant: GrantStatusSchema.optional().catch(undefined),
});
export type AgentHelloRequest = {
  protocol: ProtocolRange;
  agentVersion: string;
  name: string;
  os: string;
  runtimes: unknown[];
  grant?: GrantStatus;
};

/** `POST /agent/hello` 200 body: the negotiated version and where the agent's two cursors stand. */
export const AgentHelloResponseSchema = z.looseObject({
  protocol: VersionSchema,
  reportCursor: Seq,
  commandCursorHint: Seq,
  /** The manifest the hub currently serves; absent from a hub that predates phase 4. */
  manifest: z.looseObject({ version: z.number().int(), hash: z.string() }).optional().catch(undefined),
});
export type AgentHelloResponse = {
  protocol: ProtocolVersion;
  reportCursor: number;
  commandCursorHint: number;
  manifest?: { version: number; hash: string };
};

/**
 * One entry of the machine command log. `op` is an open string: an agent ignores ops it does not know.
 * `stale: true` is set by the hub when it hands out a `startRun` whose run is no longer `queued`.
 */
export const CommandSchema = z.looseObject({
  seq: Seq,
  id: z.string(),
  op: z.string(),
  args: z.unknown(),
  at: z.string(),
  stale: z.boolean().optional(),
});

/** `GET /agent/commands?after=` 200 body: commands with `seq > after`, ascending (empty on long-poll timeout). */
export const AgentCommandsResponseSchema = z.looseObject({ commands: z.array(CommandSchema) });
export type AgentCommandsResponse = { commands: Command[] };

/**
 * `POST /agent/reports` body. `from` is the report cursor the agent last saw confirmed; `reports` are
 * validated one by one (see `parseReport`), so one the hub cannot apply is skipped, not fatal.
 *
 * Storage keeps only the fields the hub knows: for an event report the envelope
 * (`sessionId`, `runId`, `type`, `at`) and the whole `payload`; unknown top-level report fields are
 * dropped. Put new data in `payload`.
 */
export const AgentReportsRequestSchema = z.looseObject({
  from: Seq,
  reports: z.array(z.unknown()),
});
export type AgentReportsRequest = { from: number; reports: unknown[] };

/** `POST /agent/reports` 200 body: the hub's report cursor after this batch and how many reports it skipped. */
export const AgentReportsResponseSchema = z.looseObject({ cursor: Seq, skipped: Seq });
export type AgentReportsResponse = { cursor: number; skipped: number };

/* ------------------------------------------------------------------ browser API (site user) */

/** Known session statuses; an open string on the wire. */
export type SessionStatusValue = 'pending' | 'ready' | 'failed' | (string & {});
/** Known run states; an open string on the wire. */
export type RunStateValue = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'incomplete' | (string & {});

export const SessionViewSchema = z.looseObject({
  id: z.string(),
  userId: z.string(),
  machineId: z.string(),
  runtime: z.string(),
  title: z.string().optional(),
  status: z.string(),
  settings: z.record(z.string(), z.unknown()),
  lastSeq: Seq,
  createdAt: z.string(),
});
export type SessionView = {
  id: string;
  userId: string;
  machineId: string;
  runtime: string;
  title?: string;
  status: SessionStatusValue;
  settings: Record<string, unknown>;
  lastSeq: number;
  createdAt: string;
};

export const RunViewSchema = z.looseObject({
  id: z.string(),
  sessionId: z.string(),
  state: z.string(),
  createdAt: z.string(),
  endedAt: z.string().optional(),
});
export type RunView = { id: string; sessionId: string; state: RunStateValue; createdAt: string; endedAt?: string };

export const ApprovalViewSchema = z.looseObject({
  id: z.string(),
  sessionId: z.string(),
  runId: z.string(),
  machineId: z.string(),
  title: z.string(),
  detail: z.unknown().optional(),
  decision: z.string().optional(),
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
  createdAt: z.string(),
});
export type ApprovalView = {
  id: string;
  sessionId: string;
  runId: string;
  machineId: string;
  title: string;
  detail?: unknown;
  decision?: 'allow' | 'deny' | (string & {});
  decidedBy?: string;
  decidedAt?: string;
  createdAt: string;
};

export const MachineViewSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  os: z.string(),
  lastSeenAt: z.string(),
  online: z.boolean(),
  // Optional on the wire: a hub that predates phase 4 omits them.
  createdAt: z.string().optional(),
  ip: z.string().nullable().optional(),
  // I5: a value from a newer hub is kept (`connectedVia`) or dropped (a `grant` that cannot be read),
  // never a failed list.
  connectedVia: z.string().nullable().optional(),
  grant: GrantStatusSchema.optional().catch(undefined),
  /** What the agent reported at hello (phase 5); a list that cannot be read is dropped, the machine kept. */
  runtimes: z.array(RuntimeViewSchema).optional().catch(undefined),
  runtimesReportedAt: z.string().optional().catch(undefined),
  /**
   * `true` while the machine is paired but its agent has not called the hub yet (`online` is false and
   * `lastSeenAt` is the pairing time). Absent once the agent connected, and from older hubs.
   */
  awaitingAgent: z.boolean().optional().catch(undefined),
});
export type MachineView = {
  id: string;
  name: string;
  os: string;
  lastSeenAt: string;
  online: boolean;
  createdAt?: string;
  ip?: string | null;
  /** `loopback` or `ticket`; a newer hub may send another value. */
  connectedVia?: 'loopback' | 'ticket' | (string & {}) | null;
  grant?: GrantStatus;
  runtimes?: RuntimeView[];
  runtimesReportedAt?: string;
  /** `true` while paired but the agent has not called the hub yet. */
  awaitingAgent?: boolean;
};

/** `GET /api/machines` 200 body: the user's machines that are not revoked. */
export const MachinesListResponseSchema = z.looseObject({ machines: z.array(MachineViewSchema) });
export type MachinesListResponse = { machines: MachineView[] };

/** `POST /api/sessions` body. */
export const CreateSessionRequestSchema = z.looseObject({
  machineId: z.string().min(1),
  runtime: z.string().min(1),
  title: z.string().optional(),
});
export type CreateSessionRequest = { machineId: string; runtime: string; title?: string };
/** `POST /api/sessions` 201 body. */
export const CreateSessionResponseSchema = z.looseObject({ session: SessionViewSchema });
export type CreateSessionResponse = { session: SessionView };

/** `GET /api/sessions` 200 body: the user's sessions, oldest first. */
export const SessionsListResponseSchema = z.looseObject({ sessions: z.array(SessionViewSchema) });
export type SessionsListResponse = { sessions: SessionView[] };

export { RUN_PERMISSIONS, type RunPermission } from './permission.js';

/** `POST /api/sessions/:id/runs` body. Replaying the same `idempotencyKey` answers the run it started. */
export const StartRunRequestSchema = z.looseObject({
  prompt: z.string().min(1),
  permission: z.enum(RUN_PERMISSIONS).optional(),
  idempotencyKey: z.string().min(1).max(128),
  /** Ids of files uploaded to this session (`POST /api/sessions/:id/files`). */
  attachments: z.array(z.string().min(1)).max(MAX_RUN_ATTACHMENTS).optional(),
});
export type StartRunRequest = { prompt: string; permission?: RunPermission; idempotencyKey: string; attachments?: string[] };
/** `POST /api/sessions/:id/settings` body; `null` clears a setting. */
export const UpdateSettingsRequestSchema = z.looseObject({
  settings: z.looseObject({
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
  }),
});
export type UpdateSettingsRequest = { settings: { model?: string | null; effort?: string | null } & Record<string, unknown> };
export const UpdateSettingsResponseSchema = z.looseObject({ session: SessionViewSchema });
export type UpdateSettingsResponse = { session: SessionView };

/** `POST /api/sessions/:id/runs` 202 body. */
export const StartRunResponseSchema = z.looseObject({ run: RunViewSchema });
export type StartRunResponse = { run: RunView };

/** `POST /api/runs/:id/cancel` 202 body (the body of the request is ignored). */
export const CancelRunResponseSchema = z.looseObject({ run: RunViewSchema });
export type CancelRunResponse = { run: RunView };

/**
 * `POST /api/approvals/:id/decision` body. Approval ids are unique per machine; `machineId` is needed
 * only when two of the user's machines used the same approval id.
 */
export const DecisionRequestSchema = z.looseObject({
  decision: z.enum(['allow', 'deny']),
  machineId: z.string().min(1).optional(),
});
export type DecisionRequest = { decision: 'allow' | 'deny'; machineId?: string };
/** `POST /api/approvals/:id/decision` 200 body. */
export const DecisionResponseSchema = z.looseObject({ approval: ApprovalViewSchema });
export type DecisionResponse = { approval: ApprovalView };

/** `GET /api/sessions/:id/events` JSON (long-poll) 200 body; the SSE form sends one event per frame. */
export const EventsResponseSchema = z.looseObject({ events: z.array(HubEventSchema) });
export type EventsResponse = { events: HubEvent[] };
