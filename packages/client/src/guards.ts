import type { ErrorBody, HubEvent } from '@uncage/protocol';

/**
 * Lightweight structural checks for data coming off the wire. The hub validates with the full
 * protocol schemas; the client only rejects garbage (and stays small: no zod in the bundle).
 */
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** An error body: `code` and `message` strings (anything else is kept as-is). */
export function isErrorBody(v: unknown): v is ErrorBody {
  return isObject(v) && typeof v.code === 'string' && typeof v.message === 'string';
}

/**
 * A session log event: a non-negative integer `seq`, a `sessionId` and a `type` string. The payload
 * is not checked and unknown types pass (I5): consumers switch on `type` and ignore the rest.
 */
export function isHubEvent(v: unknown): v is HubEvent {
  return (
    isObject(v) &&
    typeof v.seq === 'number' &&
    Number.isSafeInteger(v.seq) &&
    v.seq >= 0 &&
    typeof v.sessionId === 'string' &&
    typeof v.type === 'string' &&
    (v.runId === undefined || typeof v.runId === 'string')
  );
}
