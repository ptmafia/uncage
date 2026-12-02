import { z } from 'zod';
import { CapabilityManifestSchema, type CapabilityManifest } from './manifest.js';

export const TICKET_WARNING = 'Do not send this command to anyone, including support.';
export const TICKET_TTL_MS = 600_000;
export const PAIR_CODE_TTL_MS = 120_000;

const GRANT_STATES: readonly string[] = ['none', 'pending', 'accepted'];

/**
 * What the agent has accepted for a site: `none`, a grant awaiting confirmation, or an accepted
 * manifest. A state this side does not know (from a newer peer) parses as `unknown` (I5: record and
 * ignore, never reject the message); `unknown` is never sent.
 */
export const GrantStatusSchema = z.looseObject({
  state: z.string().transform((s): GrantStatus['state'] => (GRANT_STATES.includes(s) ? (s as GrantStatus['state']) : 'unknown')),
  version: z.number().int().nullable(),
  hash: z.string().nullable(),
});
export type GrantStatus = { state: 'none' | 'pending' | 'accepted' | 'unknown'; version: number | null; hash: string | null };

/** `GET /.well-known/uncage`. */
export const SiteDiscoverySchema = z.looseObject({ hub: z.string(), pairPage: z.string() });
export type SiteDiscovery = { hub: string; pairPage: string };

/** `GET /api/pair?challenge&callback&state` 200 body. */
export const PairInfoResponseSchema = z.looseObject({
  origin: z.string(),
  manifest: CapabilityManifestSchema,
  manifestHash: z.string(),
  /** The signed-in user the pairing would attach the computer to (phase 5); absent from an older hub. */
  account: z.looseObject({ id: z.string(), label: z.string().optional().catch(undefined) }).optional().catch(undefined),
});
export type PairInfoResponse = {
  origin: string;
  manifest: CapabilityManifest;
  manifestHash: string;
  account?: { id: string; label?: string };
};

/** `GET /api/site` 200 body: the site's origin and manifest outside pairing (the composer caps tiers by `maxPermission`). */
export const SiteInfoResponseSchema = z.looseObject({
  origin: z.string(),
  manifest: CapabilityManifestSchema,
  manifestHash: z.string(),
});
export type SiteInfoResponse = { origin: string; manifest: CapabilityManifest; manifestHash: string };

export const PairApproveRequestSchema = z.looseObject({ challenge: z.string(), callback: z.string(), state: z.string() });
export type PairApproveRequest = { challenge: string; callback: string; state: string };
export const PairApproveResponseSchema = z.looseObject({ redirect: z.string() });
export type PairApproveResponse = { redirect: string };

export const PairExchangeRequestSchema = z.looseObject({
  code: z.string(),
  verifier: z.string(),
  name: z.string(),
  os: z.string(),
});
export type PairExchangeRequest = { code: string; verifier: string; name: string; os: string };

export const TicketExchangeRequestSchema = z.looseObject({ ticket: z.string(), name: z.string(), os: z.string() });
export type TicketExchangeRequest = { ticket: string; name: string; os: string };

/** Answer of both exchanges. */
export const PairExchangeResponseSchema = z.looseObject({
  machineId: z.string(),
  token: z.string(),
  origin: z.string(),
  hubUrl: z.string(),
  manifest: CapabilityManifestSchema,
  manifestHash: z.string(),
});
export type PairExchangeResponse = {
  machineId: string;
  token: string;
  origin: string;
  hubUrl: string;
  manifest: CapabilityManifest;
  manifestHash: string;
};

export const TicketIssueResponseSchema = z.looseObject({
  ticket: z.string(),
  issuedAt: z.string().optional(),
  expiresAt: z.string(),
  command: z.string(),
  warning: z.string(),
});
export type TicketIssueResponse = { ticket: string; issuedAt?: string; expiresAt: string; command: string; warning: string };

/** True only for `http://127.0.0.1:<1024-65535>/cb` with no userinfo, query or fragment. */
export function isLoopbackCallback(url: string): boolean {
  const m = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/cb$/.exec(url);
  if (!m) return false;
  const port = Number(m[1]);
  if (m[1]!.length > 1 && m[1]!.startsWith('0')) return false;
  return port >= 1024 && port <= 65535;
}
