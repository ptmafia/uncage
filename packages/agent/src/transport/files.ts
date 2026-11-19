import type { AgentFileCreateRequest } from '@uncage/protocol';
import { abortReason, errorFromStatus, resolveToken, tryJson, unavailable, type TokenSource } from './types.js';

/**
 * The hub's agent file routes (`POST /agent/files`, `PUT /agent/files/:id/chunks/:index`,
 * `POST /agent/files/:id/complete`, `GET /agent/files/:id`). They are plain HTTP whatever transport
 * carries the agent's commands and reports (a WebSocket agent uses them too).
 *
 * Every failure rejects with a `TransportError` (`rejected` for a 4xx such as 404 from an older hub
 * or 413 `file_too_large`; `unavailable` for network errors, timeouts and 5xx), except a call whose
 * own `signal` aborted, which rejects with the signal's reason.
 */
export type HubFiles = {
  /** The bytes of a file attached to a run on this machine: the 200 response (its body unread). */
  download(fileId: string, signal?: AbortSignal): Promise<Response>;
  /** Announces a file the agent will upload (idempotent on `fileId`). */
  create(req: AgentFileCreateRequest, signal?: AbortSignal): Promise<void>;
  /** Uploads chunk `index` (at most `FILE_CHUNK_BYTES`); a replay is a no-op on the hub. */
  putChunk(fileId: string, index: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** Asks the hub to verify size and SHA-256 and make the file readable. */
  complete(fileId: string, signal?: AbortSignal): Promise<void>;
};

export type HubFilesOptions = {
  /** The hub's base URL including its base path. */
  hubUrl: string;
  token: TokenSource;
  fetch?: typeof fetch;
  /** Client timeout of one request (a download, body included, gets ten times this). Default 60 s. */
  timeoutMs?: number;
};

/** Agent file routes over HTTP, authenticated with the machine token (never following a redirect). */
export function hubFiles(o: HubFilesOptions): HubFiles {
  const base = o.hubUrl.replace(/\/+$/, '');
  const doFetch = o.fetch ?? globalThis.fetch;
  const timeoutMs = o.timeoutMs ?? 60_000;

  async function call(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body: { json?: unknown; bytes?: Uint8Array },
    signal: AbortSignal | undefined,
    keepBody = false,
    ms = timeoutMs,
  ): Promise<Response> {
    signal?.throwIfAborted();
    const token = await resolveToken(o.token);
    const timeout = AbortSignal.timeout(ms);
    const all = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body.json !== undefined && { 'content-type': 'application/json' }),
          ...(body.bytes !== undefined && { 'content-type': 'application/octet-stream' }),
        },
        ...(body.json !== undefined && { body: JSON.stringify(body.json) }),
        ...(body.bytes !== undefined && { body: body.bytes as Uint8Array<ArrayBuffer> }),
        redirect: 'error',
        signal: all,
      });
    } catch (e) {
      if (signal?.aborted) throw abortReason(signal);
      throw unavailable(timeout.aborted ? `${method} ${path} timed out` : `${method} ${path} failed`, e);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw errorFromStatus(res.status, tryJson(text));
    }
    if (!keepBody) await res.body?.cancel().catch(() => undefined);
    return res;
  }

  const id = (fileId: string) => encodeURIComponent(fileId);
  return {
    download: (fileId, signal) => call('GET', `/agent/files/${id(fileId)}`, {}, signal, true, timeoutMs * 10),
    create: async (req, signal) => void (await call('POST', '/agent/files', { json: req }, signal)),
    putChunk: async (fileId, index, bytes, signal) =>
      void (await call('PUT', `/agent/files/${id(fileId)}/chunks/${index}`, { bytes }, signal)),
    complete: async (fileId, signal) => void (await call('POST', `/agent/files/${id(fileId)}/complete`, {}, signal)),
  };
}
