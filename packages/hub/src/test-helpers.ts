import { hashToken } from './auth.js';
import type { HubStore, MachineRecord } from './store/types.js';

/** Test-only: inserts a machine whose token is `token`. Not exported from the package entry. */
export async function insertMachineWithToken(
  store: HubStore,
  token: string,
  m: Omit<MachineRecord, 'tokenHash'>,
): Promise<void> {
  const tokenHash = await hashToken(token);
  await store.tx((t) => t.insertMachine({ ...m, tokenHash }));
}
