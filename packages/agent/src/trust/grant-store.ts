import { randomBytes } from 'node:crypto';
import { link, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CapabilityManifestSchema, canonicalJson, manifestHash, type CapabilityManifest } from '@uncage/protocol';
import { z } from 'zod';
import type { AuditInput } from '../audit.js';
import { writeFileAtomic } from '../fsutil.js';
import { grantFile, grantsDir, siteKey as siteKeyOf } from '../paths.js';
import type { SigningKey } from './signing.js';

/** What the user accepted for a site on this computer (spec §6.2). */
export type Grant = { siteOrigin: string; manifest: CapabilityManifest; manifestHash: string; acceptedAt: string };

/** A manifest the hub served that the user has not accepted yet. It grants nothing. */
export type PendingManifest = { manifest: CapabilityManifest; manifestHash: string };

/** Why a grant file was not honoured (audit `grant.invalid` `detail.reason`). */
export type GrantInvalidReason = 'unreadable' | 'unparsable' | 'unknown_key' | 'bad_signature' | 'hash_mismatch' | 'site_mismatch';

const GrantSchema = z.object({
  siteOrigin: z.string().min(1),
  manifest: CapabilityManifestSchema,
  manifestHash: z.string(),
  acceptedAt: z.string(),
});

const GrantFileSchema = z.object({ grant: z.unknown(), keyId: z.string(), signature: z.string() });

const PendingSchema = z.object({ siteKey: z.string(), manifest: CapabilityManifestSchema, manifestHash: z.string() });

/** Site keys are `siteKey()` output; anything else could name a file outside the grants dir. */
const SITE_KEY = /^[a-z0-9._-]{1,253}$/;

function checkKey(siteKey: string): void {
  if (!SITE_KEY.test(siteKey) || siteKey === '.' || siteKey === '..') throw new Error(`invalid site key: ${JSON.stringify(siteKey)}`);
}

