import { execFile } from 'node:child_process';
import type { Runtime, RuntimeProbe } from '@uncage/protocol';
import { findCommand, isCmdLine, resolveCommand } from '@uncage/protocol/node';
import type { AcpConfigEntry } from './config.js';

/** How long the `--version` probe of a preset waits (the agent's own ACP handshake is never started). */
export const DETECT_VERSION_TIMEOUT_MS = 3000;

/**
 * The presets whose binary answers `--version` and exits (Gemini CLI, OpenCode). `claude-agent-acp`
 * is an ACP server with no version flag: it is only looked up on PATH, never started.
 */
export const VERSION_FLAG_PRESETS: ReadonlySet<string> = new Set(['gemini', 'opencode']);

/** Runs `file args` without a shell, stdin closed, bounded; resolves stdout or rejects. */
export type DetectExec = (file: string, args: string[], o: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<string>;

const defaultExec: DetectExec = (file, args, o) =>
  new Promise((resolve, reject) => {
    const child = execFile(file, args, { env: o.env, timeout: o.timeoutMs, killSignal: 'SIGKILL', windowsHide: true, windowsVerbatimArguments: isCmdLine(file, args), maxBuffer: 64 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout)),
    );
    child.stdin?.end();
  });

type AcpModule = {
  acpRuntime: (o: Record<string, unknown>) => Runtime;
  acpPreset: (id: string) => { installHint: string; command: string[] } | undefined;
  acpCapabilities: (init: null, modes: null, mcp: 'auto', preset?: unknown) => unknown;
};

/**
 * A detection-only view of an ACP runtime, for `uncage doctor` and `uncage runtimes list`: the same
 * meta as the agent's runtime (built by `@uncage/runtime-acp`, which spawns nothing), but `probe()`
 * only looks the command up on PATH and, for Gemini CLI and OpenCode, runs `<cmd> --version` (stdin
 * closed, 3 s, like the Claude Code and Codex probes). The ACP agent itself (`gemini --acp`,
 * `opencode acp`, a custom command) is never started: no `initialize`, no session. Its capabilities
 * are the ones known before a handshake; `run()` refuses.
 */
export function detectOnlyAcpRuntime(
  mod: AcpModule,
  options: Record<string, unknown>,
  o: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; exec?: DetectExec },
): Runtime {
  const real = mod.acpRuntime(options);
  const presetId = typeof options.preset === 'string' ? options.preset : undefined;
  const preset = presetId === undefined ? undefined : mod.acpPreset(presetId);
  const command = (options.command as string[] | undefined) ?? preset?.command ?? [];
  const name = real.meta.displayName;
  const exec = o.exec ?? defaultExec;
  async function probe(): Promise<RuntimeProbe> {
    const exe = command[0] ? await findCommand(command[0], { env: o.env, platform: o.platform }).catch(() => null) : null;
    if (exe === null) return { available: false, login: 'unknown', reason: `${name} was not found (${command[0] ?? 'no command'})`, ...(preset && { hint: preset.installHint }) };
    if (presetId === undefined || !VERSION_FLAG_PRESETS.has(presetId)) return { available: true, login: 'unknown' };
    try {
      const cmd = await resolveCommand(exe, ['--version'], { env: o.env, platform: o.platform });
      if (!cmd) return { available: true, login: 'unknown' };
      const version = /\d+\.\d+\.\d+\S*/.exec(await exec(cmd.file, cmd.args, { env: o.env, timeoutMs: DETECT_VERSION_TIMEOUT_MS }))?.[0];
      return { available: true, login: 'unknown', ...(version && { version }) };
    } catch {
      // Found on PATH; the version is unknown (the agent's first run says whether it works).
      return { available: true, login: 'unknown' };
    }
  }
  return {
    meta: real.meta,
    probe,
    capabilities: async () => mod.acpCapabilities(null, null, 'auto', preset) as Awaited<ReturnType<Runtime['capabilities']>>,
    run: () => {
      throw new Error(`${name}: a detection-only runtime (uncage doctor / runtimes) cannot run`);
    },
  } as Runtime;
}

/** The `@uncage/runtime-acp` options of a config entry (as the agent's `runtimeSources` passes them). */
export function acpEntryOptions(entry: AcpConfigEntry): Record<string, unknown> {
  if ('preset' in entry) return { preset: entry.preset };
  return { id: entry.id, displayName: entry.displayName, command: entry.command, ...(entry.env && { env: entry.env }) };
}
