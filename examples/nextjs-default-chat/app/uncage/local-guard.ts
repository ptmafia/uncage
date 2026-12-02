/**
 * Who may use the hub proxy. The proxy adds the Uncage token to every call, so it answers only this
 * app as served on this computer:
 * - the `Host` header must be exactly `127.0.0.1:<port>` or `localhost:<port>` (else 421): a page
 *   on another name that resolves here (DNS rebinding) or a request from the network is refused;
 * - an `Origin`, when the browser sends one, must be `http://127.0.0.1:<port>` or
 *   `http://localhost:<port>` (else 403): other sites and other local ports are refused.
 *
 * `port` is the port this app listens on (`PORT`, default 3000). The `dev` and `start` scripts also
 * bind 127.0.0.1 only.
 */
export function localGuard(headers: { host: string | null; origin: string | null }, port: string): { status: 421 | 403; code: string; message: string } | null {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (headers.host === null || !hosts.includes(headers.host.toLowerCase())) {
    return {
      status: 421,
      code: 'wrong_host',
      message: `This app only answers as http://127.0.0.1:${port} or http://localhost:${port}. On another port, set PORT to it.`,
    };
  }
  if (headers.origin !== null && !hosts.some((h) => headers.origin === `http://${h}`)) {
    return { status: 403, code: 'unauthorized', message: 'Cross-origin request refused' };
  }
  return null;
}

/** The port this app listens on: `PORT` (what `next dev` / `next start` use), else 3000. */
export const appPort = (): string => process.env.PORT ?? '3000';
