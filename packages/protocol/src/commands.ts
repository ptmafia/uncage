import { z } from 'zod';
import { RUN_PERMISSIONS } from './api.js';
import { ErrorBodySchema, ToolDescriptorSchema } from './errors.js';
import { SkillSpecSchema } from './runtime.js';
import { AttachmentRefSchema } from './files.js';
import { MAX_RUN_ATTACHMENTS } from './files.js';
import { IdSchema } from './ids.js';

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

export { ID_PATTERN, IdSchema } from './ids.js';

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
    /** Files attached to this run (phase 5); absent from an older hub. One that cannot be read is dropped (I5). */
    attachments: z.array(AttachmentRefSchema).max(MAX_RUN_ATTACHMENTS).optional().catch(undefined),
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
