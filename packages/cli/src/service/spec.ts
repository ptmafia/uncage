import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { testFileStoreRequested } from '../context.js';
import type { ServiceSpec } from './types.js';

/** Path helpers for the target platform (service definitions use its separators, whatever the host). */
export const pathFor = (platform: NodeJS.Platform): typeof posix => (platform === 'win32' ? win32 : posix);

/**
 * The id of a custom `UNCAGE_HOME` install (8 hex digits of its path), null for the user's own home.
 * Every OS name the service and the link handler register carries it (`dev.uncage.agent.<id>`,
 * `uncage-agent-<id>.service`, the `uncage-<id>://` scheme), so an install for another home (tests,
 * a second profile) never replaces or removes the user's own.
 */
export function instanceId(env: NodeJS.ProcessEnv, osHome: string = homedir()): string | null {
  const h = env.UNCAGE_HOME;
  if (!h || h === osHome) return null;
  return createHash('sha256').update(h).digest('hex').slice(0, 8);
}

/** The names a service install registers, for the user's own home or a custom `UNCAGE_HOME` (`id`). */
export function serviceNames(id: string | null) {
  return {
    launchdLabel: id ? `dev.uncage.agent.${id}` : 'dev.uncage.agent',
    systemdUnit: id ? `uncage-agent-${id}.service` : 'uncage-agent.service',
    taskName: id ? `Uncage Agent ${id}` : 'Uncage Agent',
    urlScheme: id ? `uncage-${id}` : 'uncage',
    macBundleId: id ? `dev.uncage.connect.${id}` : 'dev.uncage.connect',
    desktopFile: id ? `uncage-connect-${id}.desktop` : 'uncage-connect.desktop',
  };
}

/**
 * PATH entries that vanish or change meaning after this shell exits: fnm's per-shell
 * `fnm_multishells/<id>` links. The service PATH never keeps them.
 */
const EPHEMERAL = /[\\/]fnm_multishells[\\/]/i;

/** Windows env lookup is case-insensitive (`Path`). */
function envPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return env.PATH ?? '';
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  return key ? (env[key] ?? '') : '';
}

/**
 * The service PATH: the pinned Node's folder first (so `#!/usr/bin/env node` scripts such as npm
 * agent shims run with it), then the installing shell's PATH without ephemeral, relative or duplicate entries.
 */
export function servicePath(nodePath: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const p = pathFor(platform);
  const sep = platform === 'win32' ? ';' : ':';
  const fallback = platform === 'win32' ? '' : '/usr/bin:/bin';
  const entries = [p.dirname(nodePath), ...(envPath(env, platform) || fallback).split(sep)];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of entries) {
    const key = platform === 'win32' ? e.toLowerCase() : e;
    // Relative entries would resolve against the service's working directory: dropped.
    if (!e || EPHEMERAL.test(e) || seen.has(key) || !p.isAbsolute(e)) continue;
    seen.add(key);
    out.push(e);
  }
  return out.join(sep);
}

/** The variables a unit may carry, in this order. Nothing else from the installing shell is written. */
export const UNIT_ENV_KEYS = ['PATH', 'HOME', 'UNCAGE_HOME', 'UNCAGE_TEST', 'UNCAGE_SECRET_STORE'] as const;

/**
 * What the service runs: `realpath(execPath) realpath(bin.js) agent --foreground`, with PATH, HOME,
 * `UNCAGE_HOME` when set, and (only with the test hook `UNCAGE_TEST=1 UNCAGE_SECRET_STORE=file`)
 * those two so a test install never touches the OS keychain.
 */
export async function serviceSpec(o: {
  /** The Uncage home (`UNCAGE_HOME`, else the user's). */
  home: string;
  execPath: string;
  /** The CLI entry (`process.argv[1]`: `dist/bin.js` or the npm `uncage` link to it). */
  argv1: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** The OS user's home (`HOME` of the unit). Default `os.homedir()`. */
  osHome?: string;
}): Promise<ServiceSpec> {
  const p = pathFor(o.platform);
  const nodePath = await realpath(o.execPath);
  const cliEntry = await realpath(o.argv1);
  const logsDir = p.join(o.home, '.uncage', 'logs');
  const env: Record<string, string> = { PATH: servicePath(nodePath, o.env, o.platform), HOME: o.osHome ?? homedir() };
  if (o.env.UNCAGE_HOME) env.UNCAGE_HOME = o.home;
  if (testFileStoreRequested(o.env)) Object.assign(env, { UNCAGE_TEST: '1', UNCAGE_SECRET_STORE: 'file' });
  return { nodePath, cliEntry, args: ['agent', '--foreground'], env, workingDir: o.home, logsDir };
}

/** The unit's environment in `UNIT_ENV_KEYS` order (unknown keys dropped). */
export function unitEnv(spec: ServiceSpec): Array<[string, string]> {
  return UNIT_ENV_KEYS.flatMap((k) => (spec.env[k] !== undefined ? [[k, spec.env[k]] as [string, string]] : []));
}

/** Whether two specs run the same thing the same way (an install with an equal spec changes nothing). */
export function sameSpec(a: ServiceSpec | null, b: ServiceSpec): boolean {
  if (!a) return false;
  const env = (s: ServiceSpec) => JSON.stringify(unitEnv(s));
  return (
    a.nodePath === b.nodePath &&
    a.cliEntry === b.cliEntry &&
    a.args.join('\0') === b.args.join('\0') &&
    a.workingDir === b.workingDir &&
    a.logsDir === b.logsDir &&
    env(a) === env(b)
  );
}

/**
 * Values a service definition cannot hold safely. Every manager: no line breaks or NULs (a unit
 * file or a task document would read them as new settings). Windows: no `%` in the program, its
 * arguments or the working folder (Task Scheduler expands `%NAME%` there and has no escape for it).
 */
export function assertDefinitionValues(spec: ServiceSpec, manager: 'launchd' | 'systemd' | 'schtasks'): void {
  const head: Array<[string, string]> = [
    ['Node path', spec.nodePath],
    ['CLI path', spec.cliEntry],
    ...spec.args.map((a, i): [string, string] => [`argument ${i + 1}`, a]),
    ['working folder', spec.workingDir],
  ];
  const fields: Array<[string, string]> = [...head, ['logs folder', spec.logsDir], ...unitEnv(spec)];
  for (const [what, v] of fields) {
    if (/[\r\n\0]/.test(v)) throw new Error(`Cannot install the background agent: the ${what} contains a line break (${JSON.stringify(v)}).`);
  }
  if (manager === 'schtasks') {
    for (const [what, v] of head) {
      if (v.includes('%')) {
        throw new Error(
          `Cannot install the background agent: the ${what} contains "%" (${v}), which Task Scheduler would expand as a variable. ` +
            'Install Node and the CLI in a folder without "%", then run "uncage service install" again.',
        );
      }
    }
  }
}
