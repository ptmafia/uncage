import { z } from 'zod';
import { VersionSchema, type ProtocolVersion } from './version.js';

export type Decoded<T> =
  | { kind: 'known'; value: T }
  | { kind: 'unknown'; type: string; raw: unknown }
  | { kind: 'invalid'; error: string };

/**
 * Decode a frame tolerantly: unknown type strings are surfaced (not rejected)
 * and known types are validated in loose mode so extra fields survive.
 */
export function decodeTolerant<T>(
  raw: unknown,
  typeField: string,
  schemas: Record<string, z.ZodType<T>>,
): Decoded<T> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { kind: 'invalid', error: 'frame is not an object' };
  }
  const type = (raw as Record<string, unknown>)[typeField];
  if (typeof type !== 'string') {
    return { kind: 'invalid', error: `missing or non-string "${typeField}"` };
  }
  if (!Object.hasOwn(schemas, type)) return { kind: 'unknown', type, raw };
  const schema = schemas[type] as z.ZodType<T>;
  const loose = 'loose' in schema && typeof schema.loose === 'function' ? (schema.loose() as z.ZodType<T>) : schema;
  const parsed = loose.safeParse(raw);
  return parsed.success
    ? { kind: 'known', value: parsed.data }
    : { kind: 'invalid', error: parsed.error.message };
}

/**
 * The envelope every protocol frame carries (spec §9): `v` is the sender's `[major, minor]`, `t`
 * the frame type, `id` an optional correlation or idempotency id. Other fields are the frame's own
 * and are kept (I5: a reader ignores what it does not know).
 */
export const FrameEnvelopeSchema = z.looseObject({
  v: VersionSchema,
  t: z.string(),
  id: z.string().optional(),
});
export type FrameEnvelope = { v: ProtocolVersion; t: string; id?: string; [field: string]: unknown };
