import { isIPv6 } from 'node:net';
import { isValidNetworkRule, type CapabilityManifest, type RuntimeMeta } from '@uncage/protocol';
import { parse as parseDomain } from 'tldts';

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A last label a URL parser would read as a number (`127.1`, `0x7f`, `2130706433`): never a name. */
const NUMERIC_LABEL = /^(?:0x[0-9a-f]*|\d+)$/;

/** Default ports a portless rule allows. */
const DEFAULT_PORTS: ReadonlySet<number> = new Set([443, 80]);

/** `[v6]` in its canonical form (`[0:0::1]` → `[::1]`), or null. */
function canonicalV6(inner: string): string | null {
  if (!isIPv6(inner)) return null;
  try {
    return new URL(`http://[${inner}]/`).hostname;
  } catch {
    return null;
  }
}

/**
 * A host as the matcher compares it: lowercase, one trailing dot removed, IPv6 bracketed and canonical.
 * Null for anything that is not a bare host: userinfo, a port, a path, an empty or malformed name,
 * or a dotted name a URL parser would read as an IPv4 number (`127.1`, `0x7f.0.0.1`).
 */
function normalizeHost(raw: string): { host: string; ip: boolean } | null {
  let h = raw.toLowerCase();
  if (h.endsWith('.') && !h.endsWith('..')) h = h.slice(0, -1);
  if (h.length === 0 || h.length > 253) return null;
  if (h.startsWith('[')) {
    if (!h.endsWith(']')) return null;
    const v6 = canonicalV6(h.slice(1, -1));
    return v6 ? { host: v6, ip: true } : null;
  }
  if (h.includes(':')) {
    // A bare IPv6 literal is accepted; `host:port` is not a host.
    const v6 = canonicalV6(h);
    return v6 ? { host: v6, ip: true } : null;
  }
  if (IPV4.test(h)) return { host: h, ip: true };
  const labels = h.split('.');
  if (!labels.every((l) => DNS_LABEL.test(l)) || NUMERIC_LABEL.test(labels[labels.length - 1]!)) return null;
  return { host: h, ip: false };
}

type Rule = { host: string; wildcard: boolean; port: number | undefined };

function parseRule(raw: string): Rule | null {
  const rule = raw.toLowerCase();
  if (!isValidNetworkRule(rule)) return null;
  const split = splitAuthority(rule);
  if (!split) return null;
  if (split.host.startsWith('*.')) {
    const suffix = normalizeHost(split.host.slice(2));
    if (!suffix || suffix.ip || publicSuffix(suffix.host)) return null;
    return { host: suffix.host, wildcard: true, port: split.port };
  }
  const exact = normalizeHost(split.host);
  return exact ? { host: exact.host, wildcard: false, port: split.port } : null;
}

/** Whether `name` is itself a public suffix (ICANN `com`, `co.uk`, or private `github.io`). */
function publicSuffix(name: string): boolean {
  const p = parseDomain(name, { allowPrivateDomains: true });
  return p.publicSuffix === name && (p.isIcann === true || p.isPrivate === true);
}

/**
 * Whether `rule` is a wildcard over a public suffix (`*.com`, `*.co.uk`, `*.github.io`, with or
 * without a port): every website under it, which no site may ask for (ledger "Ruling (final A4)").
 * The confirmation refuses a manifest holding one; `hostAllowed` ignores it.
 */
export function isPublicSuffixWildcard(rule: string): boolean {
  const split = splitAuthority(rule);
  if (!split?.host.startsWith('*.')) return false;
  const suffix = normalizeHost(split.host.slice(2));
  return suffix !== null && !suffix.ip && publicSuffix(suffix.host);
}

/**
 * Split an authority (`host`, `host:port`, `[v6]:port`) into its lowercased host and port. Null when it
 * carries userinfo, an empty or out-of-range port, or is otherwise not an authority.
 */
export function splitAuthority(authority: string): { host: string; port?: number } | null {
  const a = authority.toLowerCase();
  if (a.includes('@')) return null;
  const m = /^(\[[^\]]*\]|[^:[\]]+)(?::([^:]*))?$/.exec(a);
  if (!m) return null;
  const host = m[1]!;
  if (m[2] === undefined) return { host };
  if (!/^[1-9]\d{0,4}$/.test(m[2])) return null;
  const port = Number(m[2]);
  return port <= 65535 ? { host, port } : null;
}

/**
 * Whether `host` is allowed by `rules` (`network.allow` syntax, ledger X3). Pure, shared by the guard
 * and the egress proxy.
 *
 * - `host` must be a bare host: lowercased, one trailing dot stripped; userinfo, a port or a path in
 *   it means no match.
 * - `name` rules match exactly; `*.suffix` rules match strict subdomains only (not `suffix` itself).
 *   A wildcard over a public suffix (`*.com`, `isPublicSuffixWildcard`) is ignored.
 * - IP literals match only an exact IP rule, never a wildcard. Numeric forms a URL parser would turn
 *   into an IPv4 address (`127.1`, `2130706433`, `0x7f.0.0.1`) never match.
 * - With `port`: a portless rule allows 443 and 80, a `host:port` rule exactly its port. Without
 *   `port` (the caller does not know it), only the host is compared.
 *
 * Invalid rules are ignored.
 */
export function hostAllowed(host: string, rules: readonly string[], port?: number): boolean {
  if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65535)) return false;
  const n = normalizeHost(host);
  if (!n) return false;
  for (const raw of rules) {
    const r = parseRule(raw);
    if (!r) continue;
    if (port !== undefined && (r.port === undefined ? !DEFAULT_PORTS.has(port) : r.port !== port)) continue;
    if (r.wildcard ? !n.ip && n.host.endsWith(`.${r.host}`) : n.host === r.host) return true;
  }
  return false;
}

/** The scheme default port, for the schemes the network rules speak about. */
export const DEFAULT_PORT: Readonly<Record<string, number>> = { 'http:': 80, 'https:': 443, 'ws:': 80, 'wss:': 443 };

/**
 * The effective network allowlist of a site's run (ledger X4): the site origin as `host:port` (the
 * scheme's default port when it names none), the manifest's `network.allow`, then the runtime's model
 * hosts. Duplicates are dropped; an origin that is not an http(s) URL adds nothing.
 */
export function effectiveAllow(o: { origin: string | undefined; manifest: Pick<CapabilityManifest, 'network'>; meta?: Pick<RuntimeMeta, 'modelHosts'> }): string[] {
  const out: string[] = [];
  if (o.origin !== undefined) {
    try {
      const u = new URL(o.origin);
      const port = u.port ? Number(u.port) : DEFAULT_PORT[u.protocol];
      const host = u.hostname.endsWith('.') ? u.hostname.slice(0, -1) : u.hostname;
      if (port !== undefined && host) out.push(`${host}:${port}`);
    } catch {
      /* not a URL: no origin rule */
    }
  }
  out.push(...o.manifest.network.allow, ...(o.meta?.modelHosts ?? []));
  return [...new Set(out)];
}
