import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MANIFEST, manifestHash, type CapabilityManifest } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import type { AuditInput } from '../audit.js';
import { grantFile, grantsDir } from '../paths.js';
import { fileSecretStore } from '../secrets/file.js';
import type { SecretStore } from '../secrets/index.js';
import { GrantStore, type Grant } from './grant-store.js';
import { SIGNING_KEY_ACCOUNT, loadSigningKey } from './signing.js';

const posix = process.platform !== 'win32';

/** An in-memory store that enforces the single-line rule like the real ones. */
function memoryStore(): SecretStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    kind: 'file',
    warning: null,
    values,
    get: async (a) => values.get(a) ?? null,
    set: async (a, v) => {
      if (!/^[\x20-\x7e]{1,1024}$/.test(v)) throw new Error('not single-line printable ASCII');
      values.set(a, v);
    },
    delete: async (a) => void values.delete(a),
  };
}

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'uncage-grants-'));
  const key = await loadSigningKey(fileSecretStore(home));
  const audits: { siteKey: string; e: AuditInput }[] = [];
  const store = new GrantStore({ home, key, audit: (siteKey, e) => audits.push({ siteKey, e }) });
  return { home, key, store, audits };
}

async function grantOf(manifest: CapabilityManifest = { ...DEFAULT_MANIFEST, maxPermission: 'write' }): Promise<Grant> {
  return { siteOrigin: 'https://shop.example', manifest, manifestHash: await manifestHash(manifest), acceptedAt: '2026-11-18T00:00:00.000Z' };
}

describe('signing key', () => {
  it('is stored once as single-line base64 DER and reused', async () => {
    const secrets = memoryStore();
    const a = await loadSigningKey(secrets);
    const stored = secrets.values.get(SIGNING_KEY_ACCOUNT);
    expect(stored).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const b = await loadSigningKey(secrets);
    expect(b.keyId).toBe(a.keyId);
    expect(a.keyId).toMatch(/^[0-9a-f]{16}$/);
    const sig = a.sign('hello');
    expect(b.verify('hello', sig)).toBe(true);
    expect(b.verify('hellO', sig)).toBe(false);
    expect(b.verify('hello', 'not a signature')).toBe(false);
  });

  it('refuses an unreadable stored key instead of silently replacing it', async () => {
    const secrets = memoryStore();
    secrets.values.set(SIGNING_KEY_ACCOUNT, 'AAAA');
    await expect(loadSigningKey(secrets)).rejects.toThrow(/grant-signing-key/);
    expect(secrets.values.get(SIGNING_KEY_ACCOUNT)).toBe('AAAA');
  });
});

describe('GrantStore', () => {
  it('save then get round-trips', async () => {
    const { store, audits } = await setup();
    const g = await grantOf();
    expect(await store.get('shop.example')).toBeNull();
    await store.save('shop.example', g);
    expect(await store.get('shop.example')).toEqual(g);
    expect(audits).toEqual([]);
    await store.remove('shop.example');
    expect(await store.get('shop.example')).toBeNull();
  });

  it('a tampered grant file is not honoured', async () => {
    const { home, store, audits } = await setup();
    await store.save('shop.example', await grantOf({ ...DEFAULT_MANIFEST, maxPermission: 'read' }));
    const file = grantFile(home, 'shop.example');
    const onDisk = JSON.parse(await readFile(file, 'utf8')) as { grant: Grant };
    onDisk.grant.manifest.maxPermission = 'grant';
    await writeFile(file, JSON.stringify(onDisk));
    expect(await store.get('shop.example')).toBeNull();
    expect(audits).toEqual([
      { siteKey: 'shop.example', e: { action: 'grant.invalid', grantRef: null, decision: 'info', detail: { reason: 'bad_signature' } } },
    ]);

    await writeFile(file, '{not json');
    expect(await store.get('shop.example')).toBeNull();
    expect(audits.at(-1)?.e.detail).toEqual({ reason: 'unparsable' });
  });

  it('a grant signed by another key is not honoured', async () => {
    const { home, store, audits } = await setup();
    const other = new GrantStore({ home, key: await loadSigningKey(memoryStore()) });
    await other.save('shop.example', await grantOf());
    expect(await other.get('shop.example')).not.toBeNull();
    expect(await store.get('shop.example')).toBeNull();
    expect(audits.map((a) => a.e.detail)).toEqual([{ reason: 'unknown_key' }]);
  });

  it('a signed grant copied to another site key is not honoured; neither is a copied pending manifest', async () => {
    const { home, store, audits } = await setup();
    await store.save('shop.example', await grantOf());
    const m = await grantOf({ ...DEFAULT_MANIFEST, version: 2 });
    await store.setPending('shop.example', { manifest: m.manifest, manifestHash: m.manifestHash });
    await writeFile(grantFile(home, 'other.example'), await readFile(grantFile(home, 'shop.example'), 'utf8'));
    await writeFile(join(grantsDir(home), 'other.example.pending.json'), await readFile(join(grantsDir(home), 'shop.example.pending.json'), 'utf8'));
    expect(await store.get('other.example')).toBeNull();
    expect(audits).toEqual([
      { siteKey: 'other.example', e: { action: 'grant.invalid', grantRef: null, decision: 'info', detail: { reason: 'site_mismatch' } } },
    ]);
    expect(await store.getPending('other.example')).toBeNull();
    expect(await store.get('shop.example')).not.toBeNull();
    expect(await store.getPending('shop.example')).not.toBeNull();
  });

  it('a validly signed grant whose hash does not match its manifest is not honoured', async () => {
    const { store, audits } = await setup();
    await store.save('shop.example', { ...(await grantOf()), manifestHash: 'sha256:00' });
    expect(await store.get('shop.example')).toBeNull();
    expect(audits.map((a) => a.e.detail)).toEqual([{ reason: 'hash_mismatch' }]);
  });

  it.skipIf(!posix)('grant files are 0600', async () => {
    const { home, store } = await setup();
    await store.save('shop.example', await grantOf());
    const m = await grantOf({ ...DEFAULT_MANIFEST, version: 2 });
    await store.setPending('shop.example', { manifest: m.manifest, manifestHash: m.manifestHash });
    expect((await stat(grantFile(home, 'shop.example'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(grantsDir(home), 'shop.example.pending.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(grantsDir(home))).mode & 0o777).toBe(0o700);
  });

  it('pending manifests round-trip, are cleared by null and by remove', async () => {
    const { store } = await setup();
    const m = await grantOf({ ...DEFAULT_MANIFEST, version: 2 });
    const p = { manifest: m.manifest, manifestHash: m.manifestHash };
    expect(await store.getPending('shop.example')).toBeNull();
    await store.setPending('shop.example', p);
    expect(await store.getPending('shop.example')).toEqual(p);
    await store.setPending('shop.example', null);
    expect(await store.getPending('shop.example')).toBeNull();
    await store.setPending('shop.example', p);
    await store.remove('shop.example');
    expect(await store.getPending('shop.example')).toBeNull();
  });

  it('refuses site keys that could leave the grants directory', async () => {
    const { store } = await setup();
    await expect(store.save('../x', await grantOf())).rejects.toThrow(/site key/);
    await expect(store.get('a/b')).rejects.toThrow(/site key/);
  });
});
