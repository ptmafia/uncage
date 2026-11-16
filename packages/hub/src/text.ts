/**
 * Postgres cannot store U+0000 in `text` or `jsonb`, nor an unpaired UTF-16 surrogate. Everything the
 * hub writes passes through these helpers, which replace either with U+FFFD, so a value an agent
 * sent can never make a statement fail.
 */

// eslint-disable-next-line no-control-regex -- matching NUL is the point
const BAD_TEXT = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `s` with NUL and lone surrogates replaced by U+FFFD (well-formed, storable text). */
export function cleanText(s: string): string {
  return s.replace(BAD_TEXT, '\uFFFD');
}

// In `JSON.stringify` output NUL is always the escape `\u0000` and a lone surrogate always a `\udXXX`
// escape (paired surrogates are written raw). Each backslash starts exactly one escape, so this scan
// never misreads an escaped backslash (`\\u0000` is `\\` then `u0000`).
const JSON_ESCAPE = /\\(u0000|ud[89a-f][0-9a-f]{2}|[\s\S])/gi;

/**
 * `JSON.stringify(v)` with every NUL and lone surrogate (in keys and string values) replaced by
 * U+FFFD. Throws like `JSON.stringify` for values with no JSON form (cycles, BigInt).
 */
export function storableJson(v: unknown): string {
  const text = JSON.stringify(v);
  if (text === undefined) return 'null';
  return text.replace(JSON_ESCAPE, (all, esc: string) => (esc.length === 5 ? '\\ufffd' : all));
}

/** The value as it reads back after being stored (a cleaned JSON round trip). */
export function storableValue<T>(v: T): T {
  return JSON.parse(storableJson(v)) as T;
}
