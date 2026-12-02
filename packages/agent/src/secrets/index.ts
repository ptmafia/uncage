import { unavailable } from '../transport/types.js';
import { defaultSecretExec, secretExecWithTimeout, type SecretExec, type SecretStore } from './common.js';

/** `SecretExec` timeout on Windows (PowerShell + Add-Type start-up). */
const WINDOWS_EXEC_TIMEOUT_MS = 30_000;
import { fileSecretStore } from './file.js';
import { linuxAvailable, linuxSecretStore } from './linux.js';
import { macosAvailable, macosSecretStore } from './macos.js';
import { windowsAvailable, windowsSecretStore } from './windows.js';

export {
  FILE_STORE_WARNING,
  MAX_SECRET_LENGTH,
  SECRET_SERVICE,
  defaultSecretExec,
  type SecretExec,
  type SecretStore,
} from './common.js';

export interface OpenSecretStoreOptions {
  home: string;
  platform?: NodeJS.Platform;
  /** How OS store commands run (tests inject a fake). */
  run?: SecretExec;
  /** `file` skips the OS store. Default `os`. */
  prefer?: 'os' | 'file';
  /** Environment used to find D-Bus (Linux) and PowerShell (Windows). Default `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * The platform's OS secret store, probed once: macOS Keychain (`security`), Linux Secret Service
 * (`secret-tool` on a reachable D-Bus session), Windows Credential Manager (PowerShell). Only when
 * the OS store is clearly absent (command not installed, no session bus, no Secret Service, no
 * default keychain) is it the 0600 file store, whose `warning` says so. A store that is present but
 * failing (timeout, locked or dismissed prompt, any other error) rejects instead, so secrets already
 * in it are never shadowed by an empty file store.
 */
export async function openSecretStore(o: OpenSecretStoreOptions): Promise<SecretStore> {
  if (o.prefer === 'file') return fileSecretStore(o.home);
  const platform = o.platform ?? process.platform;
  // PowerShell's first Add-Type compiles C#; a cold start can take well over 10 s.
  const run = o.run ?? (platform === 'win32' ? secretExecWithTimeout(WINDOWS_EXEC_TIMEOUT_MS) : defaultSecretExec);
  const env = o.env ?? process.env;
  const probe = async (name: string, available: () => Promise<boolean>): Promise<boolean> => {
    try {
      return await available();
    } catch (e) {
      throw new Error(
        `The OS secret store (${name}) is present but is not usable: ${e instanceof Error ? e.message : String(e)}. ` +
          'Unlock it or retry; secrets are not moved to the file store.',
        { cause: e },
      );
    }
  };
  if (platform === 'darwin' && (await probe('macOS Keychain', () => macosAvailable(run)))) return macosSecretStore(run);
  if (platform === 'linux' && (await probe('Secret Service', () => linuxAvailable(run, env)))) {
    return linuxSecretStore(run);
  }
  if (platform === 'win32' && (await probe('Credential Manager', () => windowsAvailable(run, env)))) {
    return windowsSecretStore(run, env);
  }
  return fileSecretStore(o.home);
}

/** The secret store account holding a site's machine token. */
export const tokenAccount = (siteKey: string): string => `token:${siteKey}`;

/** A `TokenSource` backed by the secret store; `invalidate()` makes the next call read the store again. */
export type KeychainTokenSource = (() => Promise<string>) & { invalidate(): void };

/**
 * The machine token of `siteKey` from `store`. The value is cached in memory after the first
 * successful read and read again only after `invalidate()` (call it on an `unauthorized` answer),
 * so the transport's per-request token lookups do not spawn a process each (ledger X29). A missing
 * token rejects as `unavailable` and is not cached.
 */
export function keychainToken(store: SecretStore, siteKey: string): KeychainTokenSource {
  let cached: Promise<string> | undefined;
  const read = async (): Promise<string> => {
    const value = await store.get(tokenAccount(siteKey));
    if (value === null) throw unavailable(`No machine token stored for ${siteKey}`);
    return value;
  };
  const source = (): Promise<string> => {
    if (!cached) {
      const p = read();
      cached = p;
      p.catch(() => {
        if (cached === p) cached = undefined;
      });
    }
    return cached;
  };
  return Object.assign(source, {
    invalidate() {
      cached = undefined;
    },
  });
}
