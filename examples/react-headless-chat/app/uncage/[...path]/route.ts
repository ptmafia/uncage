/**
 * The hub proxy: the browser calls `/uncage/*` on this app's own origin, and this route forwards the
 * call to the Uncage hub (`UNCAGE_URL`, default `uncage serve`'s `http://127.0.0.1:7357/uncage`)
 * with `Authorization: Bearer ${UNCAGE_TOKEN}`. The token stays on the server; the browser never
 * sees it. Event streams (SSE) and uploads pass straight through.
 *
 * In your own app, replace the token with your sign-in: a hub you run yourself reads the signed-in
 * user from your session in `getUser` (see the @uncage/hub docs), and no proxy is needed.
 */
import { appPort, localGuard } from '../local-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UNCAGE_URL = (process.env.UNCAGE_URL ?? 'http://127.0.0.1:7357/uncage').replace(/\/+$/, '');
/** Request headers the hub needs; everything else (cookies, the browser's Origin) stays here. */
const REQUEST_HEADERS = ['accept', 'content-type', 'last-event-id', 'x-uncage-upload'];
const RESPONSE_HEADERS = ['content-type', 'cache-control', 'content-disposition', 'retry-after', 'x-content-type-options'];

async function proxy(req: Request, { params }: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const token = process.env.UNCAGE_TOKEN;
  if (!token) {
    return Response.json({ code: 'unauthorized', message: 'Set UNCAGE_TOKEN: run `uncage serve --print-token`, then `UNCAGE_TOKEN=… pnpm dev`.' }, { status: 500 });
  }
  // This route adds the token: only this app, as served on this computer, may call it.
  const refused = localGuard({ host: req.headers.get('host'), origin: req.headers.get('origin') }, appPort());
  if (refused) return Response.json({ code: refused.code, message: refused.message }, { status: refused.status });
  const { path } = await params;
  const target = `${UNCAGE_URL}/${path.map(encodeURIComponent).join('/')}${new URL(req.url).search}`;
  const headers = new Headers({ authorization: `Bearer ${token}` });
  for (const name of REQUEST_HEADERS) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  let res: Response;
  try {
    res = await fetch(target, {
      method: req.method,
      headers,
      redirect: 'manual',
      signal: req.signal,
      ...(hasBody && { body: req.body, duplex: 'half' }),
    } as RequestInit);
  } catch {
    return Response.json({ code: 'hub_unreachable', message: `The Uncage hub at ${UNCAGE_URL} did not answer. Is \`uncage serve\` running?` }, { status: 502 });
  }
  const out = new Headers();
  for (const name of RESPONSE_HEADERS) {
    const value = res.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return new Response(res.body, { status: res.status, headers: out });
}

export { proxy as GET, proxy as POST, proxy as PATCH, proxy as DELETE };
