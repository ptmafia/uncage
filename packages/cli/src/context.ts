import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { GrantStore, loadSigningKey, openSecretStore, type SecretExec, type SecretStore } from '@uncage/agent';
import { loadConfig, type CliConfig } from './config.js';
import { CliError, errorMessage } from './output.js';

/** What every command that touches this computer's Uncage state works with. */
export type CliContext = {
  /** The home whose `.uncage` and `Uncage` directories hold the state (`UNCAGE_HOME`, else the user's). */
  home: string;
  secrets: SecretStore;
  grants: GrantStore;
  config: CliConfig;
  /** Set when secrets are in the 0600 file store because this computer has no OS keychain (`uncage doctor` shows it). */
  secretWarning?: string;
};

/**
 * `UNCAGE_SECRET_STORE=file` together with `UNCAGE_TEST=1` keeps secrets in the 0600 file store even
 * where an OS keychain exists, so tests and CI never touch the user's keychain. Without
 * `UNCAGE_TEST=1` it is ignored (spec §6.2: the file store only when there is no OS store), and it is
 * never a fallback from a keychain that failed.
 */
export const SECRET_STORE_ENV = 'UNCAGE_SECRET_STORE';

/** Whether `env` asks for the file store through the test/CI hook (both variables set). */
export const testFileStoreRequested = (env: NodeJS.ProcessEnv): boolean => env[SECRET_STORE_ENV] === 'file' && env.UNCAGE_TEST === '1';

/** `UNCAGE_HOME` (absolute) or the user's home directory. */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  const h = env.UNCAGE_HOME;
  if (!h) return homedir();
  if (!isAbsolute(h)) throw new CliError('usage', `UNCAGE_HOME must be an absolute path (got "${h}").`, 2);
  return h;
}

const STORE_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'the macOS Keychain',
  linux: 'the Secret Service keyring',
  win32: 'the Windows Credential Manager',
};

/**
 * Opens this computer's Uncage state (spec §6.2): the config, the secret store (the OS keychain;
 * the 0600 file store only when there is none, with `secretWarning`) and the grant store signed with
 * the key kept in it. A keychain that is present but does not answer (locked, prompt dismissed,
 * timeout) rejects with `CliError('secret_store_failed')`: secrets are never moved to, or created in,
 * the file store behind its back.
 */
export async function openContext(
  o: {
    home?: string;
    env?: NodeJS.ProcessEnv;
    /** Tests: the platform and the command runner of the OS store. */
    platform?: NodeJS.Platform;
    secretExec?: SecretExec;
  } = {},
): Promise<CliContext> {
  const env = o.env ?? process.env;
  const home = o.home ?? resolveHome(env);
  const config = await loadConfig(home);
  const platform = o.platform ?? process.platform;
  const preferFile = testFileStoreRequested(env);
  let secrets: SecretStore;
  let grants: GrantStore;
  try {
    secrets = await openSecretStore({
      home,
      platform,
      env,
      ...(preferFile && { prefer: 'file' as const }),
      ...(o.secretExec && { run: o.secretExec }),
    });
    grants = new GrantStore({ home, key: await loadSigningKey(secrets) });
  } catch (e) {
    if (preferFile) {
      throw new CliError('secret_store_failed', `The secret file store under ${home}/.uncage/secrets could not be used: ${errorMessage(e)}`);
    }
    const store = STORE_NAMES[platform] ?? 'the OS secret store';
    throw new CliError(
      'secret_store_failed',
      `The OS keychain did not answer (${store}): ${errorMessage(e)}\n` +
        `Unlock it (or answer its prompt), then run the command again. Secrets are not moved to a file.`,
    );
  }
  return { home, secrets, grants, config, ...(secrets.warning !== null && { secretWarning: secrets.warning }) };
}
