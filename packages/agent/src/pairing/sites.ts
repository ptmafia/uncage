import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from '../fsutil.js';
import { agentDir } from '../paths.js';
import { tokenAccount, type SecretStore } from '../secrets/index.js';
import type { GrantStore } from '../trust/grant-store.js';

/** A site this computer is connected to. */
export type SiteEntry = { siteKey: string; origin: string; hubUrl: string; machineId: string; connectedAt: string };

const SiteEntrySchema = z.object({
  siteKey: z.string().min(1),
  origin: z.string().min(1),
  hubUrl: z.string().min(1),
  machineId: z.string().min(1),
  connectedAt: z.string(),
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
  return parsed.data.sites.map((s) => ({ siteKey: s.siteKey, origin: s.origin, hubUrl: s.hubUrl, machineId: s.machineId, connectedAt: s.connectedAt }));
}

const write = (home: string, sites: SiteEntry[]) => writeFileAtomic(sitesFile(home), `${JSON.stringify({ sites }, null, 2)}\n`);

/** Adds `entry`, replacing any entry with its `siteKey`. */
export function registerSite(home: string, entry: SiteEntry): Promise<void> {
  return serialized(sitesFile(home), async () => {
    const sites = (await listSites(home)).filter((s) => s.siteKey !== entry.siteKey);
    await write(home, [...sites, entry]);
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

/**
 * Forgets a site on this computer (the local part of a revoke, also used when the hub revoked this
 * machine): its machine token, grant, pending manifest and registry entry. Its workspace
 * (`~/Uncage/<siteKey>`) is kept.
 */
export async function removeSite(o: { home: string; siteKey: string; secrets: SecretStore; grants: GrantStore }): Promise<void> {
  await o.secrets.delete(tokenAccount(o.siteKey));
  await o.grants.remove(o.siteKey);
  await unregisterSite(o.home, o.siteKey);
}
