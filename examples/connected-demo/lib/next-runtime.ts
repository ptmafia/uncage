import { after } from 'next/server';
import { CLIENT_IP_HEADER } from './config.ts';
import { getDemo } from './hub-registry.ts';

/** When Next.js runs without server.ts, keep the hub's background work alive after the response. */
export const nextDemo = () => getDemo((work) => after(async () => { await work; }));

export async function hubRoute(req: Request): Promise<Response> {
  const { hub } = await nextDemo();
  const headers = new Headers(req.headers);
  const ipHeader = process.env.CLIENT_IP_HEADER;
  const ip = ipHeader ? req.headers.get(ipHeader)?.split(',').at(-1)?.trim() : null;
  headers.delete(CLIENT_IP_HEADER);
  if (ip) headers.set(CLIENT_IP_HEADER, ip);
  // Next's Request can come from a different realm than the global Request constructor.
  const init: RequestInit & { duplex: 'half' } = { method: req.method, headers, body: req.body, signal: req.signal, duplex: 'half' };
  return await hub.handle(new Request(req.url, init)) ?? new Response(null, { status: 404 });
}
