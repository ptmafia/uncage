import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { secretsDir } from '../paths.js';
import { keychainToken, openSecretStore, type SecretExec, type SecretStore } from './index.js';

const tmp = () => mkdtemp(join(tmpdir(), 'uncage-secrets-'));

interface Call {
  file: string;
  args: string[];
  stdin: string;
}

/**
 * A fake OS secret store behind `SecretExec`: understands the exact commands each backend sends
 * and keeps the items in a map, so the tests check the wire protocol, not just "something ran".
 */
function fakeOs(platform: 'darwin' | 'linux' | 'win32', o: { available?: boolean } = {}) {
  const items = new Map<string, string>();
  const calls: Call[] = [];
  const run: SecretExec = async (file, args, stdin) => {
    calls.push({ file, args, stdin });
    if (o.available === false) {
      if (platform === 'linux') return { code: 1, stdout: '', stderr: 'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY' };
      throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
    }
    if (platform === 'darwin') return darwin(args, stdin);
    if (platform === 'linux') return linux(args, stdin);
    return win32(stdin);
  };
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  const darwin = (args: string[], stdin: string) => {
    if (args[0] === 'default-keychain') return ok('    "/Users/x/Library/Keychains/login.keychain-db"\n');
    const flag = (a: string[], f: string) => a[a.indexOf(f) + 1]!;
    if (args[0] === '-i') {
      const m = /^add-generic-password -U -s "([^"]+)" -a "([^"]+)" -X "([0-9a-f]+)"\n$/.exec(stdin);
      if (!m) return { code: 1, stdout: '', stderr: `bad stdin ${stdin}` };
      items.set(`${m[1]}|${m[2]}`, Buffer.from(m[3]!, 'hex').toString('utf8'));
      return ok();
    }
    const key = `${flag(args, '-s')}|${flag(args, '-a')}`;
    if (args[0] === 'find-generic-password') {
      const v = items.get(key);
      return v === undefined ? { code: 44, stdout: '', stderr: 'could not be found' } : ok(`${v}\n`);
    }
    if (args[0] === 'delete-generic-password') {
      return items.delete(key) ? ok() : { code: 44, stdout: '', stderr: 'could not be found' };
    }
    return { code: 1, stdout: '', stderr: 'unknown' };
  };
  const linux = (args: string[], stdin: string) => {
    const attr = (k: string) => args[args.indexOf(k) + 1]!;
    const key = `${attr('service')}|${attr('account')}`;
    if (args[0] === 'store') {
      items.set(key, stdin);
      return ok();
    }
    if (args[0] === 'lookup') {
      const v = items.get(key);
      return v === undefined ? { code: 1, stdout: '', stderr: '' } : ok(v);
    }
    if (args[0] === 'clear') {
      items.delete(key);
      return ok();
    }
    return { code: 1, stdout: '', stderr: 'unknown' };
  };
  const win32 = (stdin: string) => {
    const [op, target, b64] = stdin.trim().split(' ');
    if (op === 'get') {
      const v = items.get(target!);
      return v === undefined ? { code: 2, stdout: '', stderr: '' } : ok(Buffer.from(v, 'utf8').toString('base64'));
    }
    if (op === 'set') {
      items.set(target!, Buffer.from(b64!, 'base64').toString('utf8'));
      return ok();
    }
    if (op === 'delete') {
      items.delete(target!);
      return ok();
    }
    return { code: 1, stdout: '', stderr: 'unknown' };
  };
  return { run, calls, items };
}

const dbusEnv = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };
const SECRET = 'tok_S3cr3t-"value"\\with spaces$`x';

