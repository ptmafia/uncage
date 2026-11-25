import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { assertDefinitionValues, instanceId, sameSpec, serviceNames, unitEnv } from './spec.js';
import type { AgentService, ServiceDeps, ServiceSpec, ServiceStatus } from './types.js';

export const SYSTEMD_UNIT = 'uncage-agent.service';

/**
 * `$XDG_CONFIG_HOME/systemd/user/<unit>`, else `~/.config/systemd/user/<unit>` (systemd.unit(5)): the
 * user manager only reads units from there, so a custom `UNCAGE_HOME` install puts its suffixed
 * unit (`uncage-agent-<id>.service`) there too.
 */
export function systemdUnitPath(osHome: string, env: NodeJS.ProcessEnv, unit: string = SYSTEMD_UNIT): string {
  const base = env.XDG_CONFIG_HOME && posix.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : posix.join(osHome, '.config');
  return posix.join(base, 'systemd', 'user', unit);
}

/** `%` starts a specifier in every unit setting: `%%` is a literal percent. */
const spec_ = (s: string): string => s.replace(/%/g, '%%');
const unspec = (s: string): string => s.replace(/%%/g, '%');

/** One double-quoted word: `\` and `"` escaped, `%` → `%%`; in ExecStart also `$` → `$$` (no variable expansion). */
function quote(s: string, exec: boolean): string {
  const q = spec_(s.replace(/\\/g, '\\\\').replace(/"/g, '\\"'));
  return `"${exec ? q.replace(/\$/g, '$$$$') : q}"`;
}

/** Splits a line of double-quoted (or bare) words, undoing `quote`. */
function words(line: string, exec: boolean): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i++;
    if (i >= line.length) break;
    let w = '';
    if (line[i] === '"') {
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === '\\' && i + 1 < line.length) {
          w += line[i + 1];
          i += 2;
        } else w += line[i++];
      }
      i++; // closing quote
    } else {
      while (i < line.length && line[i] !== ' ' && line[i] !== '\t') w += line[i++];
    }
    w = unspec(w);
    out.push(exec ? w.replace(/\$\$/g, '$') : w);
  }
  return out;
}

/**
 * The user unit: `ExecStart="<node>" "<bin.js>" "agent" "--foreground"`, restarted on failure after
 * 10 s (a clean exit stays stopped), logs appended to `<logsDir>/agent(.err).log`, started with the
 * user manager (`WantedBy=default.target`). `Environment=` holds only PATH, HOME and UNCAGE_HOME.
 */
export function systemdUnit(spec: ServiceSpec): string {
  assertDefinitionValues(spec, 'systemd');
  const exec = [spec.nodePath, spec.cliEntry, ...spec.args].map((a) => quote(a, true)).join(' ');
  const env = unitEnv(spec)
    .map(([k, v]) => quote(`${k}=${v}`, false))
    .join(' ');
  return `# Written by "uncage service install". Remove with "uncage service uninstall".
[Unit]
Description=Uncage agent

[Service]
Type=simple
ExecStart=${exec}
WorkingDirectory=${spec_(spec.workingDir)}
Environment=${env}
Restart=on-failure
RestartSec=10
StandardOutput=append:${spec_(posix.join(spec.logsDir, 'agent.log'))}
StandardError=append:${spec_(posix.join(spec.logsDir, 'agent.err.log'))}

[Install]
WantedBy=default.target
`;
}

/** Reads a spec back from a unit written by `systemdUnit` (null when it is not one). */
export function parseSystemdUnit(text: string): ServiceSpec | null {
  const get = (key: string): string | undefined => new RegExp(`^${key}=(.*)$`, 'm').exec(text)?.[1];
  const execStart = get('ExecStart');
  const out = get('StandardOutput');
  const workingDir = get('WorkingDirectory');
  if (!execStart || !out?.startsWith('append:') || workingDir === undefined) return null;
  const argv = words(execStart, true);
  if (argv.length < 2) return null;
  const env: Record<string, string> = {};
  for (const w of words(get('Environment') ?? '', false)) {
    const i = w.indexOf('=');
    if (i > 0) env[w.slice(0, i)] = w.slice(i + 1);
  }
  return {
    nodePath: argv[0]!,
    cliEntry: argv[1]!,
    args: argv.slice(2),
    env,
    workingDir: unspec(workingDir),
    logsDir: posix.dirname(unspec(out.slice('append:'.length))),
  };
}

