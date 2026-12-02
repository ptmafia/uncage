import { timingSafeEqual } from 'node:crypto';
import type { SweepResult } from '@uncage/hub';

export async function sweepRoute(req: Request, secret: string | undefined, sweep: () => Promise<SweepResult>): Promise<Response> {
  if (!secret) return new Response(null, { status: 404 });
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(req.headers.get('authorization') ?? '');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return new Response(null, { status: 401 });
  return Response.json(await sweep(), { headers: { 'cache-control': 'no-store' } });
}
