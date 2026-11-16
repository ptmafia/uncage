import { hashToken, type HubStore, type MachineRecord } from '@uncage/hub';

/** Test helper (pairing arrives in phase 4): stores `m` and returns the bearer token that authenticates it. */
export async function issueMachineToken(store: HubStore, m: Omit<MachineRecord, 'tokenHash'>): Promise<string> {
  const token = `tok_${crypto.randomUUID().replace(/-/g, '')}`;
  const tokenHash = await hashToken(token);
  await store.tx((t) => t.insertMachine({ ...m, tokenHash }));
  return token;
}
