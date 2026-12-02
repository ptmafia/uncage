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

// Control characters (C0, DEL, C1), line/paragraph separators and the bidi controls that can reorder
// what a user reads (U+061C, U+200E/F, U+202A-E, U+2066-9).
const UNSAFE_DISPLAY = /[\p{Cc}\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu;

/** The most characters kept of a machine `name` / `os` and an account label. */
export const MAX_DISPLAY_CHARS = 128;

/**
 * Text from an agent or a site hook made safe to show: control and bidi characters removed, NUL and
 * lone surrogates replaced, trimmed, at most `max` characters (code points, never a split pair).
 */
export function displayText(s: string, max = MAX_DISPLAY_CHARS): string {
  return Array.from(cleanText(s.replace(UNSAFE_DISPLAY, '')).trim()).slice(0, max).join('');
}

/** The most UTF-8 bytes of a stored file name. */
export const MAX_FILE_NAME_BYTES = 255;

const utf8Length = (s: string): number => new TextEncoder().encode(s).byteLength;

/** Code points of `s` that fit in `maxBytes` of UTF-8. */
function fitBytes(s: string, maxBytes: number): string {
  let out = '';
  let used = 0;
  for (const ch of s) {
    const n = utf8Length(ch);
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out;
}

/**
 * A file name safe to store and to write on a user's disk: control and bidi characters removed, only
 * the last path segment (no `/`, `\`, `.` or `..`), at most 255 UTF-8 bytes (the extension kept when
 * the stem is cut). Empty results become `file`.
 */
export function safeFileName(raw: string): string {
  const cleaned = cleanText(raw.replace(UNSAFE_DISPLAY, ''));
  const base = cleaned.split(/[/\\]/).pop()!.trim();
  if (base === '' || base === '.' || base === '..') return 'file';
  if (utf8Length(base) <= MAX_FILE_NAME_BYTES) return base;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 && base.length - dot <= 16 ? base.slice(dot) : '';
  return fitBytes(base.slice(0, base.length - ext.length), MAX_FILE_NAME_BYTES - utf8Length(ext)) + ext;
}

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

/** The essence (`type/subtype`, lowercase) of a media type; anything unreadable is `application/octet-stream`. */
export function mediaTypeOf(raw: string | null | undefined): string {
  const essence = (raw ?? '').split(';')[0]!.trim().toLowerCase();
  return MEDIA_TYPE.test(essence) ? essence : 'application/octet-stream';
}
