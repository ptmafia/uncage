import { nextDemo } from '../../../../lib/next-runtime.ts';

export async function POST(req: Request) {
  return (await nextDemo()).app.registerPush(req);
}
