import { execFile } from 'node:child_process';
import type { RuntimeMeta } from '@uncage/protocol';

/** A login a sandboxed run can use: env vars to inject, or why there is none (and what to do). */
export type CredentialLogin = { env: Record<string, string> } | { unavailable: { reason: string; hint: string } };

/**
 * Hands a runtime a login from outside the sandbox (ledger C1 amendment), so that a sandboxed run
 * with isolated per-site state is logged in without the keychain or the user's state dir.
 */
export type CredentialBroker = {
  /** Whether this broker can log runs of `meta` in. */
  handles(meta: RuntimeMeta): boolean;
  /** A fresh login (never cached by the broker). */
  login(): Promise<CredentialLogin>;
};

/** Reads a secret with a command; rejects on failure or timeout. Its output is never logged. */
export type SecretRead = (file: string, args: string[], timeoutMs: number) => Promise<string>;

const defaultRead: SecretRead = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true }, (err, stdout) => {
      // The error carries no stdout; nothing of the item reaches a log through it.
      if (err) reject(new Error(`${file} exited with ${err.code ?? err.signal ?? 'an error'}`));
      else resolve(stdout);
    });
  });

/** The keychain item Claude Code keeps its subscription login in on macOS. */
export const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials';
/** How long the keychain read may take (a prompt or a locked keychain fails it). */
export const CLAUDE_KEYCHAIN_TIMEOUT_MS = 10_000;
/** An access token that expires sooner than this is not handed out (a run cannot refresh it). */
export const CLAUDE_TOKEN_MIN_LIFE_MS = 5 * 60_000;
const HINT = 'claude setup-token';

/**
 * The Claude Code login broker for macOS (ledger C1 amendment). Outside the sandbox it reads the
 * user's `Claude Code-credentials` keychain item (`security find-generic-password -w`, 10 s
 * timeout) and hands the run only `claudeAiOauth.accessToken`, as `CLAUDE_CODE_OAUTH_TOKEN`, while
 * it is valid for at least `CLAUDE_TOKEN_MIN_LIFE_MS`. The refresh token and the rest of the item
 * are never copied (copying the refresh token would rotate the user's own login), and nothing of the
 * item is logged. Any failure (no item, a prompt or locked keychain, expiry, an unexpected shape)
 * makes the runtime unavailable for sandboxed runs, with the hint `claude setup-token`.
 *
 * It handles runtimes that take `CLAUDE_CODE_OAUTH_TOKEN` (Claude Code and its ACP adapter), on
 * macOS only.
 */
export function claudeKeychainBroker(o: { platform?: NodeJS.Platform; read?: SecretRead; now?: () => number } = {}): CredentialBroker {
  const platform = o.platform ?? process.platform;
  const read = o.read ?? defaultRead;
  const now = o.now ?? Date.now;
  const fail = (reason: string): CredentialLogin => ({
    unavailable: { reason: `${reason}; sandboxed runs need a login of their own`, hint: HINT },
  });
  return {
    handles: (meta) => platform === 'darwin' && meta.credentialEnv.includes('CLAUDE_CODE_OAUTH_TOKEN'),
    async login() {
      let raw: string;
      try {
        raw = await read('/usr/bin/security', ['find-generic-password', '-s', CLAUDE_KEYCHAIN_SERVICE, '-w'], CLAUDE_KEYCHAIN_TIMEOUT_MS);
      } catch {
        return fail('the Claude Code login could not be read from the keychain');
      }
      let token: unknown;
      let expiresAt: unknown;
      try {
        const oauth = (JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } }).claudeAiOauth;
        token = oauth?.accessToken;
        expiresAt = oauth?.expiresAt;
      } catch {
        return fail('the Claude Code login in the keychain is not readable');
      }
      if (typeof token !== 'string' || token.length === 0 || /\s/.test(token)) return fail('the keychain holds no Claude Code access token');
      if (typeof expiresAt !== 'number' || expiresAt - now() < CLAUDE_TOKEN_MIN_LIFE_MS) {
        return fail('the Claude Code access token in the keychain has expired (run `claude` once to renew it)');
      }
      return { env: { CLAUDE_CODE_OAUTH_TOKEN: token } };
    },
  };
}
