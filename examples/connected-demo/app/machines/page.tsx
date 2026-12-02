import { requireUser } from '../../lib/session.ts';
import { Computers } from '../chat.tsx';

export default async function MachinesPage() {
  await requireUser('/machines');
  return <Computers />;
}