/** `loginctl show-user <user> -p Linger` → true / false; null when loginctl cannot tell. */
export async function lingerEnabled(d: Pick<ServiceDeps, 'exec' | 'env' | 'username'>): Promise<boolean | null> {
  const user = d.username ?? d.env.USER ?? d.env.LOGNAME;
  if (!user) return null;
  try {
    const { stdout } = await d.exec('loginctl', ['show-user', user, '-p', 'Linger']);
    const v = /^Linger=(yes|no)\s*$/m.exec(stdout)?.[1];
    return v === undefined ? null : v === 'yes';
  } catch {
    return null;
  }
}

/** Linux: a systemd user unit, `systemctl --user`. */
export function systemdService(d: ServiceDeps): AgentService {
  const unit = serviceNames(instanceId(d.env, d.osHome)).systemdUnit;
  const path = systemdUnitPath(d.osHome ?? homedir(), d.env, unit);
  const ctl = (...args: string[]) => d.exec('systemctl', ['--user', ...args]);
  const read = () => readFile(path, 'utf8').catch(() => null);
  return {
    kind: 'systemd',
    name: unit,
    async install(spec) {
      const text = await read();
      const previous = text === null ? null : parseSystemdUnit(text);
      if (sameSpec(previous, spec)) {
        await ctl('enable', '--now', unit);
        return { unitPath: path, change: 'unchanged', notes: [] };
      }
      const unitText = systemdUnit(spec);
      await mkdir(posix.dirname(path), { recursive: true });
      await mkdir(spec.logsDir, { recursive: true, mode: 0o700 });
      await writeFile(path, unitText, { mode: 0o644 });
      await ctl('daemon-reload');
      await ctl('enable', '--now', unit);
      // A running agent from the old unit is replaced by one from the new unit.
      if (text !== null) await ctl('restart', unit);
      const notes: string[] = [];
      if ((await lingerEnabled(d)) === false) {
        const user = d.username ?? d.env.USER ?? '$USER';
        notes.push(`The agent stops when you log out. To keep it running: loginctl enable-linger ${user}`);
      }
      return { unitPath: path, change: text === null ? 'installed' : 'replaced', notes };
    },
    async uninstall() {
      if ((await read()) === null) return { removed: false };
      await ctl('disable', '--now', unit).catch(() => undefined);
      await rm(path, { force: true });
      await ctl('daemon-reload').catch(() => undefined);
      return { removed: true };
    },
    async start() {
      if ((await read()) === null) return false;
      await ctl('start', unit);
      return true;
    },
    async stop() {
      if ((await read()) === null) return false;
      await ctl('stop', unit);
      return true;
    },
    async restart() {
      if ((await read()) === null) return false;
      await ctl('restart', unit);
      return true;
    },
    async status(): Promise<ServiceStatus> {
      const text = await read();
      if (text === null) return { kind: 'systemd', installed: false, running: false, pid: null, unitPath: null, spec: null };
      const { stdout } = await ctl('show', unit, '-p', 'ActiveState', '-p', 'MainPID').catch((e: { stdout?: string }) => ({ stdout: e.stdout ?? '' }));
      const state = /^ActiveState=(.*)$/m.exec(stdout)?.[1]?.trim() ?? 'unknown';
      const pid = Number(/^MainPID=(\d+)$/m.exec(stdout)?.[1] ?? 0);
      const running = state === 'active';
      return {
        kind: 'systemd',
        installed: true,
        running,
        pid: running && pid > 0 ? pid : null,
        unitPath: path,
        spec: parseSystemdUnit(text),
        ...(!running && { detail: state }),
      };
    },
  };
}
