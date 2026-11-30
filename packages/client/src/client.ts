import type {
  ApprovalView,
  CreateSessionRequest,
  FileView,
  HubEvent,
  MachineView,
  PairApproveRequest,
  PairApproveResponse,
  PairInfoResponse,
  RunPermission,
  RunView,
  SessionView,
  SiteInfoResponse,
  TicketIssueResponse,
  UpdateSettingsRequest,
} from '@uncage/protocol';
import { CLIENT_ERROR_CODES as CODES, UncageClientError } from './errors.js';
import { isErrorBody, isHubEvent } from './guards.js';
import { readSSE } from './sse.js';

/**
 * Where a subscription is:
 * - `connecting`: opening (first attempt, after `resume()` or `reconnect()`).
 * - `live`: an SSE stream is open.
 * - `polling`: JSON long-poll is delivering (no streaming body, or SSE failed twice in a row).
 * - `reconnecting`: an attempt failed; waiting out the backoff.
 * - `paused`: `pause()` closed the stream; `resume()` continues from the cursor.
 * - `offline` (terminal): 10 consecutive failures; `reconnect()` resumes.
 * - `failed` (terminal): the hub answered 401 / 403 / 404; `reconnect()` tries again.
 */
export type ConnectionState = 'connecting' | 'live' | 'polling' | 'reconnecting' | 'paused' | 'offline' | 'failed';

/** `auto` (default): SSE over fetch, long-poll when SSE cannot work. `sse` / `poll`: only that one. */
export type Transport = 'auto' | 'sse' | 'poll';

export interface SubscribeHandlers {
  /** Every event after the cursor, once, in `seq` order. Unknown types are delivered too (I5). */
  onEvent(e: HubEvent): void;
  onState?(s: ConnectionState): void;
  /**
   * A terminal error (`terminal: true`: the subscription stopped in `failed` or `offline`), or the
   * first error of a failure streak (`terminal: false`; it keeps retrying).
   */
  onError?(e: UncageClientError): void;
}

export interface SubscribeOptions {
  /** Deliver events with `seq > after` (default 0: the whole log). */
  after?: number;
}

export interface Subscription {
  /** Stops for good. */
  close(): void;
  /** Closes the stream or poll (e.g. an app going to the background); state `paused`. */
  pause(): void;
  /** Continues from the cursor after `pause()`. */
  resume(): void;
  /** Starts again at once from the cursor: failure count reset, backoff skipped, SSE tried again. */
  reconnect(): void;
  /** The `seq` of the last event delivered. */
  readonly cursor: number;
}

/** A file picked in React Native (e.g. expo-image-picker): a local `file://` or `content://` URI. */
export interface RNFile {
  uri: string;
  name: string;
  type: string;
}

