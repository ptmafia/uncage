import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { manifestHash } from '@uncage/protocol';
import { z } from 'zod';
import { writeFileAtomic } from '../fsutil.js';
import { agentDir, siteDir } from '../paths.js';
import { keychainToken, tokenAccount, type SecretStore } from '../secrets/index.js';
import type { SiteOptions } from '../site-link.js';
import { grantText, type ConfirmLocale, type GrantText, type GrantTextRuntime } from '../trust/confirm-text.js';
import type { ConfirmOutcome } from '../trust/confirm.js';
import type { GrantStore } from '../trust/grant-store.js';
import { registrableDomain, siteIdentity } from '../trust/identity.js';
import type { SandboxKind } from '../trust/types.js';
import { reportGrant, revokeOnHub } from './hub-api.js';

/**
 * A site this computer is connected to. `local`: the Local Mode site of `uncage serve`, which only
 * that command links (while it serves the port); the background agent never does.
 */
export type SiteEntry = { siteKey: string; origin: string; hubUrl: string; machineId: string; connectedAt: string; local?: true };

const SiteEntrySchema = z.object({
  siteKey: z.string().min(1),
  origin: z.string().min(1),
  hubUrl: z.string().min(1),
  machineId: z.string().min(1),
  connectedAt: z.string(),
  local: z.literal(true).optional(),
});
const RegistrySchema = z.object({ sites: z.array(z.looseObject(SiteEntrySchema.shape)) });

/** The site registry: `<home>/.uncage/sites.json` (0600). */
export function sitesFile(home: string): string {
  return join(agentDir(home), 'sites.json');
}

/** Writes to one registry file run one at a time (read-modify-write). */
const queues = new Map<string, Promise<unknown>>();
function serialized<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(file) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  queues.set(file, tail);
  void tail.then(() => {
    if (queues.get(file) === tail) queues.delete(file);
  });
  return next;
}

