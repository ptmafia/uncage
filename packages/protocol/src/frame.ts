import type { z } from 'zod';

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
