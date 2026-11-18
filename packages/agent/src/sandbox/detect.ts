import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { release } from 'node:os';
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
 * The kernel's Landlock ABI as far as it can be told without a syscall: 0 when `landlock` is not an
 * active LSM, else 4 from Linux 6.7 on (TCP connect rules, ledger X37), else 1.
 */
function defaultLandlockAbi(): number {
  try {
    if (!readFileSync('/sys/kernel/security/lsm', 'utf8').split(',').includes('landlock')) return 0;
  } catch {
    return 0;
  }
  const [maj = 0, min = 0] = release().split('.').map((n) => Number.parseInt(n, 10));
  return maj > 6 || (maj === 6 && min >= 7) ? 4 : 1;
}

export type DetectOptions = {
  platform?: NodeJS.Platform;
  /** Forces the result (tests, `uncage doctor --sandbox <kind>`). */
  force?: SandboxKind;
  /** Default `process.env` (`UNCAGE_SANDBOX_KIND` may pick a kind not weaker than the detected one). */
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  run?: CommandCheck;
  landlockAbi?: () => number;
};

/** How much each kind confines (Landlock limits the network by port only, ledger X37). */
const STRENGTH: Record<SandboxKind, number> = { seatbelt: 3, bwrap: 3, landlock: 2, weak: 1 };

/**
 * The strongest OS sandbox this computer offers (spec §6.4):
 * - darwin: `seatbelt` when `/usr/bin/sandbox-exec` exists;
 * - linux: `bwrap` when `bwrap --ro-bind / / true` succeeds (user namespaces allowed), else
 *   `landlock` when `landrun --version` runs and the kernel's Landlock ABI is ≥ 4 (network rules,
 *   ledger X37), else `weak`;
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
    if ((await run('landrun', ['--version'])) && (o.landlockAbi ?? defaultLandlockAbi)() >= 4) return 'landlock';
  }
  return 'weak';
}
