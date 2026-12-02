import type { IncomingMessage } from 'node:http';

/**
 * The URL of a Node request: `http(s)://<host><url>`. The scheme comes from the socket alone
 * (`https` when it is TLS): behind a TLS-terminating proxy it reads `http`. The hub does not depend
 * on it (it checks origins against `publicUrl`); trusting `x-forwarded-proto` is the site's call.
 */
export function nodeRequestUrl(req: IncomingMessage, url = req.url ?? '/'): string {
  const tls = (req.socket as { encrypted?: boolean }).encrypted === true;
  return `${tls ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}${url}`;
}

/** Copies the headers of a Node request (repeated headers joined with `, `). */
export function nodeRequestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name.startsWith(':')) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}
