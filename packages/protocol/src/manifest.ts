import { z } from 'zod';
import { RUN_PERMISSIONS, type RunPermission } from './permission.js';
import { SKILL_NAME_PATTERN } from './runtime.js';

/** A site tool name: letters, digits and `_ . : -`, 1–128 characters (site tools have no other pattern). */
export const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV6_BRACKETED = /^\[[0-9a-f:.]{2,45}\]$/;

function validHostname(h: string): boolean {
  if (h.length > 253) return false;
  const labels = h.split('.');
  // An all-numeric last label is an (invalid) IP literal, never a name.
  return labels.every((l) => DNS_LABEL.test(l)) && !/^\d+$/.test(labels[labels.length - 1]!);
}

/**
 * A `network.allow` entry (ledger X3): a lowercase `host` or `*.suffix`, optionally `:port`. IP literals
 * (`127.0.0.1`, `[::1]`) are allowed as exact entries only. A portless entry means ports 443 and 80.
 */
export function isValidNetworkRule(rule: string): boolean {
  if (rule.length === 0 || rule.length > 260 || rule !== rule.toLowerCase()) return false;
  let host = rule;
  const portMatch = /^(.*?):(\d{1,5})$/.exec(rule);
  if (portMatch && !(rule.startsWith('[') && !portMatch[1]!.endsWith(']'))) {
    const port = Number(portMatch[2]);
    if (!/^[1-9]\d*$/.test(portMatch[2]!) || port > 65535) return false;
    host = portMatch[1]!;
  }
  if (host.startsWith('*.')) {
    const suffix = host.slice(2);
    return validHostname(suffix) && !IPV4.test(suffix);
  }
  if (IPV4.test(host) || IPV6_BRACKETED.test(host)) return true;
  return validHostname(host);
}

const NetworkRuleSchema = z.string().refine(isValidNetworkRule, { message: 'invalid network rule' });

/**
 * What a site declares it may do (spec §6.1). Loose (I5): unknown fields survive parsing and are hashed, so
 * never add `.default()` or rewrite fields: the hash is over the exact manifest the hub serves.
 */
export const CapabilityManifestSchema = z.looseObject({
  version: z.number().int().min(0),
  files: z.literal('workspace'),
  network: z.looseObject({ allow: z.array(NetworkRuleSchema).max(256) }),
  shell: z.enum(['none', 'workspace']),
  tools: z.array(z.string().regex(TOOL_NAME_PATTERN)).max(256),
  skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).max(256),
  runtimes: z.array(z.string().min(1).max(128)).max(64).optional(),
  maxPermission: z.enum(RUN_PERMISSIONS),
});
export type CapabilityManifest = {
  version: number;
  files: 'workspace';
  network: { allow: string[] };
  shell: 'none' | 'workspace';
  tools: string[];
  skills: string[];
  runtimes?: string[];
  maxPermission: RunPermission;
};

/** What a site gets when it declares nothing. */
export const DEFAULT_MANIFEST: CapabilityManifest = {
  version: 1,
  files: 'workspace',
  network: { allow: [] },
  shell: 'none',
  tools: [],
  skills: [],
  maxPermission: 'read',
};

/**
 * Deterministic JSON: object keys sorted (UTF-16 order), no whitespace, arrays in order, unknown fields
 * included, `undefined` object members dropped (as `JSON.stringify` does).
 */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') {
    const s = JSON.stringify(v);
    if (s === undefined) throw new TypeError('canonicalJson: value is not JSON');
    return s;
  }
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
  const o = v as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of Object.keys(o).sort()) {
    if (o[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(o[k])}`);
  }
  return `{${parts.join(',')}}`;
}

/** `sha256:<hex>` over the canonical JSON of the manifest. */
export async function manifestHash(m: CapabilityManifest): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(m)));
  let hex = '';
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, '0');
  return `sha256:${hex}`;
}

export const PERMISSION_RANK: Record<RunPermission, number> = { read: 0, write: 1, grant: 2 };

/** Whether permission `p` does not exceed `max`. */
export function permissionWithin(p: RunPermission, max: RunPermission): boolean {
  return PERMISSION_RANK[p] <= PERMISSION_RANK[max];
}