/** A cheap fingerprint of a file's current version (changes on every rewrite), or null when it is absent. */
export async function fileStamp(path: string): Promise<string | null> {
  try {
    const s = await stat(path, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Signed grants at `~/.uncage/grants/<siteKey>.json` (0600, dir 0700): `{ grant, keyId, signature }`,
 * the signature over `canonicalJson(grant)`. A grant that cannot be read, parsed or verified with this
 * machine's key, whose `manifestHash` is not its manifest's hash, or whose `siteOrigin` does not
 * map to the key it is stored under (`siteKey(siteOrigin)`), counts as no grant (`get` → null)
 * and is audited `grant.invalid`.
 *
 * A pending manifest is stored unsigned at `<siteKey>.pending.json` with its site key: it grants
 * nothing, and one naming another site key is ignored.
 */
export class GrantStore {
  private readonly home: string;
  private readonly key: SigningKey;
  private audit: ((siteKey: string, e: AuditInput) => void) | undefined;

  constructor(o: { home: string; key: SigningKey; audit?: (siteKey: string, e: AuditInput) => void }) {
    this.home = o.home;
    this.key = o.key;
    this.audit = o.audit;
  }

  /**
   * Where `grant.invalid` is audited when the constructor was given no `audit`: `createAgent` wires
   * each site's own audit log here (one writer per file, ledger X14). A callback already set stays.
   */
  wireAudit(audit: (siteKey: string, e: AuditInput) => void): void {
    this.audit ??= audit;
  }

  /** The grant file of a site. */
  grantPath(siteKey: string): string {
    checkKey(siteKey);
    return grantFile(this.home, siteKey);
  }

  /** The pending manifest file of a site. */
  pendingPath(siteKey: string): string {
    checkKey(siteKey);
    return join(grantsDir(this.home), `${siteKey}.pending.json`);
  }

  /** The site's verified grant, or null (none, or not honoured). */
  async get(siteKey: string): Promise<Grant | null> {
    const path = this.grantPath(siteKey);
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      return this.invalid(siteKey, 'unreadable');
    }
    let file: z.infer<typeof GrantFileSchema>;
    try {
      file = GrantFileSchema.parse(JSON.parse(raw));
    } catch {
      return this.invalid(siteKey, 'unparsable');
    }
    if (file.keyId !== this.key.keyId) return this.invalid(siteKey, 'unknown_key');
    let canonical: string;
    try {
      canonical = canonicalJson(file.grant);
    } catch {
      return this.invalid(siteKey, 'unparsable');
    }
    if (!this.key.verify(canonical, file.signature)) return this.invalid(siteKey, 'bad_signature');
    const parsed = GrantSchema.safeParse(file.grant);
    if (!parsed.success) return this.invalid(siteKey, 'unparsable');
    // The signed value is what is used, not the parsed copy (no field is added or rewritten).
    const grant = file.grant as Grant;
    // A validly signed grant copied to another site's file must not grant that site anything.
    let owner: string | null;
    try {
      owner = siteKeyOf(grant.siteOrigin);
    } catch {
      owner = null;
    }
    if (owner !== siteKey) return this.invalid(siteKey, 'site_mismatch');
    if ((await manifestHash(grant.manifest)) !== grant.manifestHash) return this.invalid(siteKey, 'hash_mismatch');
    return grant;
  }

  /** Sign and store the site's grant (replacing any). */
  async save(siteKey: string, g: Grant): Promise<void> {
    const path = this.grantPath(siteKey);
    const grant: Grant = { siteOrigin: g.siteOrigin, manifest: g.manifest, manifestHash: g.manifestHash, acceptedAt: g.acceptedAt };
    const signature = this.key.sign(canonicalJson(grant));
    await writeFileAtomic(path, `${JSON.stringify({ grant, keyId: this.key.keyId, signature }, null, 2)}\n`);
  }

  /** Delete the site's grant and pending manifest. */
  async remove(siteKey: string): Promise<void> {
    await rm(this.grantPath(siteKey), { force: true });
    await rm(this.pendingPath(siteKey), { force: true });
  }

  /** The manifest awaiting local confirmation, or null (none, or unreadable). */
  async getPending(siteKey: string): Promise<PendingManifest | null> {
    let raw: string;
    try {
      raw = await readFile(this.pendingPath(siteKey), 'utf8');
    } catch {
      return null;
    }
    try {
      const value: unknown = JSON.parse(raw);
      const parsed = PendingSchema.safeParse(value);
      // A pending manifest written for another site (a copied file) is never offered for acceptance.
      if (!parsed.success || parsed.data.siteKey !== siteKey) return null;
      const v = value as PendingManifest;
      return { manifest: v.manifest, manifestHash: v.manifestHash };
    } catch {
      return null;
    }
  }

  /** Store (or with null, clear) the manifest awaiting local confirmation. */
  async setPending(siteKey: string, p: PendingManifest | null): Promise<void> {
    const path = this.pendingPath(siteKey);
    if (p === null) {
      await rm(path, { force: true });
      return;
    }
    await writeFileAtomic(path, `${JSON.stringify({ siteKey, manifest: p.manifest, manifestHash: p.manifestHash }, null, 2)}\n`);
  }

  /**
   * Clears the pending manifest only while it is the one with `manifestHash` (review A11): a newer
   * manifest stored meanwhile (by the link, during a confirmation that can take minutes) survives the
   * acceptance of the older one. The file is moved aside and checked; one that is not `manifestHash`
   * is put back unless a newer one has already taken its place. Resolves whether it was cleared.
   */
  async clearPending(siteKey: string, manifestHash: string): Promise<boolean> {
    const path = this.pendingPath(siteKey);
    const aside = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.clear`;
    try {
      await rename(path, aside);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw e;
    }
    try {
      try {
        const v = JSON.parse(await readFile(aside, 'utf8')) as { manifestHash?: unknown };
        if (v.manifestHash === manifestHash) return true;
      } catch {
        // Unreadable: not the accepted one either; put back as it was.
      }
      // Another manifest: put it back, unless an even newer one was stored meanwhile (`link` never replaces).
      await link(aside, path).catch((e: unknown) => {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      });
      return false;
    } finally {
      await rm(aside, { force: true });
    }
  }

  private invalid(siteKey: string, reason: GrantInvalidReason): null {
    this.audit?.(siteKey, { action: 'grant.invalid', grantRef: null, decision: 'info', detail: { reason } });
    return null;
  }
}
