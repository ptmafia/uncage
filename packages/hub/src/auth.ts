import type { HubStore, MachineRecord } from './store/types.js';

/** SHA-256 hex digest via Web Crypto. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Resolves `Authorization: Bearer <token>` to a live (non-revoked) machine, or null. */
export async function machineAuth(req: Request, store: HubStore): Promise<MachineRecord | null> {
  const header = req.headers.get('authorization');
  const m = header ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : null;
  if (!m) return null;
  const tokenHash = await hashToken(m[1]!);
  const machine = await store.tx((t) => t.findMachineByTokenHash(tokenHash));
  return machine && !machine.revokedAt ? machine : null;
}
