import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { checkAccount, checkValue, readValue, isMissingCommand, SECRET_SERVICE, storeError, type SecretExec, type SecretStore } from './common.js';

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

/** stderr of `secret-tool` when no Secret Service (or no usable bus) exists at all. */
const ABSENT_RE =
  /org\.freedesktop\.secrets was not provided|ServiceUnknown|Cannot autolaunch D-Bus|Could not connect|Failed to connect to socket/i;

/**
 * Probe: true when `secret-tool` runs and a Secret Service answers on the session bus; false when
 * the store is clearly absent (no session bus, no `secret-tool`, no Secret Service on the bus).
 * Anything else (timeout on an unlock prompt, a locked or dismissed keyring, ...) rejects: the store
 * exists and holds secrets the file store would not see.
 */
export async function linuxAvailable(run: SecretExec, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (!dbusSessionReachable(env)) return false;
  let r;
  try {
    r = await run(SECRET_TOOL, ['lookup', 'service', SECRET_SERVICE, 'account', 'uncage-probe'], '');
  } catch (e) {
    if (isMissingCommand(e)) return false;
    throw e;
  }
  if (r.code === 0 || notFound(r)) return true;
  if (ABSENT_RE.test(r.stderr)) return false;
  throw storeError('secret-tool lookup', r);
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
      return readValue(r.stdout.replace(/\n$/, ''));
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
