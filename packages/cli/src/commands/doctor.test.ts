import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILE_STORE_WARNING, GrantStore, loadSigningKey, openSecretStore, sitesFile, type SecretExec } from '@uncage/agent';
import { manifestHash, type CapabilityManifest } from '@uncage/protocol';
import { fakeRuntime, fakeRuntimeSource } from '@uncage/testkit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureIo } from '../test-site.js';
import { doctorCommand, runDoctor, type DoctorDeps } from './doctor.js';

let home: string;
beforeEach(async () => {
  home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-doc-')));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const FILE_ENV = () => ({ UNCAGE_HOME: home, UNCAGE_TEST: '1', UNCAGE_SECRET_STORE: 'file', PATH: process.env.PATH ?? '' });
const offline: typeof fetch = async () => new Response(null, { status: 404 });

const deps = (o: Partial<DoctorDeps> = {}): DoctorDeps => ({
  env: FILE_ENV(),
  sources: () => [fakeRuntimeSource(fakeRuntime({ id: 'fake' }))],
  serviceUnit: async () => null,
  fetch: offline,
  ...o,
});

async function run(args: string[], o: Partial<DoctorDeps> = {}) {
  const io = captureIo();
  const code = await doctorCommand(deps(o)).run(args, io);
  return { code, out: io.stdout.join('\n') };
}

const line = (out: string, name: string) => out.split('\n').find((l) => new RegExp(`^(ok|warn|fail)\\s+${name}\\s`).test(l));

const bwrapWorks = (() => {
  if (process.platform !== 'linux') return false;
  try {
    execFileSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
})();

describe('uncage doctor', () => {
  it('doctor reports a failing store as fail and exits 1', async () => {
    // A keychain that exists but does not answer (locked, prompt dismissed): never the file store.
    const calls: string[][] = [];
    const secretExec: SecretExec = async (file, args) => {
      calls.push([file, ...args]);
      return { code: 36, stdout: '', stderr: 'security: SecKeychainCopyDefault: User interaction is not allowed.' };
    };
    // A connected site: it cannot be checked, but nothing tells the user to revoke it (unlocking is enough).
    await mkdir(join(home, '.uncage'), { recursive: true });
    await writeFile(sitesFile(home), JSON.stringify({ sites: [{ siteKey: 'a.test', origin: 'https://a.test', hubUrl: 'https://a.test/uncage', machineId: 'm', connectedAt: 'x' }] }));
    const r = await run([], { env: { UNCAGE_HOME: home }, platform: 'darwin', secretExec });
    expect(r.code).toBe(1);
    expect(line(r.out, 'secret store')).toMatch(/^fail\s+secret store\s+The OS secret store \(macOS Keychain\) is present but is not usable: .*User interaction is not allowed/);
    expect(r.out).not.toMatch(/present but.*present but/);
    expect(r.out).toContain('next: unlock it (or answer its prompt), then run: uncage doctor');
    expect(line(r.out, 'site a.test')).toMatch(/^warn\s+site a\.test\s+.*permissions not checked: the secret store did not answer/);
    expect(r.out).not.toContain('revoke');
    expect(r.out.split('\n').filter((l) => l.startsWith('fail'))).toHaveLength(1);
    expect(r.out).toMatch(/1 check failed\.$/);
    // Only reads: the probe, never a write (`-i` / add-generic-password) or a delete.
    expect(calls.every((c) => c[1] === 'default-keychain' || c[1] === 'find-generic-password')).toBe(true);
  });

  it('doctor warns on the file store', async () => {
    const r = await run([]);
    expect(r.code).toBe(0);
    expect(line(r.out, 'secret store')).toBe(`warn  secret store  ${FILE_STORE_WARNING} (no grant signing key yet (created when the first site is connected))`);
    expect(line(r.out, 'node')).toMatch(/^ok\s+node\s+v\d+/);
    expect(line(r.out, 'versions')).toMatch(/^ok\s+versions\s+@uncage\/cli \S+ \(protocol .*\), @uncage\/agent \S+$/);
    expect(line(r.out, 'runtime fake')).toMatch(/^ok\s+runtime fake\s+Fake runtime 0\.0\.0-fake$/);
    expect(line(r.out, 'agent')).toMatch(/^ok\s+agent\s+not running$/);
    // Doctor only reads: the home is still empty.
    expect(await readdir(home)).toEqual([]);
    // Nothing was written to the store.
    expect(await (await openSecretStore({ home, prefer: 'file' })).get('grant-signing-key')).toBeNull();

    // An old Node fails.
    const old = await run([], { nodeVersion: 'v20.11.0' });
    expect(old.code).toBe(1);
    expect(line(old.out, 'node')).toMatch(/^fail\s+node\s+v20\.11\.0 is too old/);
  });

  it('reports each site: reachable, accepted, pending, invalid signature', async () => {
    const secrets = await openSecretStore({ home, prefer: 'file' });
    const grants = new GrantStore({ home, key: await loadSigningKey(secrets) });
    const manifest: CapabilityManifest = { version: 1, files: 'workspace', network: { allow: ['api.a.test'] }, shell: 'none', tools: [], skills: [], maxPermission: 'write' };
    const hash = await manifestHash(manifest);
    const sites = ['a.test', 'b.test', 'c.test'].map((k) => ({ siteKey: k, origin: `https://${k}`, hubUrl: `https://${k}/uncage`, machineId: 'm', connectedAt: 'x' }));
    await mkdir(join(home, '.uncage'), { recursive: true });
    await writeFile(sitesFile(home), JSON.stringify({ sites }));
    for (const s of sites) await grants.save(s.siteKey, { siteOrigin: s.origin, manifest, manifestHash: hash, acceptedAt: '2026-11-25T00:00:00.000Z' });
    const v2 = { ...manifest, version: 2 };
    await grants.setPending('b.test', { manifest: v2, manifestHash: await manifestHash(v2), });
    // c.test's grant is tampered with: its signature no longer matches.
    const cFile = grants.grantPath('c.test');
    const raw = JSON.parse(await readFile(cFile, 'utf8')) as { grant: { manifest: CapabilityManifest } };
    raw.grant.manifest.shell = 'any' as never;
    await writeFile(cFile, JSON.stringify(raw));

    const fetchFn: typeof fetch = async (url) => (String(url).startsWith('https://a.test/') ? new Response('{}', { status: 200 }) : Promise.reject(new Error('getaddrinfo ENOTFOUND')));
    const r = await run(['--sandbox'], { fetch: fetchFn });
    expect(r.code).toBe(1);
    expect(line(r.out, 'site a.test')).toMatch(/^ok\s+site a\.test\s+reachable; permissions accepted$/);
    expect(line(r.out, 'site b.test')).toMatch(/^warn\s+site b\.test\s+not reachable \(getaddrinfo ENOTFOUND\); new permissions are pending$/);
    expect(line(r.out, 'site c.test')).toMatch(/^fail\s+site c\.test\s+.*its permissions are not honoured: its signature is invalid$/);
    // The rules of a connected site include its grant's hosts.
    expect(r.out).toContain('Sandbox rules for a.test, runtime fake');
    expect(r.out).toMatch(/network: .*\n\s+a\.test:443\n\s+api\.a\.test/);
  });

  it.runIf(process.platform === 'darwin')('doctor --sandbox prints the workspace as read-write and ~/.ssh as denied', async () => {
    const r = await run(['--sandbox']);
    expect(r.code).toBe(0);
    expect(line(r.out, 'sandbox')).toMatch(/^ok\s+sandbox\s+seatbelt \(macOS Seatbelt/);
    const rules = r.out.slice(r.out.indexOf('Sandbox rules for an example site (example.com'));
    const section = (name: string) => rules.slice(rules.indexOf(`  ${name}`)).split('\n').slice(1).filter((l, i, a) => a.slice(0, i + 1).every((x) => x.startsWith('    '))).map((l) => l.trim());
    expect(section('read-write:')).toContain(join(home, 'Uncage', 'example.com'));
    expect(section('denied')).toContain(join(home, '.ssh'));
    expect(section('denied')).toContain(join(home, 'Library', 'Keychains'));
    expect(section('read-write:')).not.toContain(join(home, '.ssh'));
    expect(rules).toContain("network: only through the run's egress proxy on 127.0.0.1");

    const json = JSON.parse((await run(['--sandbox', '--json'])).out) as Awaited<ReturnType<typeof runDoctor>>;
    expect(json.sandbox?.[0]).toMatchObject({ site: 'example.com', example: true, kind: 'seatbelt', network: { allow: ['example.com:443'] } });
  });

  it.runIf(bwrapWorks)('doctor --sandbox prints the workspace as read-write and ~/.ssh as denied (bubblewrap)', async () => {
    const r = await run(['--sandbox', '--json']);
    const json = JSON.parse(r.out) as Awaited<ReturnType<typeof runDoctor>>;
    expect(json.sandbox?.[0]?.kind).toBe('bwrap');
    expect(json.sandbox?.[0]?.readWrite).toContain(join(home, 'Uncage', 'example.com'));
    expect(json.sandbox?.[0]?.denied).toContain(join(home, '.ssh'));
  });
});
