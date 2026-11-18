import { z } from 'zod';
import { RUN_PERMISSIONS } from './api.js';
import { ErrorBodySchema, ToolDescriptorSchema } from './errors.js';
import { SkillSpecSchema } from './runtime.js';

export type CommandOp =
  | 'createSession'
  | 'startRun'
  | 'cancelRun'
  | 'decide'
  | 'toolResult'
  | 'updateSettings'
  | 'grantUpdate'
  | 'revoke';

/**
 * One command of a machine's log. `stale: true` marks a `startRun` the hub hands out after its run left
 * `queued` (it ran already, or was cancelled or failed): the agent records it and never launches it.
 */
export type Command = { seq: number; id: string; op: string; args: unknown; at: string; stale?: boolean };

/**
 * An id the hub hands the agent (session, run, approval, tool call): letters, digits, `_` and `-`,
 * 1–128 characters. The agent may use ids in names and paths, so nothing else is accepted.
 */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const IdSchema = z.string().regex(ID_PATTERN);

export const CommandArgsSchemas: Record<CommandOp, z.ZodType> = {
  createSession: z.looseObject({ sessionId: IdSchema, runtime: z.string(), title: z.string().optional() }),
  startRun: z.looseObject({
    sessionId: IdSchema,
    runId: IdSchema,
    prompt: z.string(),
    permission: z.enum(RUN_PERMISSIONS),
    tools: z.array(ToolDescriptorSchema),
    /** The session's runtime and settings, so the agent needs no session lookup (the hub always sends both). */
    runtime: z.string().optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    /** The site's skills for this run. */
    skills: z.array(SkillSpecSchema).max(64).default([]),
  }),
  cancelRun: z.looseObject({ runId: IdSchema }),
  decide: z.looseObject({ approvalId: IdSchema, decision: z.enum(['allow', 'deny']) }),
  toolResult: z.looseObject({
    toolCallId: IdSchema,
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: ErrorBodySchema.optional(),
  }),
  updateSettings: z.looseObject({ sessionId: IdSchema, settings: z.record(z.string(), z.unknown()) }),
  /** The hub's current manifest differs from the agent's grant (ledger X8); the agent fetches `GET /agent/manifest`. */
  grantUpdate: z.looseObject({ version: z.number().int().optional(), hash: z.string().optional() }),
  revoke: z.looseObject({ reason: z.string().optional() }),
};
