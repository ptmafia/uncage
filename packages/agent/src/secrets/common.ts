import { spawn } from 'node:child_process';

/** The service every Uncage item is stored under. */
export const SECRET_SERVICE = 'dev.uncage.agent';

/** Shown by `uncage doctor` when secrets live in the file fallback. */
export const FILE_STORE_WARNING =
  'No OS keychain available; secrets are stored in a 0600 file under ~/.uncage/secrets.';

/** Longest value a store accepts (macOS `security -i` cuts input lines at about 4 KB; hex doubles it). */
export const MAX_SECRET_LENGTH = 1024;

/** Kill an OS store command after this long, so a hidden prompt or a hung D-Bus never blocks the agent. */
export const SECRET_EXEC_TIMEOUT_MS = 10_000;

/**
 * A machine-local secret store keyed by account (`token:<siteKey>`, `grant-signing-key`).
 * Values are single-line printable ASCII (ledger X13); `set` refuses anything else.
 */
export interface SecretStore {
  readonly kind: 'keychain' | 'secret-service' | 'credential-manager' | 'file';
  /** Non-null when the store is weaker than the platform's OS store (for `uncage doctor`). */
  readonly warning: string | null;
  /** The value, or null when no item exists. A failing store rejects. */
  get(account: string): Promise<string | null>;
  /** Creates or replaces the item. */
  set(account: string, value: string): Promise<void>;
  /** Removes the item; a missing item is not an error. */
  delete(account: string): Promise<void>;
}

/**
 * Runs `file args`, writes `stdin` and closes it. Secrets only ever travel on `stdin` (and back on
 * stdout), never in `args`. Rejects when the command cannot be started or times out.
 */
export type SecretExec = (
  file: string,
  args: string[],
  stdin: string,
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** The default `SecretExec`: `spawn` without a shell, killed after `SECRET_EXEC_TIMEOUT_MS`. */
export const defaultSecretExec: SecretExec = (file, args, stdin) => execWithTimeout(file, args, stdin, SECRET_EXEC_TIMEOUT_MS);

/** A `SecretExec` like `defaultSecretExec` with another timeout. */
export const secretExecWithTimeout =
  (timeoutMs: number): SecretExec =>
  (file, args, stdin) =>
    execWithTimeout(file, args, stdin, timeoutMs);

const execWithTimeout = (
  file: string,
  args: string[],
  stdin: string,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error(`${file} timed out after ${timeoutMs} ms`)));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', (e) => finish(() => reject(e)));
    child.on('close', (code, signal) =>
      finish(() => resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr })),
    );
    child.stdin.on('error', () => {}); // EPIPE when the command exits without reading stdin
    child.stdin.end(stdin);
  });

/** The store's command is not installed (spawn ENOENT): the store is absent, not failing. */
export function isMissingCommand(e: unknown): boolean {
  return (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/** Starts with a letter or digit: never `-x` (read as an option by a store's command line, review A16). */
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const VALUE_RE = /^[\x20-\x7e]+$/;

/** Account names are plain tokens, so no backend has to quote them. */
export function checkAccount(account: string): void {
  if (!ACCOUNT_RE.test(account)) throw new Error(`Invalid secret account name: ${JSON.stringify(account)}`);
}

/** Values are single-line printable ASCII up to `MAX_SECRET_LENGTH` (ledger X13). */
export function checkValue(value: string): void {
  if (!VALUE_RE.test(value)) {
    throw new Error('Secret values must be non-empty single-line printable ASCII (encode binary data, e.g. base64)');
  }
  if (value.length > MAX_SECRET_LENGTH) throw new Error(`Secret values are limited to ${MAX_SECRET_LENGTH} characters`);
}

/**
 * A value a backend returned, held to the same rules as a stored one (review A16): a store edited by
 * something else (several lines, control characters) is an error, never passed on.
 */
export function readValue(value: string): string {
  try {
    checkValue(value);
  } catch {
    throw new Error('The secret store returned a value that is not single-line printable ASCII; it was not used');
  }
  return value;
}

/** The error for an OS store command that failed. Never includes stdout (it may hold the secret). */
export function storeError(what: string, r: { code: number; stderr: string }): Error {
  const detail = r.stderr.trim();
  return new Error(`${what} failed (exit ${r.code})${detail ? `: ${detail}` : ''}`);
}
