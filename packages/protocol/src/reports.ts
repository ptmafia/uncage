import { z } from 'zod';
import { ErrorBodySchema } from './errors.js';
import { decodeTolerant, type Decoded } from './frame.js';
import type { ErrorBody } from './errors.js';

export type Report = { seq: number; at: string } & (
  | { kind: 'event'; sessionId: string; runId?: string; type: string; payload: unknown }
  | { kind: 'commandResult'; commandId: string; ok: boolean; data?: unknown; error?: ErrorBody }
  | { kind: 'toolCall'; toolCallId: string; sessionId: string; runId: string; name: string; input: unknown }
);

const base = { seq: z.number().int().nonnegative(), at: z.string() };

const ReportSchemas: Record<string, z.ZodType<Report>> = {
  event: z.looseObject({
    ...base,
    kind: z.literal('event'),
    sessionId: z.string(),
    runId: z.string().optional(),
    type: z.string(),
    payload: z.unknown(),
  }) as unknown as z.ZodType<Report>,
  commandResult: z.looseObject({
    ...base,
    kind: z.literal('commandResult'),
    commandId: z.string(),
    ok: z.boolean(),
    data: z.unknown().optional(),
    error: ErrorBodySchema.optional(),
  }) as unknown as z.ZodType<Report>,
  toolCall: z.looseObject({
    ...base,
    kind: z.literal('toolCall'),
    toolCallId: z.string(),
    sessionId: z.string(),
    runId: z.string(),
    name: z.string(),
    input: z.unknown(),
  }) as unknown as z.ZodType<Report>,
};

export function parseReport(raw: unknown): Decoded<Report> {
  return decodeTolerant(raw, 'kind', ReportSchemas);
}