export interface StartRunOptions {
  prompt: string;
  permission?: RunPermission;
  /** Ids of ready files of this session (`uploadFile`), at most 20. */
  attachments?: string[];
  /** Generated (`crypto.randomUUID()`) when absent; reused when the client retries. */
  idempotencyKey?: string;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface UploadOptions extends RequestOptions {
  /** Generated when absent; reused when the client retries. The hub answers a replay with the same file. */
  idempotencyKey?: string;
}

export interface UncageClient {
  /** The signed-in user's computers (revoked ones excluded). */
  machines(o?: RequestOptions): Promise<MachineView[]>;
  revokeMachine(machineId: string, o?: RequestOptions): Promise<void>;
  listSessions(o?: RequestOptions): Promise<SessionView[]>;
  createSession(r: CreateSessionRequest, o?: RequestOptions): Promise<SessionView>;
  /** Patches settings: a value sets, `null` clears. */
  updateSettings(sessionId: string, settings: UpdateSettingsRequest['settings'], o?: RequestOptions): Promise<SessionView>;
  startRun(sessionId: string, r: StartRunOptions, o?: RequestOptions): Promise<RunView>;
  cancelRun(runId: string, o?: RequestOptions): Promise<RunView>;
  decide(approvalId: string, decision: 'allow' | 'deny', machineId?: string, o?: RequestOptions): Promise<ApprovalView>;
  /**
   * Uploads a file into the session: a browser `File` (`Blob & { name }`) or a React Native
   * `{ uri, name, type }` reference (read through the global `fetch(uri)`).
   */
  uploadFile(sessionId: string, file: (Blob & { name: string }) | RNFile, o?: UploadOptions): Promise<FileView>;
  /** Download URL of a file (`inline` asks for `content-disposition: inline`). Needs the user's cookie or headers. */
  fileUrl(fileId: string, o?: { inline?: boolean }): string;
  /** The pair page's data for an agent's pairing request (site, manifest, signed-in account). */
  pairInfo(p: PairApproveRequest, o?: RequestOptions): Promise<PairInfoResponse>;
  /** Approves pairing; navigate to `redirect` (the agent's loopback callback). */
  approvePair(p: PairApproveRequest, o?: RequestOptions): Promise<PairApproveResponse>;
  /** A one-time connect ticket for a computer without a browser. */
  issueTicket(o?: RequestOptions): Promise<TicketIssueResponse>;
  siteInfo(o?: RequestOptions): Promise<SiteInfoResponse>;
  /** Follows a session's event log from `o.after`, resuming by cursor across drops. */
  subscribe(sessionId: string, h: SubscribeHandlers, o?: SubscribeOptions): Subscription;
}

export interface UncageClientOptions {
  /** The hub's mount: `https://site.com/uncage` or `/uncage`. */
  baseUrl: string;
  /** Default: the global `fetch`. React Native: pass `expo/fetch` for streaming bodies. */
  fetch?: typeof fetch;
  /** Extra headers for every request (e.g. a bearer app token); may be async (token refresh). */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Passed to every fetch (default: the platform's, `same-origin` in browsers). */
  credentials?: RequestInit['credentials'];
  /** Deadline for one-off REST calls, including response decoding. Default 30_000; 0 disables it. */
  requestTimeoutMs?: number;
  /** Deadline per file upload attempt. Default 120_000; 0 disables it. */
  uploadTimeoutMs?: number;
  transport?: Transport;
}

/** Consecutive failures after which a subscription stops in `offline`. */
export const MAX_CONSECUTIVE_FAILURES = 10;
/** `wait=` seconds of a long-poll (the hub's maximum). */
export const POLL_WAIT_SECONDS = 25;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30_000;
/** No response headers within this → the attempt fails (a fetch that buffers the whole stream). */
const CONNECT_TIMEOUT_MS = 15_000;
/**
 * No byte on an open stream within this (the hub pings every 15 s) → dropped. Kept equal to
 * `SSE_IDLE_TIMEOUT_MS` of @uncage/protocol (a test checks it; importing it would pull protocol code into the bundle). @internal
 */
export const STREAM_IDLE_MS = 45_000;
/** A long-poll unanswered this long after its `wait` → dropped. */
const POLL_GRACE_MS = 20_000;
/** A stream that ends sooner than this with nothing new, or an empty poll answered sooner, is paced. */
const MIN_ROUND_MS = 1_000;
/** Attempts of an idempotent POST (startRun, uploadFile) on a network error or 502/503/504. */
const IDEMPOTENT_ATTEMPTS = 3;
const IDEMPOTENT_RETRY_MS = [500, 1500];

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });

/** Backoff before attempt `n + 1` after `n` consecutive failures: 0.5 s doubling to 30 s, ±25% jitter. */
const backoffMs = (n: number) => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, n - 1)) * (0.75 + Math.random() * 0.5);

/** A controller aborted with `parent` (no `AbortSignal.any` on some React Native versions). */
function linked(parent: AbortSignal): { ctl: AbortController; unlink: () => void } {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  if (parent.aborted) ctl.abort();
  else parent.addEventListener('abort', onAbort, { once: true });
  return { ctl, unlink: () => parent.removeEventListener('abort', onAbort) };
}

/** Races an operation with an abort, optionally cleaning up a value that arrives after the abort. */
const untilAborted = <T>(p: Promise<T>, signal: AbortSignal, onLate?: (value: T) => void, reason = () => abortReason(signal)): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(reason());
      void p.then(onLate, () => undefined);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });

