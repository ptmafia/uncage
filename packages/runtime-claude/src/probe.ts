import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RuntimeProbe } from '@uncage/protocol';
import { isCmdLine, safeExecFile } from '@uncage/protocol/node';

/** Runs a command without a shell; rejects on a non-zero exit (the error carries `stdout`). */
export type ExecFile = (cmd: string, args: string[]) => Promise<{ stdout: string }>;

export const NOT_FOUND_HINT = 'Install Claude Code and make sure `claude` is on PATH';
export const LOGIN_HINT = 'Run `claude` and log in (or `claude setup-token` for per-site isolation)';

const defaultExecFile: ExecFile = (cmd, args) =>
  // A Windows cmd.exe command line (a `.cmd` install) is already quoted: pass it verbatim.
  promisify(nodeExecFile)(cmd, args, { timeout: 10_000, windowsHide: true, windowsVerbatimArguments: isCmdLine(cmd, args) });

/**
 * Not found: `ENOENT` everywhere; on Windows also `EINVAL`, which Node raises when asked to start a
 * `.cmd`/`.bat` without a shell.
 */
export function isNotFound(err: unknown, platform: NodeJS.Platform = process.platform): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || (platform === 'win32' && code === 'EINVAL');
}

/** `claude auth status` JSON → login; anything unparsable is `unknown`. */
export function parseAuthStatus(stdout: string): RuntimeProbe['login'] {
  try {
    const v = (JSON.parse(stdout) as { loggedIn?: unknown } | null)?.loggedIn;
    return v === true ? 'ok' : v === false ? 'missing' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Probes Claude Code at `exe` (null: not found on PATH): `<exe> --version` for the version and
 * `<exe> auth status` (JSON `loggedIn`) for the login. A `.js` executable (an npm JS bin) runs
 * through the running Node; Windows npm shims are made startable without a shell.
 */
export async function probeClaude(exe: string | null, execFile: ExecFile = defaultExecFile): Promise<RuntimeProbe> {
  const notFound: RuntimeProbe = { available: false, login: 'unknown', reason: 'Claude Code was not found', hint: NOT_FOUND_HINT };
  if (exe === null) return notFound;
  const run = async (args: string[]): Promise<{ stdout: string }> => {
    const cmd = /\.[cm]?js$/i.test(exe) ? { file: process.execPath, args: [exe, ...args] } : await safeExecFile(exe, args);
    if (!cmd) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    return execFile(cmd.file, cmd.args);
  };
  let version: string | undefined;
  try {
    version = /\d+\.\d+\.\d+\S*/.exec((await run(['--version'])).stdout)?.[0];
  } catch (err) {
    if (isNotFound(err)) return notFound;
    return { available: false, login: 'unknown', reason: `claude --version failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  let login: RuntimeProbe['login'];
  try {
    login = parseAuthStatus((await run(['auth', 'status'])).stdout);
  } catch (err) {
    // Not logged in exits non-zero with the same JSON on stdout.
    const stdout = (err as { stdout?: unknown } | null)?.stdout;
    login = typeof stdout === 'string' ? parseAuthStatus(stdout) : 'unknown';
  }
  return { available: true, ...(version !== undefined && { version }), login, ...(login === 'missing' && { hint: LOGIN_HINT }) };
}
