import { checkAccount, checkValue, readValue, isMissingCommand, SECRET_SERVICE, storeError, type SecretExec, type SecretStore } from './common.js';

const SECURITY = '/usr/bin/security';
/** `errSecItemNotFound` as a `security` exit status. */
const NOT_FOUND = 44;

/**
 * Probe: true when `security` runs and the user has a default keychain; false when the keychain is
 * clearly absent (no `security`, no default keychain). Any other failure (timeout, a prompt that
 * cannot be shown, ...) rejects: the keychain exists but is not usable right now.
 */
export async function macosAvailable(run: SecretExec): Promise<boolean> {
  let r;
  try {
    r = await run(SECURITY, ['default-keychain'], '');
  } catch (e) {
    if (isMissingCommand(e)) return false;
    throw e;
  }
  if (r.code === 0) return true;
  if (/default keychain could not be found/i.test(r.stderr)) return false;
  throw storeError('security default-keychain', r);
}

/**
 * The login keychain through `/usr/bin/security`. Writes go through `security -i` with the command
 * on stdin and the value hex-encoded (`-X`), so the value is neither on argv nor subject to the
 * interactive parser's quoting. Reads use `find-generic-password -w`, which prints a printable
 * ASCII value as-is.
 */
export function macosSecretStore(run: SecretExec): SecretStore {
  const base = (account: string) => ['-s', SECRET_SERVICE, '-a', account];
  return {
    kind: 'keychain',
    warning: null,
    async get(account) {
      checkAccount(account);
      const r = await run(SECURITY, ['find-generic-password', ...base(account), '-w'], '');
      if (r.code === NOT_FOUND) return null;
      if (r.code !== 0) throw storeError('security find-generic-password', r);
      return readValue(r.stdout.replace(/\n$/, ''));
    },
    async set(account, value) {
      checkAccount(account);
      checkValue(value);
      const hex = Buffer.from(value, 'utf8').toString('hex');
      const line = `add-generic-password -U -s "${SECRET_SERVICE}" -a "${account}" -X "${hex}"\n`;
      const r = await run(SECURITY, ['-i'], line);
      if (r.code !== 0) throw storeError('security add-generic-password', r);
    },
    async delete(account) {
      checkAccount(account);
      const r = await run(SECURITY, ['delete-generic-password', ...base(account)], '');
      if (r.code !== 0 && r.code !== NOT_FOUND) throw storeError('security delete-generic-password', r);
    },
  };
}
