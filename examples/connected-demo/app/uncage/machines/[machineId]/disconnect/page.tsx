import { requireUser } from '../../../../../lib/session.ts';
import { Computers } from '../../../../chat.tsx';

export default async function DisconnectPage({ params }: { params: Promise<{ machineId: string }> }) {
  const { machineId } = await params;
  await requireUser(`/uncage/machines/${encodeURIComponent(machineId)}/disconnect`);
  return <Computers highlight={machineId} />;
}
