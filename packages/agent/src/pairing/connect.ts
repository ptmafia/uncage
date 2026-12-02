import { PairExchangeResponseSchema, manifestHash, type PairExchangeResponse } from '@uncage/protocol';
import { siteKey as siteKeyOf } from '../paths.js';
import { tokenAccount, type SecretStore } from '../secrets/index.js';
import { grantText, type ConfirmLocale, type GrantText, type GrantTextRuntime } from '../trust/confirm-text.js';
import type { ConfirmOutcome } from '../trust/confirm.js';
import type { GrantStore } from '../trust/grant-store.js';
import { registrableDomain, siteIdentity } from '../trust/identity.js';
import type { SandboxKind } from '../trust/types.js';
import { webUrl, type DiscoveredSite } from './discovery.js';
import { PairError } from './errors.js';
import { reportGrant, revokeOnHub } from './hub-api.js';
import { listSites, registerSite, removeSite } from './sites.js';

export { PairError, type PairErrorCode } from './errors.js';

export type ConnectOptions = {
  /** The site the user named (any page of it). */
  url: string;
  /** The agent's home directory (`~/.uncage`, `~/Uncage` live under it). */
  home: string;
  secrets: SecretStore;
  grants: GrantStore;
  /** Asks the user to accept the site's capabilities (usually `confirmGrant` with a picked mode). */
  confirm: (t: GrantText, hash: string) => Promise<ConfirmOutcome>;
  /** This machine's name and OS as the site will show them. */
  name: string;
  os: string;
  fetch?: typeof fetch;
  /** Registrable domains this computer connected to (look-alike check). Default: the registry's. */
  knownSites?: string[];
  /** The local runtimes, as the confirmation lists them. */
  runtimes: GrantTextRuntime[];
  sandbox: SandboxKind;
  /** Default `en`. */
  locale?: ConfirmLocale;
  /** Registers the site as the Local Mode site (`SiteEntry.local`: only `uncage serve` links it). */
  local?: boolean;
};

/**
 * `connected`: the grant is accepted and signed. `pending`: the machine is paired but its grant awaits
 * confirmation (`acceptSite`). `declined`: the user refused; the machine was revoked on the hub and
 * nothing is kept.
 */
export type ConnectResult = { status: 'connected' | 'pending' | 'declined'; siteKey: string; origin: string; machineId: string };

/**
 * Refuses (`already_bound`) when this computer already holds a token or a registry entry for the
 * site (spec §6.5: one account per site per machine). Returns the site key.
 */
export async function checkNotBound(o: Pick<ConnectOptions, 'url' | 'home' | 'secrets'>): Promise<string> {
  const origin = webUrl(o.url, 'The site address').origin;
  const key = siteKeyOf(origin);
  const registered = (await listSites(o.home)).some((s) => s.siteKey === key);
  if (registered || (await o.secrets.get(tokenAccount(key))) !== null) {
    throw new PairError(
      'already_bound',
      `This computer is already connected to ${origin}. To connect it with another account, run \`uncage sites revoke ${key}\` first.`,
    );
  }
  return key;
}

/**
 * The second half of every connect, after the hub answered the exchange with a machine token: checks
 * the answer, stores the token and the manifest (as pending), registers the site, asks the user, and
 * then signs the grant (`connected`), keeps it pending (`pending`) or undoes everything and revokes
 * the machine on the hub (`declined`).
 *
 * An answer for another origin, or whose manifest does not hash to its `manifestHash` (ledger X24),
 * is refused with `pair_rejected` and that machine is revoked on the hub. Any failure once the token
 * is stored (including a confirmation that throws) revokes the machine, forgets the site and rejects.
 */
export async function finishConnect(o: ConnectOptions, site: DiscoveredSite, body: unknown): Promise<ConnectResult> {
  const fetchFn = o.fetch ?? fetch;
  const parsed = PairExchangeResponseSchema.safeParse(body);
  if (!parsed.success) throw new PairError('pair_rejected', 'The hub answered the pairing with something that is not a machine token');
  const ex: PairExchangeResponse = parsed.data;
  // Revoke through the discovered hub URL only: never send the token where the answer points.
  const reject = async (why: string): Promise<never> => {
    await revokeOnHub(fetchFn, site.hubUrl, ex.token);
    throw new PairError('pair_rejected', why);
  };
  if (ex.origin !== site.origin) await reject(`The hub answered for ${ex.origin}, not ${site.origin}`);
  let hubOrigin: string | null;
  try {
    hubOrigin = new URL(ex.hubUrl).origin;
  } catch {
    hubOrigin = null;
  }
  if (hubOrigin !== site.origin) await reject(`The hub named another hub address (${ex.hubUrl.slice(0, 200)})`);
  if ((await manifestHash(ex.manifest)) !== ex.manifestHash) await reject('The capability manifest does not match its hash');

  const key = siteKeyOf(site.origin);
  const known = o.knownSites ?? (await listSites(o.home)).filter((s) => s.siteKey !== key).map((s) => registrableDomain(new URL(s.origin).hostname));
  const pending = { manifest: ex.manifest, manifestHash: ex.manifestHash };
  const result = (status: ConnectResult['status']): ConnectResult => ({ status, siteKey: key, origin: site.origin, machineId: ex.machineId });

  // Stored before asking: an interrupted confirmation leaves a pending site `acceptSite` can finish.
  // Any failure from here on undoes the pairing (revoked on the hub, forgotten here), so no live
  // machine or token strands (ledger "Ruling (final A3/B8, A5)").
  await o.secrets.set(tokenAccount(key), ex.token);
  try {
    await o.grants.setPending(key, pending);
    await registerSite(o.home, {
      siteKey: key,
      origin: site.origin,
      hubUrl: site.hubUrl,
      machineId: ex.machineId,
      connectedAt: new Date().toISOString(),
      ...(o.local === true && { local: true as const }),
    });

    const text = grantText(
      {
        identity: siteIdentity(o.url, known, new URL(site.hubUrl).pathname),
        manifest: ex.manifest,
        manifestHash: ex.manifestHash,
        runtimes: o.runtimes,
        sandbox: o.sandbox,
      },
      o.locale ?? 'en',
    );
    // A manifest no one may accept (ledger "Ruling (final A4)"): refused without asking (and undone below).
    if (text.refused !== undefined) throw new PairError('pair_rejected', text.refused);
    const outcome = await o.confirm(text, ex.manifestHash);
    const status = { version: ex.manifest.version, hash: ex.manifestHash };
    if (outcome === 'accepted') {
      await o.grants.save(key, { siteOrigin: site.origin, manifest: ex.manifest, manifestHash: ex.manifestHash, acceptedAt: new Date().toISOString() });
      // Only that manifest: a newer one stored during the confirmation keeps waiting (review A11).
      await o.grants.clearPending(key, ex.manifestHash);
      await reportGrant(fetchFn, site.hubUrl, ex.token, { state: 'accepted', ...status });
      return result('connected');
    }
    if (outcome === 'declined') {
      await revokeOnHub(fetchFn, site.hubUrl, ex.token);
      await removeSite({ home: o.home, siteKey: key, secrets: o.secrets, grants: o.grants });
      return result('declined');
    }
    await reportGrant(fetchFn, site.hubUrl, ex.token, { state: 'pending', ...status });
    return result('pending');
  } catch (e) {
    await revokeOnHub(fetchFn, site.hubUrl, ex.token);
    await removeSite({ home: o.home, siteKey: key, secrets: o.secrets, grants: o.grants }).catch(() => {});
    throw e;
  }
}
