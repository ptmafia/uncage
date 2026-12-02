import type { ErrorBody } from '@uncage/protocol';
import type { HubStore, MachineRecord } from './store/types.js';

/** SHA-256 hex digest via Web Crypto. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The token of an `Authorization: Bearer <token>` header, or null. */
export function bearerToken(req: Request): string | null {
  const header = req.headers.get('authorization');
  const m = header ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : null;
  return m ? m[1]! : null;
}

/** Resolves `Authorization: Bearer <token>` to a live (non-revoked) machine, or null. */
export async function machineAuth(req: Request, store: HubStore): Promise<MachineRecord | null> {
  return machineByToken(bearerToken(req), store);
}

/** Resolves a machine token to a live (non-revoked) machine, or null. */
export async function machineByToken(token: string | null, store: HubStore): Promise<MachineRecord | null> {
  const r = await resolveMachineToken(token, store);
  return 'machine' in r ? r.machine : null;
}

/** 401 body for a missing or unknown machine token. */
export const UNAUTHORIZED: ErrorBody = { code: 'unauthorized', message: 'Missing or invalid machine token' };
/**
 * 401 body for the token of a revoked machine (ledger X10): only this code tells the agent to drop
 * its grant and token for the site; a plain `unauthorized` keeps them.
 */
export const MACHINE_REVOKED: ErrorBody = { code: 'machine_revoked', message: 'This computer was disconnected from the site' };

/** A machine token resolved: the live machine, or the 401 body to refuse it with. */
export type MachineAuth = { machine: MachineRecord } | { refused: ErrorBody };

/** Resolves a machine token: the live machine, `machine_revoked` for a revoked one, else `unauthorized`. */
export async function resolveMachineToken(token: string | null, store: HubStore): Promise<MachineAuth> {
  if (!token) return { refused: UNAUTHORIZED };
  const tokenHash = await hashToken(token);
  const machine = await store.tx((t) => t.findMachineByTokenHash(tokenHash));
  if (!machine) return { refused: UNAUTHORIZED };
  return machine.revokedAt ? { refused: MACHINE_REVOKED } : { machine };
}
