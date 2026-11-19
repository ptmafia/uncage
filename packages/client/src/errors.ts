/**
 * Codes the client itself assigns (every other `code` is the hub's error code, an open string):
 * - `network_error`: the request never got a response.
 * - `http_error`: a non-JSON (or malformed) error response; `status` says which.
 * - `timeout`: a response or stream went silent past the client's watchdog.
 * - `invalid_response`: a 2xx response whose body is not what the route returns.
 * - `stream_unsupported`: `transport: 'sse'` on a platform whose fetch has no streaming body.
 * - `headers_failed`: the `headers()` option threw (e.g. a failed token refresh).
 * - `offline`: a subscription gave up after 10 consecutive failures (`reconnect()` resumes).
 */
export const CLIENT_ERROR_CODES = {
  network: 'network_error',
  http: 'http_error',
  timeout: 'timeout',
  invalidResponse: 'invalid_response',
  streamUnsupported: 'stream_unsupported',
  headers: 'headers_failed',
  offline: 'offline',
} as const;

export type UncageClientErrorInit = {
  code: string;
  message: string;
  status?: number;
  /** True when trying again unchanged will not help (see `UncageClientError.terminal`). */
  terminal: boolean;
  details?: unknown;
};

/**
 * Every failure of `@uncage/client`. `code` is the hub's error code (`not_found`, `session_busy`,
 * `file_too_large`, …) or one of `CLIENT_ERROR_CODES`; `status` is the HTTP status when there was a
 * response. `terminal` means retrying the same thing unchanged will not help: for a request, a 4xx
 * other than 408 / 429; for a subscription, the end of it (`failed` or `offline`).
 */
export class UncageClientError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly terminal: boolean;
  readonly details?: unknown;

  constructor(init: UncageClientErrorInit) {
    super(init.message);
    this.name = 'UncageClientError';
    this.code = init.code;
    this.terminal = init.terminal;
    if (init.status !== undefined) this.status = init.status;
    if (init.details !== undefined) this.details = init.details;
  }
}
