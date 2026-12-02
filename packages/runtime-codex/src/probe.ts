import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RuntimeProbe, SpawnSpec } from '@uncage/protocol';
import { isCmdLine, withArgs } from '@uncage/protocol/node';

/** Runs a command without a shell; rejects on a non-zero exit (the error carries `stdout` / `stderr`). */
export type ExecFile = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr?: string }>;

export const INSTALL_HINT = 'npm i -g @openai/codex && codex login';
export const LOGIN_HINT = 'Run `codex login` (or set CODEX_API_KEY)';

const defaultExecFile: ExecFile = (cmd, args) =>
  // A Windows cmd.exe command line (a `.cmd` install) is already quoted: pass it verbatim.
  promisify(nodeExecFile)(cmd, args, { timeout: 10_000, windowsHide: true, windowsVerbatimArguments: isCmdLine(cmd, args) });

/** Not found: `ENOENT` everywhere; on Windows also `EINVAL` (a `.cmd` started without a shell). */
export function isNotFound(err: unknown, platform: NodeJS.Platform = process.platform): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || (platform === 'win32' && code === 'EINVAL');
}

/** `codex login status` output → login. Codex prints it on stdout or stderr depending on the version. */
export function parseLoginStatus(output: string, exitedOk: boolean): RuntimeProbe['login'] {
  if (/not logged in/i.test(output)) return 'missing';
  return exitedOk ? 'ok' : 'unknown';
}

/**
 * Probes Codex at `exe` (null: not found on PATH): `--version` (`codex-cli X.Y.Z`) for the
 * version, `login status` for the login (exit 0 → `ok`, `Not logged in` → `missing`).
 */
export async function probeCodex(exe: SpawnSpec | null, execFile: ExecFile = defaultExecFile): Promise<RuntimeProbe> {
  const notFound: RuntimeProbe = { available: false, login: 'unknown', reason: 'Codex was not found', hint: INSTALL_HINT };
  if (exe === null) return notFound;
  const run = (args: string[]) => {
    // On Windows a `.cmd` install runs through cmd.exe: the arguments go inside its command line.
    const cmd = withArgs(exe, args);
    return execFile(cmd.file, cmd.args);
  };
  let version: string | undefined;
  try {
    version = /\d+\.\d+\.\d+\S*/.exec((await run(['--version'])).stdout)?.[0];
  } catch (err) {
    if (isNotFound(err)) return notFound;
    return { available: false, login: 'unknown', reason: `codex --version failed: ${err instanceof Error ? err.message : String(err)}`, hint: INSTALL_HINT };
  }
  let login: RuntimeProbe['login'];
  try {
    const r = await run(['login', 'status']);
    login = parseLoginStatus(`${r.stdout}\n${r.stderr ?? ''}`, true);
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown } | null;
    const output = [e?.stdout, e?.stderr].filter((s): s is string => typeof s === 'string').join('\n');
    login = parseLoginStatus(output, false);
  }
  return { available: true, ...(version !== undefined && { version }), login, ...(login === 'missing' && { hint: LOGIN_HINT }) };
}
