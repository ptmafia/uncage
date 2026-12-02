import { z } from 'zod';
import { ErrorBodySchema } from './errors.js';
import { AttachmentRefSchema } from './files.js';
import type { Decoded } from './frame.js';
import { VersionSchema, type ProtocolVersion } from './version.js';

export const EVENT_TYPES = [
  'session.created',
  'session.updated',
  'run.queued',
  'run.started',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'run.incomplete',
  'message.started',
  'message.delta',
  'message.completed',
  'tool.started',
  'tool.updated',
  'tool.completed',
  'tool.failed',
  'approval.requested',
  'approval.resolved',
  'system.warning',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/**
 * Event types only the hub authors (I1): the hub writes them itself while changing its own state.
 * An agent report carrying one of these types is skipped and counted, never stored.
 */
export const HUB_ONLY_EVENT_TYPES = ['session.created', 'session.updated', 'run.queued', 'approval.resolved'] as const;
export type HubOnlyEventType = (typeof HUB_ONLY_EVENT_TYPES)[number];

/**
 * Known `run.incomplete` reasons. The wire value is an open string (I5): a reader must accept a
 * reason it does not know.
 */
export type RunIncompleteReason = 'outbox_overflow' | 'machine_revoked' | (string & {});
/** Known `message.started` roles (`user` is the prompt echo, `assistant` the runtime's reply). Open string on the wire. */
export type MessageRole = 'assistant' | 'user' | (string & {});

/**
 * Every event type, known or future, must match this: ASCII letters, digits and `_ . : -`, 1-128
 * characters. It keeps a type safe to put on an SSE `event:` line (no CR/LF can start a new field).
 */
export const EVENT_TYPE_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export type HubEvent = {
  seq: number;
  sessionId: string;
  runId?: string;
  type: string;
  v: ProtocolVersion;
  at: string;
  payload: unknown;
};

const SessionRef = z.looseObject({ id: z.string(), title: z.string().optional() });
const RunRef = z.looseObject({ id: z.string(), sessionId: z.string(), prompt: z.string().optional() });
const ApprovalRef = z.looseObject({
  id: z.string(),
  runId: z.string().optional(),
  state: z.string().optional(),
  title: z.string().optional(),
  detail: z.unknown().optional(),
});

/*
 * Payload schemas validate shape only. Values that may grow within a major version (reasons, roles,
 * states, permissions, error codes) are plain strings, never `z.enum` / `z.literal` (I5).
 */

export const EventPayloadSchemas: Record<EventType, z.ZodType> = {
  'session.created': z.looseObject({ session: SessionRef }),
  'session.updated': z.looseObject({ session: SessionRef }),
  'run.queued': z.looseObject({
    run: z.looseObject({ id: z.string(), state: z.string() }),
    prompt: z.string(),
    permission: z.string(),
    attachments: z.array(AttachmentRefSchema).optional().catch(undefined),
  }),
  'run.started': z.looseObject({ run: RunRef }),
  'run.completed': z.looseObject({ runId: z.string(), durationMs: z.number() }),
  'run.failed': z.looseObject({ runId: z.string(), error: ErrorBodySchema }),
  'run.cancelled': z.looseObject({ runId: z.string() }),
  'run.incomplete': z.looseObject({
    reason: z.string(),
    droppedReports: z.number().int().nonnegative(),
  }),
  'message.started': z.looseObject({ messageId: z.string(), role: z.string() }),
  'message.delta': z.looseObject({ messageId: z.string(), chunkIndex: z.number().int(), text: z.string() }),
  'message.completed': z.looseObject({ messageId: z.string(), text: z.string() }),
  'tool.started': z.looseObject({
    toolId: z.string(),
    name: z.string(),
    title: z.string().optional(),
    input: z.unknown().optional(),
  }),
  // `output` is appended to the tool's output so far; `replace: true` makes it replace the whole output.
  'tool.updated': z.looseObject({ toolId: z.string(), output: z.string().optional(), replace: z.boolean().optional() }),
  'tool.completed': z.looseObject({
    toolId: z.string(),
    output: z.string().optional(),
    durationMs: z.number().optional(),
  }),
  'tool.failed': z.looseObject({
    toolId: z.string(),
    error: z.string(),
    declined: z.boolean().optional(),
  }),
  'approval.requested': z.looseObject({ approval: ApprovalRef }),
  'approval.resolved': z.looseObject({ approval: ApprovalRef }),
  'system.warning': z.looseObject({ code: z.string(), message: z.string() }),
};

/** The stored event envelope as readers receive it (payload validated separately by type). */
export const HubEventSchema = z.looseObject({
  seq: z.number().int().nonnegative(),
  sessionId: z.string(),
  runId: z.string().optional(),
  type: z.string(),
  v: VersionSchema,
  at: z.string(),
  payload: z.unknown(),
});

export function parseEvent(raw: unknown): Decoded<HubEvent> {
  const env = HubEventSchema.safeParse(raw);
  if (!env.success) return { kind: 'invalid', error: env.error.message };
  const event = env.data as HubEvent;
  if (!Object.hasOwn(EventPayloadSchemas, event.type)) {
    return { kind: 'unknown', type: event.type, raw };
  }
  const payload = EventPayloadSchemas[event.type as EventType].safeParse(event.payload);
  if (!payload.success) return { kind: 'invalid', error: payload.error.message };
  return { kind: 'known', value: { ...event, payload: payload.data } };
}
