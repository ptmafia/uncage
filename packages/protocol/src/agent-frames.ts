import { z } from 'zod';
import { AgentHelloRequestSchema, AgentHelloResponseSchema, AgentReportsRequestSchema, AgentReportsResponseSchema, CommandSchema, MAX_REPORTS_BODY_BYTES, type AgentHelloRequest, type AgentHelloResponse, type AgentReportsRequest, type AgentReportsResponse } from './api.js';
import type { Command } from './commands.js';
import { ErrorBodySchema, type ErrorBody } from './errors.js';
import { decodeTolerant, type Decoded } from './frame.js';
import { VersionSchema, type ProtocolVersion } from './version.js';

/** Largest agent WebSocket frame (bytes) the hub accepts: a full reports body plus envelope headroom. */
export const MAX_AGENT_FRAME_BYTES = MAX_REPORTS_BODY_BYTES + 64 * 1024;

/** WebSocket close codes of the agent channel. */
export const AGENT_WS_CLOSE = { normal: 1000, goingAway: 1001, policy: 1008, tooBig: 1009, revoked: 4401 } as const;

const Seq = z.number().int().nonnegative();
const envelope = { v: VersionSchema, id: z.string() };

/** Per-type agent -> hub schemas. Every request carries a required correlation `id`. */
export const AgentFrameSchemas = {
  hello: AgentHelloRequestSchema.extend({ ...envelope, t: z.literal('hello') }),
  pull: z.looseObject({ ...envelope, t: z.literal('pull'), after: Seq }),
  reports: AgentReportsRequestSchema.extend({ ...envelope, t: z.literal('reports') }),
};

/** Per-type hub -> agent schemas. Replies echo the request `id`; `error.id` is absent when unknown. */
export const HubFrameSchemas = {
  welcome: AgentHelloResponseSchema.extend({ ...envelope, t: z.literal('welcome') }),
  commands: z.looseObject({ ...envelope, t: z.literal('commands'), commands: z.array(CommandSchema) }),
  ack: AgentReportsResponseSchema.extend({ ...envelope, t: z.literal('ack') }),
  error: z.looseObject({
    v: VersionSchema,
    t: z.literal('error'),
    id: z.string().optional(),
    /** The HTTP status the same request would have got (400, 401, 409, 413, 500). */
    status: z.number().int(),
    error: ErrorBodySchema,
  }),
};

type Envelope<T extends string> = { v: ProtocolVersion; t: T; id: string };
export type HelloFrame = Envelope<'hello'> & AgentHelloRequest & { [field: string]: unknown };
export type PullFrame = Envelope<'pull'> & { after: number; [field: string]: unknown };
export type ReportsFrame = Envelope<'reports'> & AgentReportsRequest & { [field: string]: unknown };
export type WelcomeFrame = Envelope<'welcome'> & AgentHelloResponse & { [field: string]: unknown };
export type CommandsFrame = Envelope<'commands'> & { commands: Command[]; [field: string]: unknown };
export type AckFrame = Envelope<'ack'> & AgentReportsResponse & { [field: string]: unknown };
export type ErrorFrame = {
  v: ProtocolVersion;
  t: 'error';
  id?: string;
  status: number;
  error: ErrorBody;
  [field: string]: unknown;
};

export type AgentFrame = HelloFrame | PullFrame | ReportsFrame;
export type HubFrame = WelcomeFrame | CommandsFrame | AckFrame | ErrorFrame;

/** Decode an already-`JSON.parse`d agent -> hub frame. Unknown `t` is surfaced as `unknown`. */
export function parseAgentFrame(raw: unknown): Decoded<AgentFrame> {
  return decodeTolerant<AgentFrame>(raw, 't', AgentFrameSchemas as unknown as Record<string, z.ZodType<AgentFrame>>);
}

/** Decode an already-`JSON.parse`d hub -> agent frame. Unknown `t` is surfaced as `unknown`. */
export function parseHubFrame(raw: unknown): Decoded<HubFrame> {
  return decodeTolerant<HubFrame>(raw, 't', HubFrameSchemas as unknown as Record<string, z.ZodType<HubFrame>>);
}