describe('secret store', () => {
  for (const [platform, kind] of [
    ['darwin', 'keychain'],
    ['linux', 'secret-service'],
    ['win32', 'credential-manager'],
  ] as const) {
    it(`secret writes never put the secret on argv (${platform})`, async () => {
      const os = fakeOs(platform);
      const store = await openSecretStore({ home: await tmp(), platform, run: os.run, env: dbusEnv });
      expect(store.kind).toBe(kind);
      expect(store.warning).toBeNull();
      await store.set('token:example.com', SECRET);
      expect(await store.get('token:example.com')).toBe(SECRET);
      await store.delete('token:example.com');
      expect(await store.get('token:example.com')).toBeNull();

      const encodings = [SECRET, Buffer.from(SECRET).toString('hex'), Buffer.from(SECRET).toString('base64')];
      for (const c of os.calls) {
        for (const a of [c.file, ...c.args]) for (const e of encodings) expect(a).not.toContain(e);
      }
      // the value did travel, on stdin, in the backend's encoding
      const writes = os.calls.filter((c) => c.stdin.length > 0);
      const expected = { darwin: encodings[1], linux: encodings[0], win32: encodings[2] }[platform]!;
      expect(writes.some((c) => c.stdin.includes(expected))).toBe(true);
    });
  }

  it('get on a missing account returns null', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const store = await openSecretStore({ home: await tmp(), platform, run: fakeOs(platform).run, env: dbusEnv });
      expect(await store.get('token:nowhere.test')).toBeNull();
      await store.delete('token:nowhere.test'); // deleting a missing item is not an error
    }
    const file = await openSecretStore({ home: await tmp(), prefer: 'file' });
    expect(await file.get('token:nowhere.test')).toBeNull();
    await file.delete('token:nowhere.test');
  });

  it('a failing OS store call is an error, not a missing secret', async () => {
    const run: SecretExec = async (_f, args) =>
      args[0] === 'default-keychain'
        ? { code: 0, stdout: '', stderr: '' }
        : { code: 36, stdout: '', stderr: 'User interaction is not allowed.' };
    const store = await openSecretStore({ home: await tmp(), platform: 'darwin', run });
    await expect(store.get('token:a.test')).rejects.toThrow(/User interaction is not allowed/);
    await expect(store.set('token:a.test', 'v')).rejects.toThrow(/exit 36/);
  });

  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    it(`falls back to the file store with a warning when the OS store is unavailable (${platform})`, async () => {
      const home = await tmp();
      const os = fakeOs(platform, { available: false });
      const store = await openSecretStore({ home, platform, run: os.run, env: dbusEnv });
      expect(store.kind).toBe('file');
      expect(store.warning).toBe(
        'No OS keychain available; secrets are stored in a 0600 file under ~/.uncage/secrets.',
      );
      expect(os.calls).toHaveLength(1); // probed once
      await store.set('token:a.test', 'v1');
      expect(await store.get('token:a.test')).toBe('v1');
      expect(os.calls).toHaveLength(1);
    });
  }

  it('linux without a reachable D-Bus session uses the file store without spawning secret-tool', async () => {
    const os = fakeOs('linux');
    const store = await openSecretStore({ home: await tmp(), platform: 'linux', run: os.run, env: {} });
    expect(store.kind).toBe('file');
    expect(os.calls).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')('file store is 0600 in a 0700 dir', async () => {
    const home = await tmp();
    const store = await openSecretStore({ home, prefer: 'file' });
    await store.set('token:a.test', 'first');
    await store.set('token:a.test', 'second');
    const dir = secretsDir(home);
    expect(dir).toBe(join(home, '.uncage', 'secrets'));
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    const files = await readdir(dir);
    expect(files).toHaveLength(1); // atomic write leaves no temp file
    expect(files[0]).toMatch(/^[0-9a-f]{64}$/); // sha256(account): the account name is not on disk
    expect((await stat(join(dir, files[0]!))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(dir, files[0]!), 'utf8')).toBe('second');
    expect(await store.get('token:a.test')).toBe('second');
    await store.delete('token:a.test');
    expect(await readdir(dir)).toHaveLength(0);
  });

  it('refuses values that are not single-line printable ASCII and odd account names', async () => {
    const stores: SecretStore[] = [await openSecretStore({ home: await tmp(), prefer: 'file' })];
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      stores.push(await openSecretStore({ home: await tmp(), platform, run: fakeOs(platform).run, env: dbusEnv }));
    }
    for (const s of stores) {
      await expect(s.set('grant-signing-key', '-----BEGIN PRIVATE KEY-----\nMC4C\n')).rejects.toThrow(/single-line/);
      await expect(s.set('grant-signing-key', 'tab\there')).rejects.toThrow(/single-line/);
      await expect(s.set('grant-signing-key', 'héllo')).rejects.toThrow(/single-line/);
      await expect(s.set('grant-signing-key', '')).rejects.toThrow(/single-line/);
      await expect(s.set('grant-signing-key', 'x'.repeat(1025))).rejects.toThrow(/1024/);
      await expect(s.set('token:a" -w "x', 'v')).rejects.toThrow(/account/);
      await expect(s.get('a b')).rejects.toThrow(/account/);
      // Never read as an option by the store's command (review A16).
      for (const bad of ['-x', '.hidden', ':a', '-w']) await expect(s.get(bad)).rejects.toThrow(/account/);
    }
  });

  it('a value read back that is not single-line printable ASCII is an error (review A16)', async () => {
    const multi = 'line1\nline2';
    const os = {
      darwin: async () => ({ code: 0, stdout: `${multi}\n`, stderr: '' }),
      linux: async () => ({ code: 0, stdout: `${multi}\n`, stderr: '' }),
      win32: async () => ({ code: 0, stdout: Buffer.from(multi).toString('base64'), stderr: '' }),
    } satisfies Record<string, SecretExec>;
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const s = await openSecretStore({ home: await tmp(), platform, run: os[platform], env: dbusEnv });
      await expect(s.get('token:site.test'), platform).rejects.toThrow(/not single-line/);
    }
    const home = await tmp();
    const file = await openSecretStore({ home, prefer: 'file' });
    await file.set('token:site.test', 'ok');
    const [name] = await readdir(secretsDir(home));
    await writeFile(join(secretsDir(home), name!), multi);
    await expect(file.get('token:site.test')).rejects.toThrow(/not single-line/);
  });
});

