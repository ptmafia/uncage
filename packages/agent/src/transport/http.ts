import {
  AgentCommandsResponseSchema,
  AgentHelloResponseSchema,
  AgentReportsResponseSchema,
  type AgentHelloResponse,
  type AgentReportsResponse,
  type Command,
} from '@uncage/protocol';
import type { z } from 'zod';
import {
  abortReason,
  errorFromStatus,
  resolveToken,
  tryJson,
  unavailable,
  type AgentTransport,
  type TokenSource,
} from './types.js';

export type HttpTransportOptions = {
  /** The hub's base URL including its base path, e.g. `https://site.example/uncage`. */
  hubUrl: string;
  token: TokenSource;
  fetch?: typeof fetch;
  /** Client timeout of one `pull` (longer than the hub's long-poll). Default 60 s. */
  pullTimeoutMs?: number;
  /** Client timeout of `hello` and `post`. Default 30 s. */
  requestTimeoutMs?: number;
};

/** The agent API over plain HTTP: `POST /agent/hello`, long-poll `GET /agent/commands`, `POST /agent/reports`. */
export function httpTransport(opts: HttpTransportOptions): AgentTransport {
  const base = opts.hubUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? globalThis.fetch;
  const pullTimeoutMs = opts.pullTimeoutMs ?? 60_000;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  /** Aborted by `close()`; replaced so the transport can be used again afterwards. */
  let closing = new AbortController();

  async function call<T>(
    req: { method: 'GET' | 'POST'; path: string; body?: unknown; timeoutMs: number; signal?: AbortSignal },
    schema: z.ZodType<T>,
  ): Promise<T> {
    const caller = req.signal;
    caller?.throwIfAborted();
    const closed = closing.signal;
    const token = await resolveToken(opts.token);
    caller?.throwIfAborted();
    if (closed.aborted) throw unavailable('Transport closed');
    const signals = [AbortSignal.timeout(req.timeoutMs), closed, ...(caller ? [caller] : [])];
    const signal = AbortSignal.any(signals);
    const failed = (e: unknown): never => {
      if (caller?.aborted) throw abortReason(caller);
      if (closed.aborted) throw unavailable('Transport closed', e);
      throw unavailable(signal.aborted ? `${req.method} ${req.path} timed out` : `${req.method} ${req.path} failed`, e);
    };

    let res: Response;
    let text: string;
    try {
      res = await doFetch(`${base}${req.path}`, {
        method: req.method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(req.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
        // The machine token never follows a redirect (review A6/B9).
        redirect: 'error',
        signal,
      });
      text = await res.text();
    } catch (e) {
      return failed(e);
    }
    if (caller?.aborted) throw abortReason(caller);
    const body = tryJson(text);
    if (!res.ok) throw errorFromStatus(res.status, body);
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw unavailable(`${req.method} ${req.path}: the answer is not a hub response`);
    return parsed.data;
  }

  return {
    kind: 'http',
    hello: (hello) =>
      call<AgentHelloResponse>(
        { method: 'POST', path: '/agent/hello', body: hello, timeoutMs: requestTimeoutMs },
        AgentHelloResponseSchema as unknown as z.ZodType<AgentHelloResponse>,
      ),
    pull: async (after, signal) =>
      (
        await call<{ commands: Command[] }>(
          { method: 'GET', path: `/agent/commands?after=${after}`, timeoutMs: pullTimeoutMs, signal },
          AgentCommandsResponseSchema as unknown as z.ZodType<{ commands: Command[] }>,
        )
      ).commands,
    post: (from, reports) =>
      call<AgentReportsResponse>(
        { method: 'POST', path: '/agent/reports', body: { from, reports }, timeoutMs: requestTimeoutMs },
        AgentReportsResponseSchema as unknown as z.ZodType<AgentReportsResponse>,
      ),
    async close() {
      closing.abort();
      closing = new AbortController();
    },
  };
}
