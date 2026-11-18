import { isIP } from 'node:net';
import { PERMISSION_RANK, type CapabilityManifest, type RunPermission, type RuntimeMeta } from '@uncage/protocol';
import { siteKey } from '../paths.js';
import { isBlockedAddress, isLocalName } from '../proxy/proxy.js';
import { isPublicSuffixWildcard, splitAuthority } from './hosts.js';
import type { IdentityWarning, SiteIdentity } from './identity.js';
import type { SandboxKind } from './types.js';

export type ConfirmLocale = 'en' | 'zh' | 'ja';

/** A local runtime as the confirmation lists it. */
export type GrantTextRuntime = { meta: RuntimeMeta; isolation: 'isolated' | 'shared'; available: boolean; reason?: string };

export type GrantTextInput = {
  identity: SiteIdentity;
  manifest: CapabilityManifest;
  manifestHash: string;
  /** Every local runtime; the ones the manifest's `runtimes` leaves out are not listed. */
  runtimes: GrantTextRuntime[];
  sandbox: SandboxKind;
  /** The accepted manifest an upgrade replaces: lines that widen it are marked "New:". */
  previous?: CapabilityManifest;
};

/**
 * What a grant confirmation shows (spec §6.2), the same in the dialog and the terminal: `warnings`
 * first, then one plain-language `lines` entry per capability. `domain` is what the terminal asks
 * the user to type (the site's host as the URL parser shows it, punycode for IDN).
 */
export type GrantText = {
  title: string;
  lines: string[];
  warnings: string[];
  domain: string;
  /**
   * Set when the manifest cannot be accepted at all, with the reason to show (a wildcard over a
   * public suffix, ledger "Ruling (final A4)"): nobody is asked, the confirmation declines.
   */
  refused?: string;
};

type Copy = {
  title(domain: string, upgrade: boolean): string;
  files(folder: string, readOnly: boolean): string;
  shell(allowed: boolean): string;
  network(hosts: string[]): string;
  local(hosts: string[]): string;
  localWarning(hosts: string[]): string;
  publicSuffix(rule: string, suffix: string): string;
  tools(names: string[]): string;
  skills(names: string[]): string;
  modelHosts(runtime: string, hosts: string[]): string;
  unavailable(runtime: string, reason: string | undefined): string;
  permission(p: RunPermission): string;
  newItem(line: string): string;
  identity(w: IdentityWarning, i: SiteIdentity): string;
  weak: string;
  landlock: string;
  shared(runtime: string): string;
};

const PERMISSION_EN: Record<RunPermission, string> = {
  read: 'read (look at files, change nothing)',
  write: 'write (change files in its folder)',
  grant: 'grant (do everything above without asking each time)',
};

const EN: Copy = {
  title: (d, upgrade) => (upgrade ? `Allow ${d} to use more of this computer?` : `Allow ${d} to use this computer?`),
  files: (folder, readOnly) =>
    readOnly ? `This site can read only its own folder ${folder}` : `This site can read and write only its own folder ${folder}`,
  shell: (allowed) => (allowed ? 'Run commands in that folder' : 'Cannot run commands'),
  network: (hosts) => `Reach these websites: ${hosts.join(', ')}`,
  local: (hosts) => `Reach services on this computer or your local network: ${hosts.join(', ')}`,
  localWarning: (hosts) =>
    `Warning: this site's AI can reach services on this computer or your local network (${hosts.join(', ')}), such as databases, routers or other programs' local interfaces. Allow this only if you expect it.`,
  publicSuffix: (rule, suffix) => `This site asks to reach every website ending in .${suffix} (${rule}). Uncage does not allow that; the site must list its domains.`,
  tools: (names) => `Use site tools: ${names.join(', ')}`,
  skills: (names) => `Use site skills: ${names.join(', ')}`,
  modelHosts: (rt, hosts) => `${rt} talks to its model service: ${hosts.join(', ')}`,
  unavailable: (rt, reason) => `${rt} is not available here${reason ? `: ${reason}` : ''}`,
  permission: (p) => `Highest permission: ${PERMISSION_EN[p]}`,
  newItem: (line) => `New: ${line}`,
  identity: (w, i) =>
    ({
      idn: `Warning: the address uses international characters (${i.displayHost}). Make sure it is the site you expect.`,
      ip: `Warning: this site is a bare IP address (${i.displayHost}), not a domain name.`,
      path: `This link points to a specific page on ${i.registrableDomain}: ${i.url}. Only continue if you started this from that site.`,
      first_time: `This computer has never connected to ${i.registrableDomain} before.`,
      lookalike: `Warning: ${i.registrableDomain} looks like ${i.lookalikeOf ?? 'a site'}, which you already connected. It may be an imitation.`,
    })[w],
  weak: "Isolation on this computer is weaker: the site's AI can read files outside its folder.",
  landlock:
    "Network isolation on this computer is partial: the site's AI can send UDP to any server, and reach any server on its web proxy's TCP port.",
  shared: (rt) => `${rt} keeps one conversation history shared with your other sites on this computer.`,
};

/** zh and ja show the English copy until phase 7 translates them. */
const COPY: Record<ConfirmLocale, Copy> = { en: EN, zh: EN, ja: EN };

const hostOf = (origin: string): string => new URL(origin).host;

