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
export type Command = { seq: number; id: string; op: string; args: unknown; at: string; stale?: true };

export const CommandArgsSchemas: Record<CommandOp, z.ZodType> = {
  createSession: z.looseObject({ sessionId: z.string(), runtime: z.string(), title: z.string().optional() }),
  startRun: z.looseObject({
    sessionId: z.string(),
    runId: z.string(),
    prompt: z.string(),
    permission: z.enum(RUN_PERMISSIONS),
    tools: z.array(ToolDescriptorSchema),
    /** The session's runtime and settings, so the agent needs no session lookup (the hub always sends both). */
    runtime: z.string().optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    /** The site's skills for this run. */
    skills: z.array(SkillSpecSchema).max(64).default([]),
  }),
  cancelRun: z.looseObject({ runId: z.string() }),
  decide: z.looseObject({ approvalId: z.string(), decision: z.enum(['allow', 'deny']) }),
  toolResult: z.looseObject({
    toolCallId: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: ErrorBodySchema.optional(),
  }),
  updateSettings: z.looseObject({ sessionId: z.string(), settings: z.record(z.string(), z.unknown()) }),
  // Placeholders until phase 4.
  grantUpdate: z.looseObject({}),
  revoke: z.looseObject({}),
};
