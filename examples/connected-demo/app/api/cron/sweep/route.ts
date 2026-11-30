import { sweepRoute } from '../../../../lib/cron.ts';
import { nextDemo } from '../../../../lib/next-runtime.ts';

export function GET(req: Request) {
  return sweepRoute(req, process.env.CRON_SECRET, async () => {
    const demo = await nextDemo();
    const result = await demo.hub.sweep();
    await demo.pollPushReceipts();
    return result;
  });
}

export { GET as POST };