/**
 * Characters that could change what the user sees instead of being seen: C0/C1 controls (incl. ESC,
 * CR, LF, TAB), DEL, format characters (`Cf`: bidi overrides and isolates, zero-width characters)
 * and the line/paragraph separators.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** The longest site-supplied name shown before it is cut with an ellipsis. */
export const MAX_SHOWN_NAME = 64;

/**
 * `s` safe to print in a terminal or a dialog: every unsafe character (`UNSAFE`) becomes U+FFFD, so
 * a site cannot move the cursor, recolour, add lines or reorder text in its own confirmation.
 */
export function safeText(s: string): string {
  return s.replace(UNSAFE, '\uFFFD');
}

/** A site-supplied name: made safe, cut at `MAX_SHOWN_NAME` characters, quoted unless it is plain. */
export function shownName(s: string): string {
  const chars = [...safeText(s)];
  const cut = chars.length > MAX_SHOWN_NAME ? `${chars.slice(0, MAX_SHOWN_NAME - 1).join('')}…` : chars.join('');
  return /^[A-Za-z0-9._:@/*[\]-]+$/.test(cut) ? cut : JSON.stringify(cut);
}
/**
 * Whether a `network.allow` rule reaches this computer or the local network (review A4): `localhost`
 * and `*.localhost`, a loopback, private, link-local or otherwise non-public IP literal, or a name
 * without an ICANN public suffix (`router.lan`, `nas`), which the proxy lets resolve locally.
 */
export function isLocalRule(rule: string): boolean {
  const host = splitAuthority(rule)?.host;
  if (!host) return false;
  const bare = host.startsWith('[') ? host.slice(1, -1) : host.startsWith('*.') ? host.slice(2) : host;
  if (isIP(bare) !== 0) return isBlockedAddress(bare);
  return isLocalName(bare);
}

const added = (now: readonly string[], before: readonly string[] | undefined): boolean =>
  before !== undefined && now.some((x) => !before.includes(x));

/**
 * The plain-language grant confirmation: what the site may do on this computer, one line per
 * capability (files, commands, websites, services on this computer or the local network, site tools,
 * site skills, each runtime's model hosts listed apart from the site's own, highest permission), and
 * warnings (identity, local-network reach, weaker isolation, runtimes whose conversation history is
 * shared across sites). With `previous`, each line that widens it is prefixed "New:". A wildcard
 * over a public suffix sets `refused`.
 */
export function grantText(i: GrantTextInput, locale: ConfirmLocale): GrantText {
  const c = COPY[locale];
  const m = i.manifest;
  const p = i.previous;
  let widened = false;
  const mark = (line: string, wider: boolean): string => {
    if (!wider) return line;
    widened = true;
    return c.newItem(line);
  };
  const readOnly = m.maxPermission === 'read';
  const allowed = (id: string, man: CapabilityManifest) => man.runtimes === undefined || man.runtimes.includes(id);
  const runtimes = i.runtimes.filter((r) => allowed(r.meta.id, m));

  const lines: string[] = [];
  lines.push(mark(c.files(`~/Uncage/${siteKey(i.identity.origin)}`, readOnly), p !== undefined && p.maxPermission === 'read' && !readOnly));
  lines.push(mark(c.shell(m.shell === 'workspace'), p !== undefined && p.shell !== 'workspace' && m.shell === 'workspace'));
  const remote = m.network.allow.filter((r) => !isLocalRule(r));
  const local = m.network.allow.filter(isLocalRule);
  const prevAllow = p?.network.allow;
  lines.push(mark(c.network([hostOf(i.identity.origin), ...remote.map(shownName)]), added(remote, prevAllow)));
  if (local.length > 0) lines.push(mark(c.local(local.map(shownName)), added(local, prevAllow)));
  if (m.tools.length > 0) lines.push(mark(c.tools(m.tools.map(shownName)), added(m.tools, p?.tools)));
  if (m.skills.length > 0) lines.push(mark(c.skills(m.skills.map(shownName)), added(m.skills, p?.skills)));
  for (const r of runtimes) {
    if (!r.available) lines.push(c.unavailable(r.meta.displayName, r.reason));
    else if (r.meta.modelHosts.length > 0) {
      lines.push(mark(c.modelHosts(r.meta.displayName, r.meta.modelHosts), p !== undefined && !allowed(r.meta.id, p)));
    }
  }
  lines.push(mark(c.permission(m.maxPermission), p !== undefined && PERMISSION_RANK[m.maxPermission] > PERMISSION_RANK[p.maxPermission]));

  const warnings = i.identity.warnings.map((w) => c.identity(w, i.identity));
  if (local.length > 0) warnings.push(c.localWarning(local.map(shownName)));
  if (i.sandbox === 'weak') warnings.push(c.weak);
  if (i.sandbox === 'landlock') warnings.push(c.landlock);
  for (const r of runtimes) if (r.available && r.isolation === 'shared') warnings.push(c.shared(r.meta.displayName));

  // Belt and braces: whatever else reached a line (URL, runtime names, reasons) is made safe too.
  const domain = safeText(i.identity.displayHost);
  const wide = m.network.allow.find(isPublicSuffixWildcard);
  const refused = wide !== undefined ? safeText(c.publicSuffix(shownName(wide), splitAuthority(wide)!.host.slice(2))) : undefined;
  return { title: safeText(c.title(domain, widened)), lines: lines.map(safeText), warnings: warnings.map(safeText), domain, ...(refused !== undefined && { refused }) };
}
