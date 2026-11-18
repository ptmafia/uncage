import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { checkAccount, checkValue, SECRET_SERVICE, storeError, type SecretExec, type SecretStore } from './common.js';

const SECRET_TOOL = 'secret-tool';

/** A D-Bus session bus is reachable: `DBUS_SESSION_BUS_ADDRESS`, or the systemd user bus socket. */
export function dbusSessionReachable(env: NodeJS.ProcessEnv): boolean {
  if (env.DBUS_SESSION_BUS_ADDRESS) return true;
  return Boolean(env.XDG_RUNTIME_DIR) && existsSync(join(env.XDG_RUNTIME_DIR!, 'bus'));
}

/**
 * `secret-tool lookup` exits 0 when found and 1 with empty stderr when not found; any other answer
 * (no Secret Service on the bus, D-Bus autolaunch refused, ...) carries a message on stderr.
 */
const notFound = (r: { code: number; stderr: string }) => r.code === 1 && r.stderr.trim() === '';

/** True when `secret-tool` runs and a Secret Service answers on the session bus. */
export async function linuxAvailable(run: SecretExec, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (!dbusSessionReachable(env)) return false;
  try {
    const r = await run(SECRET_TOOL, ['lookup', 'service', SECRET_SERVICE, 'account', 'uncage-probe'], '');
    return r.code === 0 || notFound(r);
  } catch {
    return false;
  }
}

/** The freedesktop Secret Service (GNOME Keyring, KWallet) through `secret-tool`; values on stdin. */
export function linuxSecretStore(run: SecretExec): SecretStore {
  const attrs = (account: string) => ['service', SECRET_SERVICE, 'account', account];
  return {
    kind: 'secret-service',
    warning: null,
    async get(account) {
      checkAccount(account);
      const r = await run(SECRET_TOOL, ['lookup', ...attrs(account)], '');
      if (notFound(r)) return null;
      if (r.code !== 0) throw storeError('secret-tool lookup', r);
      return r.stdout.replace(/\n$/, '');
    },
    async set(account, value) {
      checkAccount(account);
      checkValue(value);
      const r = await run(SECRET_TOOL, ['store', '--label=Uncage', ...attrs(account)], value);
      if (r.code !== 0) throw storeError('secret-tool store', r);
    },
    async delete(account) {
      checkAccount(account);
      const r = await run(SECRET_TOOL, ['clear', ...attrs(account)], '');
      if (r.code !== 0 && !notFound(r)) throw storeError('secret-tool clear', r);
    },
  };
}