describe('OS store probe: absent vs failing', () => {
  const enoent = () => Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' });
  const timeout = () => new Error('x timed out after 10000 ms');
  const absent: [string, NodeJS.Platform, SecretExec][] = [
    ['darwin: security binary missing', 'darwin', async () => Promise.reject(enoent())],
    [
      'darwin: no default keychain',
      'darwin',
      async () => ({ code: 50, stdout: '', stderr: 'security: SecKeychainCopyDefault: A default keychain could not be found.' }),
    ],
    ['linux: secret-tool missing', 'linux', async () => Promise.reject(enoent())],
    [
      'linux: no Secret Service on the bus',
      'linux',
      async () => ({
        code: 1,
        stdout: '',
        stderr: 'secret-tool: The name org.freedesktop.secrets was not provided by any .service files',
      }),
    ],
    [
      'linux: D-Bus autolaunch refused',
      'linux',
      async () => ({ code: 1, stdout: '', stderr: 'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY' }),
    ],
    ['win32: PowerShell missing', 'win32', async () => Promise.reject(enoent())],
  ];
  for (const [name, platform, run] of absent) {
    it(`absent store falls back to the file store with a warning (${name})`, async () => {
      const store = await openSecretStore({ home: await tmp(), platform, run, env: dbusEnv });
      expect(store.kind).toBe('file');
      expect(store.warning).toMatch(/No OS keychain available/);
    });
  }

  const failing: [string, NodeJS.Platform, SecretExec][] = [
    ['darwin: timeout', 'darwin', async () => Promise.reject(timeout())],
    [
      'darwin: interaction not allowed',
      'darwin',
      async () => ({ code: 36, stdout: '', stderr: 'User interaction is not allowed.' }),
    ],
    ['linux: timeout (locked keyring prompt)', 'linux', async () => Promise.reject(timeout())],
    [
      'linux: unlock prompt dismissed',
      'linux',
      async () => ({ code: 1, stdout: '', stderr: 'secret-tool: Cannot get secret of a locked object' }),
    ],
    ['win32: timeout (Add-Type cold start)', 'win32', async () => Promise.reject(timeout())],
    ['win32: CredRead error', 'win32', async () => ({ code: 1, stdout: '', stderr: 'CredRead failed: 5' })],
  ];
  for (const [name, platform, run] of failing) {
    it(`present but failing store rejects instead of falling back (${name})`, async () => {
      const home = await tmp();
      await expect(openSecretStore({ home, platform, run, env: dbusEnv })).rejects.toThrow(
        /OS secret store .* is not usable/,
      );
      await expect(readdir(secretsDir(home))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  }
});

describe('keychainToken', () => {
  it('keychainToken resolves the stored token', async () => {
    const os = fakeOs('darwin');
    const store = await openSecretStore({ home: await tmp(), platform: 'darwin', run: os.run });
    await store.set('token:site.test', 'machine-token-1');
    const token = keychainToken(store, 'site.test');
    expect(await token()).toBe('machine-token-1');
  });

  it('caches the token and re-reads it only after invalidate (ledger X29)', async () => {
    const os = fakeOs('darwin');
    const store = await openSecretStore({ home: await tmp(), platform: 'darwin', run: os.run });
    await store.set('token:site.test', 'machine-token-1');
    const token = keychainToken(store, 'site.test');
    const reads = () => os.calls.filter((c) => c.args[0] === 'find-generic-password').length;
    const [a, b] = await Promise.all([token(), token()]);
    expect([a, b]).toEqual(['machine-token-1', 'machine-token-1']);
    expect(await token()).toBe('machine-token-1');
    expect(reads()).toBe(1);
    await store.set('token:site.test', 'machine-token-2');
    expect(await token()).toBe('machine-token-1');
    token.invalidate();
    expect(await token()).toBe('machine-token-2');
    expect(reads()).toBe(2);
  });

  it('a missing token rejects as unavailable and is not cached', async () => {
    const store = await openSecretStore({ home: await tmp(), prefer: 'file' });
    const token = keychainToken(store, 'site.test');
    await expect(token()).rejects.toMatchObject({ name: 'TransportError', kind: 'unavailable' });
    await store.set('token:site.test', 'late');
    expect(await token()).toBe('late');
  });
});
