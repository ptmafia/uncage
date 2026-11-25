import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../fsutil.js';
import { secretsDir } from '../paths.js';
import { checkAccount, checkValue, readValue, FILE_STORE_WARNING, type SecretStore } from './common.js';

/**
 * The fallback when no OS store is usable: one file per account, `~/.uncage/secrets/<sha256(account)>`,
 * mode 0600 in a 0700 directory, written atomically. Readable by any process of this user, hence
 * the warning.
 */
export function fileSecretStore(home: string): SecretStore {
  const dir = secretsDir(home);
  const path = (account: string) => join(dir, createHash('sha256').update(account).digest('hex'));
  return {
    kind: 'file',
    warning: FILE_STORE_WARNING,
    async get(account) {
      checkAccount(account);
      try {
        return readValue(await readFile(path(account), 'utf8'));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    },
    async set(account, value) {
      checkAccount(account);
      checkValue(value);
      await writeFileAtomic(path(account), value);
    },
    async delete(account) {
      checkAccount(account);
      await rm(path(account), { force: true });
    },
  };
}
