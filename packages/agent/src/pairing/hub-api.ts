import type { GrantStatus } from '@uncage/protocol';
import { hubErrorBody, tryJson } from '../transport/types.js';
import { hubText, PAIR_ERROR_CODES, PairError, type PairErrorCode } from './errors.js';

type CallOptions = { method: 'GET' | 'POST'; body?: unknown; token?: string; signal?: AbortSignal };

/**
 * Calls a hub route and returns its JSON body (null for 204). A hub error whose code is a pairing
 * code rejects as `PairError`; any other failure as an `Error` naming the status. The hub's text is
 * made safe for a terminal and cut (`hubText`).
 */
export async function hubCall(fetchFn: typeof fetch, url: string, o: CallOptions): Promise<unknown> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
  const res = await fetchFn(url, {
    method: o.method,
    headers,
    redirect: 'error',
    ...(o.body !== undefined && { body: JSON.stringify(o.body) }),
    ...(o.signal && { signal: o.signal }),
  });
  const text = await res.text();
  const json = text ? tryJson(text) : null;
  if (res.ok) return json;
  const err = hubErrorBody(json);
  if (err && PAIR_ERROR_CODES.has(err.code)) throw new PairError(err.code as PairErrorCode, err.message);
  throw new Error(`${o.method} ${new URL(url).pathname}: HTTP ${res.status}${err ? ` ${hubText(err.code, 64)}: ${hubText(err.message)}` : ''}`);
}

/** Tells the hub what this machine holds for the site (`POST /agent/grant`, display only); failures are ignored. */
export async function reportGrant(fetchFn: typeof fetch, hubUrl: string, token: string, status: GrantStatus): Promise<void> {
  await hubCall(fetchFn, `${hubUrl}/agent/grant`, { method: 'POST', token, body: status }).catch(() => {});
}

/** Revokes this machine on the hub (`POST /agent/revoke`); best-effort, failures are ignored. */
export async function revokeOnHub(fetchFn: typeof fetch, hubUrl: string, token: string): Promise<void> {
  await hubCall(fetchFn, `${hubUrl}/agent/revoke`, { method: 'POST', token }).catch(() => {});
}
