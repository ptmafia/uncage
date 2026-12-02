import { isPublicDemo } from '../../../lib/config.ts';
import { requireUser } from '../../../lib/session.ts';
import { Pair } from '../../chat.tsx';

export default async function PairingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const search = await searchParams;
  const get = (key: string) => typeof search[key] === 'string' ? search[key] : undefined;
  const params = { challenge: get('challenge'), callback: get('callback'), state: get('state') };
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, value);
  const path = `/uncage/pair?${query}`;
  await requireUser(path);
  return <Pair params={params} switchAccountHref={isPublicDemo() ? undefined : `/login?next=${encodeURIComponent(path)}`} />;
}
