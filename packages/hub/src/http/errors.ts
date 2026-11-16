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

/** Parses a JSON request body; a body that is not JSON is a 400. */
export async function readJson(req: Request): Promise<unknown> {
  try {
    return (await req.json()) as unknown;
  } catch {
    throw new HubHttpError(400, { code: 'invalid_request', message: 'Request body is not valid JSON' });
  }
}
