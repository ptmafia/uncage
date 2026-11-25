import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentDir, importRuntime, type RuntimeSource } from '@uncage/agent';
import type { RuntimeMeta } from '@uncage/protocol';
import { acpEntryOptions, detectOnlyAcpRuntime, type DetectExec } from './acp-detect.js';
import type { AcpConfigEntry, CliConfig, ExtraRuntimeConfig } from './config.js';

/** Resolves a bare module specifier from this CLI (its own and its optional dependencies). */
export function resolveFromCli(specifier: string): string {
  try {
    return import.meta.resolve(specifier);
  } catch (e) {
    throw new Error(`${specifier} is not installed next to @uncage/cli (${e instanceof Error ? e.message : String(e)}). Reinstall it with: npm i -g @uncage/cli`, {
      cause: e,
    });
  }
}

/** A source that imports `specifier` only when loaded (a missing optional package makes only that runtime unavailable). */
function lazySource(id: string, specifier: () => string, o: { exportName?: string; options?: unknown } = {}): RuntimeSource {
  return {
    id,
    load: async () => importRuntime(id, specifier(), o).load(),
  };
}

/** `runtimeSources` for `uncage doctor` / `runtimes list`: ACP agents are detected (PATH, `--version`), never started. */
export type DetectOptions = { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; exec?: DetectExec };

function acpSource(entry: AcpConfigEntry, detect?: DetectOptions): RuntimeSource {
  if (detect) {
    const id = 'preset' in entry ? `acp-${entry.preset}` : entry.id;
    return {
      id,
      load: async () => {
        const mod = (await import(resolveFromCli('@uncage/runtime-acp'))) as Parameters<typeof detectOnlyAcpRuntime>[0];
        return detectOnlyAcpRuntime(mod, acpEntryOptions(entry), detect);
      },
    };
  }
  if ('preset' in entry) return lazySource(`acp-${entry.preset}`, () => resolveFromCli('@uncage/runtime-acp'), { options: { preset: entry.preset } });
  return lazySource(entry.id, () => resolveFromCli('@uncage/runtime-acp'), {
    options: { id: entry.id, displayName: entry.displayName, command: entry.command, ...(entry.env && { env: entry.env }) },
  });
}

/** Where an `extra` module comes from: a `file:` URL, an absolute path, a path relative to `~/.uncage`, or a package name. */
export function extraSpecifier(module: string, home?: string): string {
  if (module.startsWith('file:')) return module;
  if (isAbsolute(module)) return pathToFileURL(module).href;
  if (module.startsWith('./') || module.startsWith('../')) {
    if (home === undefined) throw new Error(`runtimes.extra module ${module} is relative, but no home was given to resolve it against`);
    return pathToFileURL(resolve(agentDir(home), module)).href;
  }
  return resolveFromCli(module);
}

function extraSource(entry: ExtraRuntimeConfig, home?: string): RuntimeSource {
  return lazySource(entry.id, () => extraSpecifier(entry.module, home), {
    ...(entry.export && { exportName: entry.export }),
    ...(entry.options !== undefined && { options: entry.options }),
  });
}

/**
 * The runtimes the agent offers (spec §7.3): Claude Code and Codex (the CLI's optional dependencies
 * `@uncage/runtime-claude` / `-codex`) unless disabled, each `runtimes.acp` entry (`@uncage/runtime-acp`,
 * a preset or a custom command), then each `runtimes.extra` module. Every source is lazy: a package
 * that is missing or fails to load makes only that runtime unavailable. With `detect` (doctor and
 * `runtimes list`), ACP agents are only detected: never started without a run.
 */
export function runtimeSources(config: CliConfig, o: { home?: string; detect?: DetectOptions } = {}): RuntimeSource[] {
  const r = config.runtimes;
  return [
    ...(r.claude.enabled ? [lazySource('claude', () => resolveFromCli('@uncage/runtime-claude'))] : []),
    ...(r.codex.enabled ? [lazySource('codex', () => resolveFromCli('@uncage/runtime-codex'))] : []),
    ...r.acp.map((e) => acpSource(e, o.detect)),
    ...r.extra.map((e) => extraSource(e, o.home)),
  ];
}

/** The metas of the sources that load (for the daemon's minimal environment); failures are skipped. */
export async function runtimeMetas(sources: RuntimeSource[]): Promise<RuntimeMeta[]> {
  const loaded = await Promise.all(sources.map((s) => s.load().then((rt) => rt.meta, () => null)));
  return loaded.filter((m): m is RuntimeMeta => m !== null);
}
