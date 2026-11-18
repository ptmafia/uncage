import {
  ErrorBodySchema,
  type AgentHelloRequest,
  type AgentHelloResponse,
  type AgentReportsResponse,
  type Command,
  type ErrorBody,
  type Report,
} from '@uncage/protocol';

/** The machine token, or a function resolving it (read again on every hello and every HTTP request). */
export type TokenSource = string | (() => Promise<string>);

/**
 * How the agent talks to its hub (HTTP long-poll or WebSocket); both carry the same bodies.
 * Every failure rejects with a `TransportError`, except an aborted `pull`, which rejects with its
 * signal's reason (an `AbortError`).
 */
export interface AgentTransport {
  readonly kind: 'http' | 'ws';
  /** Negotiates the protocol (and, for WebSocket, opens a new connection). */
  hello(req: AgentHelloRequest): Promise<AgentHelloResponse>;
  /** Commands with `seq > after`; `[]` when the hub's long-poll ends empty. */
  pull(after: number, signal: AbortSignal): Promise<Command[]>;
  /** Posts reports continuing the confirmed report cursor `from`. */
  post(from: number, reports: Report[]): Promise<AgentReportsResponse>;
  /** Ends the transport; calls in flight reject with `unavailable`. */
  close(): Promise<void>;
}

/**
 * - `unauthorized`: the hub refused the machine token (re-pair; do not retry). `body.code` is
 *   `machine_revoked` when the machine was revoked, else `unauthorized`.
 * - `incompatible`: no shared protocol version (upgrade; do not retry).
 * - `gap`: the hub's report cursor is `cursor`; re-post from there.
 * - `rejected`: the hub refused this request (4xx other than 408/429); retrying it unchanged will not help.
 * - `unavailable`: network, timeout, socket closed, 408, 429, 5xx or a non-hub answer; retry with backoff.
 */
export type TransportErrorKind = 'unauthorized' | 'incompatible' | 'gap' | 'rejected' | 'unavailable';

/** A failed transport call, classified so the agent knows whether and how to retry. */
export class TransportError extends Error {
  readonly kind: TransportErrorKind;
  /** HTTP status (or the HTTP-equivalent status of a WebSocket error frame), when there was one. */
  readonly status?: number;
  /** The hub's error body, when the answer carried one. */
  readonly body?: ErrorBody;
  /** The hub's report cursor, for `gap`. */
  readonly cursor?: number;

  constructor(
    kind: TransportErrorKind,
    message: string,
    extra: { status?: number; body?: ErrorBody; cursor?: number; cause?: unknown } = {},
  ) {
    super(message, extra.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = 'TransportError';
    this.kind = kind;
    if (extra.status !== undefined) this.status = extra.status;
    if (extra.body !== undefined) this.body = extra.body;
    if (extra.cursor !== undefined) this.cursor = extra.cursor;
  }
}

/** `unavailable` with `cause`: network errors, timeouts, closed sockets. */
export const unavailable = (message: string, cause?: unknown): TransportError =>
  new TransportError('unavailable', message, cause !== undefined ? { cause } : {});

/** `body` as the hub's error body, or undefined when it is not one (a proxy page, nothing). */
export function hubErrorBody(body: unknown): ErrorBody | undefined {
  const parsed = ErrorBodySchema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Classifies a non-2xx answer (HTTP response, refused upgrade or WebSocket error frame) by status
 * and body. The same table serves both transports.
 */
export function errorFromStatus(status: number, rawBody: unknown): TransportError {
  const body = hubErrorBody(rawBody);
  const extra = { status, ...(body ? { body } : {}) };
  const message = body ? `${status} ${body.code}: ${body.message}` : `HTTP ${status}`;
  if (status === 401) {
    // Only the hub's own 401 means the token is bad; a proxy's 401 says nothing about it. A revoked
    // machine is `machine_revoked` (ledger X10): also `unauthorized`, told apart by `body.code`.
    const hubRefused = body?.code === 'unauthorized' || body?.code === 'machine_revoked';
    return new TransportError(hubRefused ? 'unauthorized' : 'unavailable', message, extra);
  }
  if (status === 409 && body?.code === 'incompatible_protocol') return new TransportError('incompatible', message, extra);
  if (status === 409) {
    const details = body?.details;
    const cursor =
      typeof details === 'object' && details !== null ? (details as Record<string, unknown>).cursor : undefined;
    if (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0) {
      return new TransportError('gap', message, { ...extra, cursor });
    }
  }
  // A timeout or rate limit says "later", not "never".
  if (status === 408 || status === 429) return new TransportError('unavailable', message, extra);
  if (status >= 400 && status < 500) return new TransportError('rejected', message, extra);
  return new TransportError('unavailable', message, extra);
}

/** Parses `text` as JSON, or undefined. */
export function tryJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Resolves a `TokenSource`; a failing source is `unavailable`. */
export async function resolveToken(token: TokenSource): Promise<string> {
  if (typeof token === 'string') return token;
  try {
    return await token();
  } catch (e) {
    throw unavailable('Could not read the machine token', e);
  }
}

/** The caller's abort reason (an `AbortError` unless the caller gave another). */
export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}
