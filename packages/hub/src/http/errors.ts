import type { ErrorBody } from '@uncage/protocol';

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export function errorResponse(status: number, body: ErrorBody): Response {
  return jsonResponse(status, body);
}

/** Thrown inside a handler (or a transaction it runs) to answer with `status` and `body`. */
export class HubHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: ErrorBody,
  ) {
    super(body.message);
    this.name = 'HubHttpError';
  }
}

const tooLarge = (maxBytes: number) =>
  new HubHttpError(413, { code: 'invalid_request', message: `Request body exceeds ${maxBytes} bytes` });

/**
 * Reads a request body as bytes, counting as it streams. Over `maxBytes` (by `Content-Length` when
 * present, always by the bytes actually read) it stops reading and throws `tooLargeError()`.
 */
export async function readBytes(req: Request, maxBytes: number, tooLargeError: () => HubHttpError = () => tooLarge(maxBytes)): Promise<Uint8Array> {
  const declared = Number(req.headers.get('content-length'));
  if (req.headers.has('content-length') && declared > maxBytes) {
    await req.body?.cancel().catch(() => undefined);
    throw tooLargeError();
  }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLargeError();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return all;
}

/**
 * Parses a JSON request body; a body that is not JSON is a 400. With `maxBytes`, a larger body is a
 * 413, judged by `Content-Length` when present and always by the bytes actually read.
 */
export async function readJson(req: Request, maxBytes?: number): Promise<unknown> {
  const text = maxBytes === undefined || !req.body ? await req.text() : new TextDecoder().decode(await readBytes(req, maxBytes));
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HubHttpError(400, { code: 'invalid_request', message: 'Request body is not valid JSON' });
  }
}
