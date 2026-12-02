import type { RuntimeMeta } from '@uncage/protocol';
import { BASE_ENV_ALLOW, pickEnv } from '../runtime/environment.js';

/** Set in the environment of an agent process that already runs with `minimalAgentEnv`. */
export const MINIMAL_ENV_MARKER = 'UNCAGE_MINIMAL_ENV';

/**
 * The environment the agent process itself should run with: `BASE_ENV_ALLOW`, the runtimes'
 * `credentialEnv` and `requiredEnv`, and `extra` (names compare case-insensitively on Windows).
 *
 * Why: on macOS any same-user process, sandboxed ones included, can read another process's argv
 * and environment (`sysctl KERN_PROCARGS2`; Seatbelt does not mediate it). The kernel keeps the
 * environment a process was started with, so deleting from `process.env` hides nothing: whatever the
 * agent was started with (a shell's `GITHUB_TOKEN`, `AWS_*`, …) is readable by every site's run
 * unless the agent starts with only what runs may get anyway.
 */
export function minimalAgentEnv(
  env: Record<string, string | undefined>,
  o: { runtimes?: Pick<RuntimeMeta, 'credentialEnv' | 'requiredEnv'>[]; extra?: string[] } = {},
): Record<string, string> {
  const names = [...BASE_ENV_ALLOW, ...(o.runtimes ?? []).flatMap((m) => [...m.credentialEnv, ...m.requiredEnv]), ...(o.extra ?? [])];
  return pickEnv(env, names);
}

/** `process.execve` (Node ≥ 22.15 / 23.11): replaces this process image, keeping its pid. */
export type Execve = (file: string, args: string[], env: Record<string, string>) => never;

export type ReexecOptions = {
  /** Default `process.env`. */
  env?: Record<string, string | undefined>;
  runtimes?: Pick<RuntimeMeta, 'credentialEnv' | 'requiredEnv'>[];
  extra?: string[];
  /** Defaults: this process's `execPath`, `execArgv`, `argv`, and `process.execve` when Node has it. */
  execPath?: string;
  execArgv?: string[];
  argv?: string[];
  execve?: Execve | null;
};

/**
 * The agent's entry point (phase 6 daemon / `uncage agent`) calls this first: unless the process
 * already runs with `minimalAgentEnv` (`UNCAGE_MINIMAL_ENV=1`), it replaces itself in place
 * (`execve`, same pid, same argv) with that environment plus the marker. It returns only when it
 * did not re-exec: `already-minimal`, or `unsupported` (a Node without `process.execve`; the caller
 * warns that the agent's own environment stays readable by runs). A spawned child would not do:
 * the waiting parent would keep the full environment, readable the same way.
 */
export function reexecWithMinimalEnv(o: ReexecOptions = {}): { reexeced: false; reason: 'already-minimal' | 'unsupported' } {
  const env = o.env ?? process.env;
  if (env[MINIMAL_ENV_MARKER] === '1') return { reexeced: false, reason: 'already-minimal' };
  const execve =
    o.execve !== undefined ? o.execve : ((process as unknown as { execve?: Execve }).execve?.bind(process) ?? null);
  if (!execve) return { reexeced: false, reason: 'unsupported' };
  const execPath = o.execPath ?? process.execPath;
  const argv = o.argv ?? process.argv;
  const next = { ...minimalAgentEnv(env, { ...(o.runtimes && { runtimes: o.runtimes }), ...(o.extra && { extra: o.extra }) }), [MINIMAL_ENV_MARKER]: '1' };
  return execve(execPath, [execPath, ...(o.execArgv ?? process.execArgv), ...argv.slice(1)], next);
}
