import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { SandboxKind } from '../trust/types.js';
import { SANDBOX_EXEC } from './seatbelt.js';

const KINDS: readonly SandboxKind[] = ['seatbelt', 'bwrap', 'landlock', 'weak'];

/** Runs a command; resolves true when it exits 0 within the timeout. */
export type CommandCheck = (file: string, args: string[]) => Promise<boolean>;

const defaultCheck: CommandCheck = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 5000, windowsHide: true }, (err) => resolve(err === null));
  });

/**
 * A real landrun run without `--best-effort`: landrun asks the kernel (`landlock_create_ruleset`
 * ABI query) for the Landlock ABI its rules need (landrun 0.1.17: ABI 9, which confines pathname
 * Unix sockets, with TCP rules and IPC scoping) and refuses to start when any requested rule cannot
 * be enforced. Exit 0 means every rule Uncage relies on is enforced on this kernel.
 */
export const LANDLOCK_PROBE: readonly string[] = ['--rox', '/', '--connect-tcp', '1', '--', '/bin/true'];

/**
 * The oldest landrun whose `LANDLOCK_PROBE` was verified to request every Landlock right Uncage
 * relies on (0.1.17: ABI 9 with pathname Unix sockets). `LANDLOCK_PROBE` proves only that the rules
 * landrun asks for are enforced; an older landrun could ask for fewer (Task 10 review minor).
 */
export const LANDRUN_MIN_VERSION = '0.1.17';

const versionAtLeast = (text: string | null, min: string): boolean => {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text ?? '');
  if (!m) return false;
  const have = m.slice(1, 4).map(Number);
  const want = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (have[i] !== want[i]) return have[i]! > want[i]!;
  return true;
};

const defaultLandrunVersion = (): Promise<string | null> =>
  new Promise((resolve) => {
    execFile('landrun', ['--version'], { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(err === null ? String(stdout) : null));
  });

export type DetectOptions = {
  platform?: NodeJS.Platform;
  /** Forces the result (tests, `uncage doctor --sandbox <kind>`). */
  force?: SandboxKind;
  /** Default `process.env` (`UNCAGE_SANDBOX_KIND` may pick a kind not weaker than the detected one). */
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  run?: CommandCheck;
  /** `landrun --version` output (null: it failed). */
  landrunVersion?: () => Promise<string | null>;
};

/** How much each kind confines (Landlock limits TCP by port only and not UDP, ledger X37). */
const STRENGTH: Record<SandboxKind, number> = { seatbelt: 3, bwrap: 3, landlock: 2, weak: 1 };

/**
 * The strongest OS sandbox this computer offers (spec §6.4):
 * - darwin: `seatbelt` when `/usr/bin/sandbox-exec` exists;
 * - linux: `bwrap` when `bwrap --ro-bind / / true` succeeds (user namespaces allowed), else
 *   `landlock` when landrun enforces every rule here (`LANDLOCK_PROBE`: Landlock ABI ≥ 9, so
 *   pathname Unix sockets such as the D-Bus session bus or docker.sock are confined) and landrun is
 *   at least `LANDRUN_MIN_VERSION`, else `weak`
 *   (labelled): a Landlock that would silently drop a rule is never reported as a sandbox;
 * - anything else (win32): `weak` (working directory and egress proxy only, labelled).
 * `force` (a caller's explicit choice: tests, `uncage doctor --sandbox <kind>`) overrides the
 * detection. `UNCAGE_SANDBOX_KIND` (for test runs) is honoured only when it is not weaker than the
 * detected kind: a variable in the agent's environment can pick another sandbox, never switch it
 * off or weaken it.
 */
export async function detectSandbox(o: DetectOptions = {}): Promise<SandboxKind> {
  if (o.force) return o.force;
  const detected = await detectHost(o);
  const fromEnv = (o.env ?? process.env).UNCAGE_SANDBOX_KIND;
  if (fromEnv !== undefined && (KINDS as readonly string[]).includes(fromEnv) && STRENGTH[fromEnv as SandboxKind] >= STRENGTH[detected]) {
    return fromEnv as SandboxKind;
  }
  return detected;
}

async function detectHost(o: DetectOptions): Promise<SandboxKind> {
  const platform = o.platform ?? process.platform;
  const exists = o.exists ?? existsSync;
  const run = o.run ?? defaultCheck;
  if (platform === 'darwin') return exists(SANDBOX_EXEC) ? 'seatbelt' : 'weak';
  if (platform === 'linux') {
    if (await run('bwrap', ['--ro-bind', '/', '/', 'true'])) return 'bwrap';
    if ((await run('landrun', [...LANDLOCK_PROBE])) && versionAtLeast(await (o.landrunVersion ?? defaultLandrunVersion)(), LANDRUN_MIN_VERSION)) return 'landlock';
  }
  return 'weak';
}