/** The connected sites (none when the registry does not exist). A registry that cannot be parsed rejects. */
export async function listSites(home: string): Promise<SiteEntry[]> {
  let raw: string;
  try {
    raw = await readFile(sitesFile(home), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const parsed = RegistrySchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`${sitesFile(home)} is not a valid site registry`);
  return parsed.data.sites.map((s) => ({
    siteKey: s.siteKey,
    origin: s.origin,
    hubUrl: s.hubUrl,
    machineId: s.machineId,
    connectedAt: s.connectedAt,
    ...(s.local === true && { local: true as const }),
  }));
}

const write = (home: string, sites: SiteEntry[]) => writeFileAtomic(sitesFile(home), `${JSON.stringify({ sites }, null, 2)}\n`);

/** Adds `entry`, replacing any entry with its `siteKey`. */
export function registerSite(home: string, entry: SiteEntry): Promise<void> {
  return serialized(sitesFile(home), async () => {
    const sites = (await listSites(home)).filter((s) => s.siteKey !== entry.siteKey);
    await write(home, [...sites, entry]);
  });
}

/** Marks the entry of `siteKey` as the Local Mode site (`SiteEntry.local`); no entry is fine. */
export function markSiteLocal(home: string, siteKey: string): Promise<void> {
  return serialized(sitesFile(home), async () => {
    const sites = await listSites(home);
    if (!sites.some((s) => s.siteKey === siteKey && s.local !== true)) return;
    await write(
      home,
      sites.map((s) => (s.siteKey === siteKey ? { ...s, local: true as const } : s)),
    );
  });
}

/** Removes the entry of `siteKey` (none is fine). */
export function unregisterSite(home: string, siteKey: string): Promise<void> {
  return serialized(sitesFile(home), async () => {
    const sites = await listSites(home);
    if (!sites.some((s) => s.siteKey === siteKey)) return;
    await write(
      home,
      sites.filter((s) => s.siteKey !== siteKey),
    );
  });
}

/** A site key usable as one path segment (what `siteKey()` produces). */
const SITE_KEY = /^(?!\.{1,2}$)[a-z0-9._-]{1,253}$/;

/**
 * Forgets a site on this computer (the local part of a revoke, also used when the hub revoked this
 * machine): its machine token, grant, pending manifest and registry entry, its agent state
 * (`~/.uncage/sites/<siteKey>`: command cursor, outbox, audit, run dirs) and its runtimes' state
 * (`~/.uncage/runtime-state/<siteKey>`: the isolated conversations), so a later pairing, possibly
 * with another account, inherits none of it (ledger "Ruling (final A2/B2)"). Its workspace
 * (`~/Uncage/<siteKey>`, the user's files) is kept.
 */
export async function removeSite(o: { home: string; siteKey: string; secrets: SecretStore; grants: GrantStore }): Promise<void> {
  if (!SITE_KEY.test(o.siteKey)) throw new Error(`${JSON.stringify(o.siteKey)} is not a site key`);
  await o.secrets.delete(tokenAccount(o.siteKey));
  await o.grants.remove(o.siteKey);
  await unregisterSite(o.home, o.siteKey);
  await rm(siteDir(o.home, o.siteKey), { recursive: true, force: true });
  await rm(join(agentDir(o.home), 'runtime-state', o.siteKey), { recursive: true, force: true });
}

/**
 * The agent's `sites` from the registry; each token is read from the secret store (cached,
 * `keychainToken`). Local Mode entries (`SiteEntry.local`) are left out unless named in
 * `localSites`: only `uncage serve`, while it serves that port, links its own local site, so a
 * process that takes the port after serve stops never gets this computer's token.
 */
export async function loadSiteOptions(home: string, secrets: SecretStore, o: { localSites?: readonly string[] } = {}): Promise<SiteOptions[]> {
  const local = new Set(o.localSites ?? []);
  return (await listSites(home))
    .filter((s) => s.local !== true || local.has(s.siteKey))
    .map((s) => ({ hubUrl: s.hubUrl, token: keychainToken(secrets, s.siteKey) }));
}

async function entryOf(home: string, siteKey: string): Promise<SiteEntry> {
  const entry = (await listSites(home)).find((s) => s.siteKey === siteKey);
  if (!entry) throw new Error(`This computer is not connected to ${siteKey}`);
  return entry;
}

export type AcceptSiteOptions = {
  home: string;
  siteKey: string;
  secrets: SecretStore;
  grants: GrantStore;
  /** Asks the user (usually `confirmGrant` with a picked mode). Without it only `acceptHash` can accept. */
  confirm?: (t: GrantText, hash: string) => Promise<ConfirmOutcome>;
  /** Accepts without asking when it is exactly the pending manifest's hash (`--accept-grant`). */
  acceptHash?: string;
  runtimes: GrantTextRuntime[];
  sandbox: SandboxKind;
  fetch?: typeof fetch;
  /** Default `en`. */
  locale?: ConfirmLocale;
};

/**
 * Accepts the manifest that awaits confirmation for a site (`uncage sites accept`, spec §6.3): shows
 * what it allows (lines that widen the accepted grant marked "New:") and, once accepted, signs it as
 * the site's grant, clears the pending manifest and tells the hub (`POST /agent/grant`, best-effort).
 * `pending` changes nothing, nor does `declined` of an upgrade: the old grant keeps deciding and the
 * manifest keeps waiting. `declined` of a site that never had an accepted grant disconnects it
 * (`revokeSite`: revoked on the hub, forgotten here), as at connect (ledger "Ruling (final A3/B8)").
 * With nothing pending, an accepted grant answers `accepted`; no grant at all rejects. A manifest
 * the confirmation refuses (`GrantText.refused`) rejects with its reason without asking, handled as
 * a decline.
 */
export async function acceptSite(o: AcceptSiteOptions): Promise<ConfirmOutcome> {
  const entry = await entryOf(o.home, o.siteKey);
  const [current, pending] = await Promise.all([o.grants.get(o.siteKey), o.grants.getPending(o.siteKey)]);
  if (!pending || pending.manifestHash === current?.manifestHash) {
    if (current) {
      if (pending) await o.grants.clearPending(o.siteKey, pending.manifestHash);
      return 'accepted';
    }
    throw new Error(`No capabilities await confirmation for ${o.siteKey}; connect it again`);
  }
  if ((await manifestHash(pending.manifest)) !== pending.manifestHash) {
    throw new Error(`The pending manifest of ${o.siteKey} does not match its hash; it was not accepted`);
  }
  const known = (await listSites(o.home)).map((s) => registrableDomain(new URL(s.origin).hostname));
  const text = grantText(
    {
      identity: siteIdentity(entry.origin, known, new URL(entry.hubUrl).pathname),
      manifest: pending.manifest,
      manifestHash: pending.manifestHash,
      runtimes: o.runtimes,
      sandbox: o.sandbox,
      ...(current && { previous: current.manifest }),
    },
    o.locale ?? 'en',
  );
  // A manifest no one may accept (ledger "Ruling (final A4)"): refused without asking, as a decline.
  if (text.refused !== undefined) {
    if (!current) await revokeSite({ home: o.home, siteKey: o.siteKey, secrets: o.secrets, grants: o.grants, ...(o.fetch && { fetch: o.fetch }) });
    throw new Error(text.refused);
  }
  let outcome: ConfirmOutcome;
  if (o.confirm) outcome = await o.confirm(text, pending.manifestHash);
  else outcome = o.acceptHash !== undefined && o.acceptHash === pending.manifestHash ? 'accepted' : 'pending';
  if (outcome === 'declined' && !current) {
    await revokeSite({ home: o.home, siteKey: o.siteKey, secrets: o.secrets, grants: o.grants, ...(o.fetch && { fetch: o.fetch }) });
    return 'declined';
  }
  if (outcome !== 'accepted') return outcome;
  await o.grants.save(o.siteKey, {
    siteOrigin: entry.origin,
    manifest: pending.manifest,
    manifestHash: pending.manifestHash,
    acceptedAt: new Date().toISOString(),
  });
  // Only that manifest: a newer one the link stored during the confirmation keeps waiting (review A11).
  await o.grants.clearPending(o.siteKey, pending.manifestHash);
  const token = await o.secrets.get(tokenAccount(o.siteKey)).catch(() => null);
  if (token !== null) {
    await reportGrant(o.fetch ?? fetch, entry.hubUrl, token, { state: 'accepted', version: pending.manifest.version, hash: pending.manifestHash });
  }
  return 'accepted';
}

/**
 * Disconnects this computer from a site (`uncage sites revoke`, spec §6.3): tells the hub to revoke
 * the machine (best-effort: an unreachable hub does not keep the site connected locally), then
 * forgets the site (`removeSite`: token, grant, pending manifest, registry entry, agent and runtime
 * state; workspace kept).
 */
export async function revokeSite(o: { home: string; siteKey: string; secrets: SecretStore; grants: GrantStore; fetch?: typeof fetch }): Promise<void> {
  const entry = (await listSites(o.home)).find((s) => s.siteKey === o.siteKey);
  const token = await o.secrets.get(tokenAccount(o.siteKey)).catch(() => null);
  if (entry && token !== null) await revokeOnHub(o.fetch ?? fetch, entry.hubUrl, token);
  await removeSite(o);
}
