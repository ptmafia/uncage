import { nextDemo } from '../../../../../lib/next-runtime.ts';

export async function DELETE(req: Request, { params }: { params: Promise<{ token: string }> }) {
  return (await nextDemo()).app.deletePush(req, (await params).token);
}