/** The abort reason of `signal` (`AbortSignal.throwIfAborted` is missing on some React Native versions). */
const abortReason = (signal: AbortSignal): unknown => {
  const reason: unknown = signal.reason;
  return reason === undefined ? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }) : reason;
};

function cancelBody(response: Response): Promise<void> | undefined {
  return response.body?.cancel?.().catch(() => undefined);
}

async function withDeadline<T>(ms: number, caller: AbortSignal | undefined, operation: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (caller?.aborted) throw abortReason(caller);
  if (!(ms > 0)) return caller ? untilAborted(operation(caller), caller) : operation();

  const deadline = new AbortController();
  const signal = caller && typeof globalThis.AbortSignal?.any === 'function' ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;
  const forwardAbort = () => deadline.abort(caller && abortReason(caller));
  if (signal === deadline.signal) caller?.addEventListener('abort', forwardAbort, { once: true });
  let timeout: UncageClientError | undefined;
  const timer = setTimeout(() => {
    if (signal.aborted) return;
    timeout = new UncageClientError({ code: CODES.timeout, message: 'The request did not finish in time', terminal: false });
    deadline.abort(timeout);
  }, ms);
  try {
    return await untilAborted(operation(signal), signal, undefined, () => timeout ?? abortReason(caller?.aborted ? caller : signal));
  } finally {
    clearTimeout(timer);
    if (signal === deadline.signal) caller?.removeEventListener('abort', forwardAbort);
  }
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
};

/** Content-Type of an upload: browsers often leave `type` empty or send `image/jpg`. */
export function uploadContentType(file: { type: string; name: string }): string {
  const declared = (file.type.split(';')[0] ?? '').trim().toLowerCase();
  if (declared === 'image/jpg') return 'image/jpeg';
  if (declared) return declared;
  const dot = file.name.lastIndexOf('.');
  const ext = dot < 0 ? '' : file.name.slice(dot + 1).toLowerCase();
  return Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext]! : 'application/octet-stream';
}

/** A 4xx other than 408 / 429 will not change on retry. */
const terminalStatus = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;
/** Statuses that end a subscription. */
const fatalStatus = (status: number) => status === 401 || status === 403 || status === 404;

async function toError(res: Response): Promise<UncageClientError> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    // non-JSON error body
  }
  // The 1.0 hub answers a bare error body; accept a wrapped `{ error }` too.
  const err = isErrorBody(body) ? body : isErrorBody((body as { error?: unknown } | undefined)?.error) ? (body as { error: { code: string; message: string; details?: unknown } }).error : undefined;
  return new UncageClientError({
    code: err?.code ?? CODES.http,
    message: err?.message ?? `Request failed with HTTP ${res.status}`,
    status: res.status,
    terminal: terminalStatus(res.status),
    ...(err?.details !== undefined ? { details: err.details } : {}),
  });
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
const networkError = (e: unknown) => new UncageClientError({ code: CODES.network, message: errorMessage(e), terminal: false });
const headersError = (e: unknown) =>
  e instanceof UncageClientError ? e : new UncageClientError({ code: CODES.headers, message: errorMessage(e), terminal: false });
const invalidResponse = (what: string) => new UncageClientError({ code: CODES.invalidResponse, message: `Unexpected response body: ${what}`, terminal: false });

const isRNFile = (f: unknown): f is RNFile =>
  typeof f === 'object' && f !== null && typeof (f as { uri?: unknown }).uri === 'string' && !(typeof Blob !== 'undefined' && f instanceof Blob);

/** RFC 4122 v4 id; falls back from `crypto.randomUUID` (absent on Hermes) to `getRandomValues` / `Math.random`. */
function randomUUID(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (typeof c?.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** Reads `key` of a 2xx JSON body, checked with `ok`. */
async function field<T>(res: Response, key: string, ok: (v: unknown) => boolean): Promise<T> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw invalidResponse('not JSON');
  }
  const v = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[key] : undefined;
  if (!ok(v)) throw invalidResponse(`no \`${key}\``);
  return v as T;
}
/** A 2xx JSON object body; anything else is `invalid_response`. */
async function json<T>(res: Response): Promise<T> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw invalidResponse('not JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalidResponse('not an object');
  return body as T;
}
const isObj = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isArr = (v: unknown) => Array.isArray(v);

