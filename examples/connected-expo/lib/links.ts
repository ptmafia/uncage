/** Route ids (sessions, from notifications or storage): letters, digits, `_` and `-` only. */
export function sanitizeId(raw: unknown): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}
