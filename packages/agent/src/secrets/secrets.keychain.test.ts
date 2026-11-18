import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openSecretStore } from './index.js';

// Real OS secret store round trip. Opt-in: it writes (and then deletes) one throwaway item in the
// current user's keychain / Secret Service / Credential Manager.
describe.skipIf(process.env.UNCAGE_KEYCHAIN_TESTS !== '1')('real OS secret store', () => {
  it('round-trips set/get/delete on this OS with a throwaway account', async () => {
    const store = await openSecretStore({ home: await mkdtemp(join(tmpdir(), 'uncage-keychain-')) });
    // On a machine with an OS store the test must exercise it, not the file fallback.
    expect(store.kind).not.toBe('file');
    const account = `test:${randomUUID()}`;
    const value = `v1-${randomUUID()} "quoted" \\ $HOME \`x\``;
    try {
      expect(await store.get(account)).toBeNull();
      await store.set(account, value);
      expect(await store.get(account)).toBe(value);
      await store.set(account, 'v2'); // update in place
      expect(await store.get(account)).toBe('v2');
    } finally {
      await store.delete(account);
    }
    expect(await store.get(account)).toBeNull();
  }, 60_000);
});