/** What one subscription attempt came to. */
type Outcome =
  | { kind: 'again' }
  | { kind: 'wait'; ms: number }
  | { kind: 'switch' }
  /** `transport: false`: the failure was not the transport's (`headers()` threw); it does not count toward the SSE fallback. */
  | { kind: 'fail'; error: UncageClientError; transport?: false }
  | { kind: 'fatal'; error: UncageClientError };

export function createUncageClient(o: UncageClientOptions): UncageClient {
  const baseUrl = o.baseUrl.replace(/\/+$/, '');
  const api = `${baseUrl}/api`;
  const rawFetch: typeof fetch = o.fetch ?? ((...args) => globalThis.fetch(...args));
  const transport: Transport = o.transport ?? 'auto';
  const requestTimeoutMs = o.requestTimeoutMs ?? 30_000;
  const uploadTimeoutMs = o.uploadTimeoutMs ?? 120_000;
  const enc = encodeURIComponent;

  const extraHeaders = async (): Promise<Record<string, string>> => {
    try {
      return (await o.headers?.()) ?? {};
    } catch (e) {
      throw headersError(e);
    }
  };

  /** fetch with `credentials`; a rejection (other than an abort) becomes `network_error`. */
  const send = async (url: string, init: RequestInit): Promise<Response> => {
    if (o.credentials !== undefined) init.credentials = o.credentials;
    try {
      return await rawFetch(url, init);
    } catch (e) {
      if (init.signal?.aborted) throw e;
      throw networkError(e);
    }
  };

  async function respond<T>(path: string, init: RequestInit, decode: (res: Response) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw abortReason(signal);
    const sent = send(`${api}${path}`, signal ? { ...init, signal } : init);
    const res = await (signal ? untilAborted(sent, signal, cancelBody) : sent);
    if (!res.ok) throw await toError(res);
    return decode(res);
  }

  /** A JSON request; POSTs always carry a JSON body (the hub's CSRF guard needs the content type). */
  function request<T>(
    method: 'GET' | 'POST',
    path: string,
    decode: (res: Response) => T | Promise<T>,
    options: RequestOptions & { body?: unknown; retry?: boolean } = {},
  ): Promise<T> {
    return withDeadline(requestTimeoutMs, options.signal, (signal) => {
      const attempt = async () => {
        const headers: Record<string, string> = { accept: 'application/json', ...(await extraHeaders()) };
        const init: RequestInit = { method, headers };
        if (method === 'POST') {
          headers['content-type'] = 'application/json';
          init.body = JSON.stringify(options.body ?? {});
        }
        return respond(path, init, decode, signal);
      };
      return options.retry ? idempotent(attempt, signal) : attempt();
    });
  }

  /** Retries an idempotent POST (same key every time) on a network error or 502/503/504. */
  async function idempotent<T>(attempt: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let i = 1; ; i++) {
      try {
        return await attempt();
      } catch (e) {
        const retryable = e instanceof UncageClientError && (e.code === CODES.network || e.status === 502 || e.status === 503 || e.status === 504);
        if (!retryable || i >= IDEMPOTENT_ATTEMPTS || signal?.aborted) throw e;
        await sleep(IDEMPOTENT_RETRY_MS[i - 1]!, signal);
        if (signal?.aborted) throw abortReason(signal);
      }
    }
  }

  async function uploadFile(sessionId: string, file: (Blob & { name: string }) | RNFile, opts: UploadOptions = {}): Promise<FileView> {
    const { signal } = opts;
    if (signal?.aborted) throw abortReason(signal);
    let body: Blob;
    let type: string;
    if (isRNFile(file)) {
      // Read with the global fetch: in Expo that is expo/fetch (file:// URIs; copy content:// files
      // to the cache first) or React Native's fetch.
      const uri = file.uri;
      body = await withDeadline(uploadTimeoutMs, signal, async (readSignal) => {
        let read: Response;
        try {
          const pending = globalThis.fetch(uri, readSignal ? { signal: readSignal } : {});
          read = await (readSignal ? untilAborted(pending, readSignal, cancelBody) : pending);
        } catch (e) {
          if (readSignal?.aborted) throw e;
          throw networkError(e);
        }
        if (!read.ok && read.status !== 0) throw await toError(read);
        return read.blob();
      });
      type = file.type || body.type;
    } else {
      body = file;
      type = file.type;
    }
    const key = opts.idempotencyKey ?? randomUUID();
    return idempotent(() => withDeadline(uploadTimeoutMs, signal, async (attemptSignal) => {
      const headers: Record<string, string> = {
        accept: 'application/json',
        ...(await extraHeaders()),
        'content-type': uploadContentType({ type, name: file.name }),
        'x-uncage-upload': '1',
        'x-uncage-filename': enc(file.name),
        'idempotency-key': key,
      };
      return respond(`/sessions/${enc(sessionId)}/files`, { method: 'POST', headers, body }, (res) => field<FileView>(res, 'file', isObj), attemptSignal);
    }), signal);
  }

  function subscribe(sessionId: string, h: SubscribeHandlers, opts: SubscribeOptions = {}): Subscription {
    const url = `${api}/sessions/${enc(sessionId)}/events`;
    let cursor = Math.max(0, Math.floor(opts.after ?? 0));
    let closed = false;
    let state: ConnectionState | undefined;
    /** Aborts the running loop (its fetch, stream or wait). */
    let current: AbortController | undefined;
    let mode: 'sse' | 'poll' = transport === 'poll' ? 'poll' : 'sse';
    let failures = 0;
    let sseFailures = 0;
    let streakReported = false;
    let warned = false;

    // A throwing consumer must neither stop the subscription nor be mistaken for a network failure.
    const guard = (fn: () => void) => {
      try {
        fn();
      } catch (e) {
        console.error('[uncage] subscriber handler threw', e);
        queueMicrotask(() => {
          throw e;
        });
      }
    };
    const setState = (s: ConnectionState, sig: AbortSignal) => {
      if (s === state || sig.aborted || closed) return;
      state = s;
      guard(() => h.onState?.(s));
    };
    const progress = () => {
      failures = 0;
      sseFailures = 0;
      streakReported = false;
    };
    const deliver = (data: string, sig: AbortSignal): boolean => {
      // close()/pause() (possibly from inside a handler) stop delivery at once: the cursor then covers delivered events only.
      if (sig.aborted || closed) return false;
      const e = safeJson(data);
      if (!isHubEvent(e)) {
        if (!warned) {
          warned = true;
          console.warn('[uncage] dropped a malformed event');
        }
        return false;
      }
      if (e.seq <= cursor) return false;
      cursor = e.seq;
      guard(() => h.onEvent(e));
      return true;
    };

    /** One SSE attempt: open, stream until it ends, report how it went. */
    async function sseOnce(sig: AbortSignal): Promise<Outcome> {
      const headers: Record<string, string> = { accept: 'text/event-stream', 'last-event-id': String(cursor), ...(await extraHeaders()) };
      const { ctl, unlink } = linked(sig);
      let timedOut = false;
      let watchdog = setTimeout(() => {
        timedOut = true;
        ctl.abort();
      }, CONNECT_TIMEOUT_MS);
      try {
        const res = await untilAborted(send(`${url}?after=${cursor}`, { headers, signal: ctl.signal }), ctl.signal, cancelBody);
        clearTimeout(watchdog);
        if (!res.ok) {
          const error = await toError(res);
          return fatalStatus(res.status) ? { kind: 'fatal', error } : { kind: 'fail', error };
        }
        const body = res.body as ReadableStream<Uint8Array> | null | undefined;
        if (!body || typeof body.getReader !== 'function') {
          void (body as { cancel?: () => Promise<void> } | null | undefined)?.cancel?.().catch(() => undefined);
          if (transport === 'auto') return { kind: 'switch' };
          return { kind: 'fail', error: new UncageClientError({ code: CODES.streamUnsupported, message: 'This platform has no streaming response body', terminal: false }) };
        }
        setState('live', sig);
        const opened = Date.now();
        let fresh = false;
        const arm = () => {
          clearTimeout(watchdog);
          watchdog = setTimeout(() => {
            timedOut = true;
            ctl.abort();
          }, STREAM_IDLE_MS);
        };
        arm();
        // Bytes (events or the hub's pings) keep the watchdog off; a stream counts as working once it
        // delivered something new or stayed open a while (one that pings and closes at once does not).
        const onChunk = () => {
          arm();
          if (Date.now() - opened >= MIN_ROUND_MS) progress();
        };
        for await (const frame of readSSE(body, ctl.signal, onChunk)) {
          if (sig.aborted || closed) break;
          if (deliver(frame.data, sig)) {
            fresh = true;
            progress();
          }
        }
        if (sig.aborted) return { kind: 'again' };
        if (timedOut) return { kind: 'fail', error: new UncageClientError({ code: CODES.timeout, message: 'The event stream went silent', terminal: false }) };
        // The hub ended the window (streamMaxMs): resume at once, unless it ends faster than anything happens.
        if (!fresh && Date.now() - opened < MIN_ROUND_MS) {
          return { kind: 'fail', error: new UncageClientError({ code: CODES.network, message: 'The event stream ended at once', terminal: false }) };
        }
        return { kind: 'again' };
      } catch (e) {
        if (sig.aborted) return { kind: 'again' };
        if (timedOut) return { kind: 'fail', error: new UncageClientError({ code: CODES.timeout, message: 'The event stream did not answer', terminal: false }) };
        return { kind: 'fail', error: e instanceof UncageClientError ? e : networkError(e) };
      } finally {
        clearTimeout(watchdog);
        unlink();
      }
    }

    /** One long-poll: `?after=<cursor>&wait=25`. */
    async function pollOnce(sig: AbortSignal): Promise<Outcome> {
      const headers: Record<string, string> = { accept: 'application/json', ...(await extraHeaders()) };
      const { ctl, unlink } = linked(sig);
      let timedOut = false;
      const watchdog = setTimeout(() => {
        timedOut = true;
        ctl.abort();
      }, POLL_WAIT_SECONDS * 1000 + POLL_GRACE_MS);
      const started = Date.now();
      try {
        const res = await untilAborted(send(`${url}?after=${cursor}&wait=${POLL_WAIT_SECONDS}`, { headers, signal: ctl.signal }), ctl.signal, cancelBody);
        if (!res.ok) {
          const error = await toError(res);
          return fatalStatus(res.status) ? { kind: 'fatal', error } : { kind: 'fail', error };
        }
        const events = await field<unknown[]>(res, 'events', isArr);
        if (sig.aborted) return { kind: 'again' };
        setState('polling', sig);
        progress();
        let fresh = false;
        for (const e of events) {
          if (sig.aborted || closed) return { kind: 'again' };
          if (deliver(JSON.stringify(e), sig)) fresh = true;
        }
        // A hub that ignores `wait` answers an empty poll at once: pace it.
        const elapsed = Date.now() - started;
        if (!fresh && elapsed < MIN_ROUND_MS) return { kind: 'wait', ms: MIN_ROUND_MS - elapsed };
        return { kind: 'again' };
      } catch (e) {
        if (sig.aborted) return { kind: 'again' };
        if (timedOut) return { kind: 'fail', error: new UncageClientError({ code: CODES.timeout, message: 'The long-poll did not answer', terminal: false }) };
        return { kind: 'fail', error: e instanceof UncageClientError ? e : networkError(e) };
      } finally {
        clearTimeout(watchdog);
        unlink();
      }
    }

    async function loop(sig: AbortSignal): Promise<void> {
      setState('connecting', sig);
      while (!sig.aborted) {
        let out: Outcome;
        try {
          out = mode === 'poll' ? await pollOnce(sig) : await sseOnce(sig);
        } catch (e) {
          // `headers()` threw before the request.
          out = { kind: 'fail', error: e instanceof UncageClientError ? e : headersError(e), transport: false };
        }
        if (sig.aborted) return;
        switch (out.kind) {
          case 'again':
            continue;
          case 'wait':
            await sleep(out.ms, sig);
            continue;
          case 'switch':
            mode = 'poll';
            continue;
          case 'fatal': {
            setState('failed', sig);
            const error = new UncageClientError({ code: out.error.code, message: out.error.message, ...(out.error.status !== undefined ? { status: out.error.status } : {}), terminal: true, ...(out.error.details !== undefined ? { details: out.error.details } : {}) });
            guard(() => h.onError?.(error));
            current = undefined;
            return;
          }
          case 'fail': {
            failures++;
            if (mode === 'sse' && out.transport !== false) sseFailures++;
            if (failures >= MAX_CONSECUTIVE_FAILURES) {
              setState('offline', sig);
              const error = new UncageClientError({
                code: CODES.offline,
                message: `Gave up after ${failures} consecutive failures (last: ${out.error.message})`,
                terminal: true,
                details: { cause: out.error.code, ...(out.error.status !== undefined ? { status: out.error.status } : {}) },
              });
              guard(() => h.onError?.(error));
              current = undefined;
              return;
            }
            if (transport === 'auto' && mode === 'sse' && sseFailures >= 2) mode = 'poll';
            setState('reconnecting', sig);
            if (!streakReported) {
              streakReported = true;
              const error = out.error;
              guard(() => h.onError?.(error));
            }
            await sleep(backoffMs(failures), sig);
          }
        }
      }
    }

    const start = () => {
      current?.abort();
      const ctl = new AbortController();
      current = ctl;
      void loop(ctl.signal);
    };
    const stop = () => {
      current?.abort();
      current = undefined;
    };

    start();
    return {
      close() {
        closed = true;
        stop();
      },
      pause() {
        // A terminal state stays terminal until reconnect().
        if (closed || state === 'paused' || state === 'failed' || state === 'offline') return;
        stop();
        state = 'paused';
        guard(() => h.onState?.('paused'));
      },
      resume() {
        if (closed || state !== 'paused') return;
        sseFailures = 0;
        start();
      },
      reconnect() {
        if (closed) return;
        progress();
        mode = transport === 'poll' ? 'poll' : 'sse';
        start();
      },
      get cursor() {
        return cursor;
      },
    };
  }

  return {
    machines: (options) => request('GET', '/machines', (res) => field(res, 'machines', isArr), options),
    revokeMachine: (id, options) => request('POST', `/machines/${enc(id)}/revoke`, cancelBody, options),
    listSessions: (options) => request('GET', '/sessions', (res) => field(res, 'sessions', isArr), options),
    createSession: (r, options) => request('POST', '/sessions', (res) => field(res, 'session', isObj), { ...options, body: r }),
    updateSettings: (id, settings, options) => request('POST', `/sessions/${enc(id)}/settings`, (res) => field(res, 'session', isObj), { ...options, body: { settings } }),
    startRun: (id, r, options) => {
      const body = { ...r, idempotencyKey: r.idempotencyKey ?? randomUUID() };
      return request('POST', `/sessions/${enc(id)}/runs`, (res) => field(res, 'run', isObj), { ...options, body, retry: true });
    },
    cancelRun: (id, options) => request('POST', `/runs/${enc(id)}/cancel`, (res) => field(res, 'run', isObj), options),
    decide: (id, decision, machineId, options) => request('POST', `/approvals/${enc(id)}/decision`, (res) => field(res, 'approval', isObj), {
      ...options,
      body: machineId !== undefined ? { decision, machineId } : { decision },
    }),
    uploadFile,
    fileUrl: (id, opts) => `${api}/files/${enc(id)}${opts?.inline ? '?inline=1' : ''}`,
    pairInfo: (p, options) => {
      const q = new URLSearchParams({ challenge: p.challenge, callback: p.callback, state: p.state });
      return request('GET', `/pair?${q.toString()}`, json<PairInfoResponse>, options);
    },
    approvePair: (p, options) => request('POST', '/pair/approve', async (res) => ({ redirect: await field<string>(res, 'redirect', (v) => typeof v === 'string') }), {
      ...options,
      body: { challenge: p.challenge, callback: p.callback, state: p.state },
    }),
    issueTicket: (options) => request('POST', '/pair/tickets', json<TicketIssueResponse>, options),
    siteInfo: (options) => request('GET', '/site', json<SiteInfoResponse>, options),
    subscribe,
  };
}
