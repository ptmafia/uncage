import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILE_STORE_WARNING, type SecretExec } from '@uncage/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openContext, resolveHome } from './context.js';
import { CliError } from './output.js';

let home: string;
beforeEach(async () => {
  home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-cli-ctx-')));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const fileStoreDir = () => join(home, '.uncage', 'secrets');

/** A working macOS keychain (`security`) over `items`. */
const keychainExec =
  (items: Map<string, string>): SecretExec =>
  async (_file, args, stdin) => {
    if (args[0] === 'default-keychain') return { code: 0, stdout: 'login\n', stderr: '' };
    if (args[0] === 'find-generic-password') {
      const v = items.get(args[args.indexOf('-a') + 1]!);
      return v === undefined ? { code: 44, stdout: '', stderr: 'not found' } : { code: 0, stdout: `${v}\n`, stderr: '' };
    }
    // `security -i` with `add-generic-password … -X <hex>` on stdin.
    const m = /-a "([^"]+)" -X "([0-9a-f]+)"/.exec(stdin);
    if (m) items.set(m[1]!, Buffer.from(m[2]!, 'hex').toString('utf8'));
    return { code: 0, stdout: '', stderr: '' };
  };

describe('openContext', () => {
  it('openContext surfaces a failing store', async () => {
    // The keychain is there but does not answer (a hidden prompt, a hung daemon): the command times out.
    const timesOut = vi.fn<SecretExec>(async (file) => {
      throw new Error(`${file} timed out after 10000 ms`);
    });
    const err = await openContext({ home, env: {}, platform: 'darwin', secretExec: timesOut }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect(err).toMatchObject({ code: 'secret_store_failed', exitCode: 1 });
    const message = (err as CliError).message;
    expect(message).toMatch(/^The OS keychain did not answer/);
    expect(message).toContain('macOS Keychain');
    expect(message).toMatch(/Unlock it/);
    expect(timesOut).toHaveBeenCalled();
    // Never a silent fallback: no file store was created.
    expect(existsSync(fileStoreDir())).toBe(false);
  });

  it('a keychain that opens but refuses the read (locked) fails the same way', async () => {
    const locked: SecretExec = async (_file, args) =>
      args[0] === 'default-keychain'
        ? { code: 0, stdout: '"/Users/x/Library/Keychains/login.keychain-db"\n', stderr: '' }
        : { code: 36, stdout: '', stderr: 'security: SecKeychainSearchCopyNext: User interaction is not allowed.' };
    await expect(openContext({ home, env: {}, platform: 'darwin', secretExec: locked })).rejects.toMatchObject({ code: 'secret_store_failed' });
    expect(existsSync(fileStoreDir())).toBe(false);
  });

  it('a failing Secret Service on Linux is named', async () => {
    const hung: SecretExec = async (file) => {
      throw new Error(`${file} timed out after 10000 ms`);
    };
    const err = (await openContext({ home, env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1/bus' }, platform: 'linux', secretExec: hung }).catch(
      (e: unknown) => e,
    )) as CliError;
    expect(err.code).toBe('secret_store_failed');
    expect(err.message).toContain('Secret Service');
  });

  it('openContext falls back to the file store with a warning when the OS store is absent', async () => {
    const missing: SecretExec = async (file) => {
      throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
    };
    const ctx = await openContext({ home, env: {}, platform: 'darwin', secretExec: missing });
    expect(ctx.home).toBe(home);
    expect(ctx.secrets.kind).toBe('file');
    expect(ctx.secretWarning).toBe(FILE_STORE_WARNING);
    // The grant signing key was created in it.
    expect(existsSync(fileStoreDir())).toBe(true);
    expect(ctx.config.runtimes.claude.enabled).toBe(true);
  });

  it('UNCAGE_SECRET_STORE=file with UNCAGE_TEST=1 uses the file store without asking the OS store', async () => {
    const exec = vi.fn<SecretExec>();
    const ctx = await openContext({ home, env: { UNCAGE_SECRET_STORE: 'file', UNCAGE_TEST: '1' }, platform: 'darwin', secretExec: exec });
    expect(ctx.secrets.kind).toBe('file');
    expect(ctx.secretWarning).toBe(FILE_STORE_WARNING);
    expect(exec).not.toHaveBeenCalled();
  });

  it('UNCAGE_SECRET_STORE=file without UNCAGE_TEST=1 is ignored: the OS keychain is used', async () => {
    for (const env of [{ UNCAGE_SECRET_STORE: 'file' }, { UNCAGE_SECRET_STORE: 'file', UNCAGE_TEST: 'yes' }]) {
      const items = new Map<string, string>();
      const exec = vi.fn<SecretExec>(keychainExec(items));
      const ctx = await openContext({ home, env, platform: 'darwin', secretExec: exec });
      expect(ctx.secrets.kind).toBe('keychain');
      expect(ctx.secretWarning).toBeUndefined();
      expect(exec).toHaveBeenCalled();
      expect(existsSync(fileStoreDir())).toBe(false);
    }
  });

  it('the OS store, when it answers, is used without a warning', async () => {
    const items = new Map<string, string>();
    const keychain = keychainExec(items);
    const ctx = await openContext({ home, env: {}, platform: 'darwin', secretExec: keychain });
    expect(ctx.secrets.kind).toBe('keychain');
    expect(ctx.secretWarning).toBeUndefined();
    expect(items.size).toBe(1);
    expect(existsSync(fileStoreDir())).toBe(false);
  });
});

describe('resolveHome', () => {
  it('is UNCAGE_HOME when set (absolute only), else the user home', () => {
    expect(resolveHome({ UNCAGE_HOME: '/tmp/x' })).toBe('/tmp/x');
    expect(() => resolveHome({ UNCAGE_HOME: 'relative' })).toThrow(/absolute/);
    expect(resolveHome({})).toBe(homedir());
  });
});
