import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { assertDefinitionValues, instanceId, sameSpec, serviceNames, unitEnv } from './spec.js';
import type { AgentService, ServiceDeps, ServiceSpec, ServiceStatus } from './types.js';

export const LAUNCHD_LABEL = 'dev.uncage.agent';

/**
 * `<home>/Library/LaunchAgents/<label>.plist`, where home is the Uncage home: the user's own
 * (`~/Library/LaunchAgents/dev.uncage.agent.plist`), or a custom `UNCAGE_HOME`, whose unit stays
 * inside it (a suffixed label; it runs until logout, launchd only reloads `~/Library/LaunchAgents`).
 */
export const plistPath = (home: string, label: string = LAUNCHD_LABEL): string => posix.join(home, 'Library', 'LaunchAgents', `${label}.plist`);

const xml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const unxml = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');

/**
 * The launchd user agent running `<node> <bin.js> agent --foreground`: starts at login (RunAtLoad),
 * restarted by launchd when it exits with a failure (KeepAlive.SuccessfulExit = false), not after a
 * clean exit (`uncage service stop`, SIGTERM). Logs go to `<logsDir>/agent(.err).log`.
 */
export function launchdPlist(spec: ServiceSpec, label: string = LAUNCHD_LABEL): string {
  assertDefinitionValues(spec, 'launchd');
  const args = [spec.nodePath, spec.cliEntry, ...spec.args].map((a) => `    <string>${xml(a)}</string>`).join('\n');
  const env = unitEnv(spec)
    .map(([k, v]) => `    <key>${k}</key>\n    <string>${xml(v)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>WorkingDirectory</key>
  <string>${xml(spec.workingDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(posix.join(spec.logsDir, 'agent.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(posix.join(spec.logsDir, 'agent.err.log'))}</string>
</dict>
</plist>
`;
}

/** The `<string>` after `<key>name</key>` (first match), unescaped. */
function keyString(text: string, name: string): string | undefined {
  const m = new RegExp(`<key>${name}</key>\\s*<string>([^<]*)</string>`).exec(text);
  return m ? unxml(m[1]!) : undefined;
}

/** Reads a spec back from a plist written by `launchdPlist` (null when it is not one). */
export function parsePlist(text: string): ServiceSpec | null {
  const arr = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
  if (!arr) return null;
  const argv = [...arr.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unxml(m[1]!));
  const envText = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1] ?? '';
  const out = keyString(text, 'StandardOutPath');
  const workingDir = keyString(text, 'WorkingDirectory');
  if (argv.length < 2 || !out || workingDir === undefined) return null;
  const env: Record<string, string> = {};
  for (const m of envText.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)) env[unxml(m[1]!)] = unxml(m[2]!);
  return { nodePath: argv[0]!, cliEntry: argv[1]!, args: argv.slice(2), env, workingDir, logsDir: posix.dirname(out) };
}

/** `launchctl print` output → whether it runs and its pid. */
export function parseLaunchctlPrint(stdout: string): { running: boolean; pid: number | null } {
  const running = /^\s*state = running\s*$/m.test(stdout);
  const pid = /^\s*pid = (\d+)\s*$/m.exec(stdout)?.[1];
  return { running, pid: pid ? Number(pid) : null };
}

const why = (e: unknown): string => (e as { stderr?: string }).stderr?.trim() || (e as Error).message;

/** macOS: a launchd user agent, domain `gui/<uid>`. */
export function launchdService(d: ServiceDeps): AgentService {
  const uid = d.uid ?? process.getuid?.() ?? 501;
  const label = serviceNames(instanceId(d.env, d.osHome)).launchdLabel;
  const path = plistPath(d.home, label);
  const domain = `gui/${uid}`;
  const target = `${domain}/${label}`;
  const launchctl = (...args: string[]) => d.exec('launchctl', args);
  const loaded = (): Promise<{ running: boolean; pid: number | null } | null> =>
    launchctl('print', target).then(
      ({ stdout }) => parseLaunchctlPrint(stdout),
      () => null,
    );
  const installed = async () => (await readFile(path, 'utf8').catch(() => null)) !== null;
  /** `bootout` returns before launchd has let go of the label: wait (up to 5 s) until it has. */
  const bootout = async () => {
    await launchctl('bootout', target).catch(() => undefined);
    for (let i = 0; i < 50 && (await loaded()) !== null; i++) await new Promise((r) => setTimeout(r, 100));
  };
  const bootstrap = async () => {
    try {
      await launchctl('bootstrap', domain, path);
    } catch (e) {
      throw new Error(`launchctl bootstrap failed: ${why(e)}`, { cause: e });
    }
  };

  return {
    kind: 'launchd',
    name: label,
    async install(spec) {
      const text = await readFile(path, 'utf8').catch(() => null);
      const previous = text === null ? null : parsePlist(text);
      if (sameSpec(previous, spec)) {
        const state = await loaded();
        if (state === null) await bootstrap();
        else if (!state.running) await launchctl('kickstart', target).catch(() => undefined);
        return { unitPath: path, change: 'unchanged', notes: [] };
      }
      await mkdir(posix.dirname(path), { recursive: true });
      await mkdir(spec.logsDir, { recursive: true, mode: 0o700 });
      await writeFile(path, launchdPlist(spec, label), { mode: 0o644 });
      // An agent from the old definition stops before the new one loads (bootout fails when none is loaded).
      await bootout();
      await bootstrap();
      return { unitPath: path, change: text === null ? 'installed' : 'replaced', notes: [] };
    },
    async uninstall() {
      await bootout();
      try {
        await rm(path);
        return { removed: true };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { removed: false };
        throw e;
      }
    },
    async start() {
      if (!(await installed())) return false;
      const state = await loaded();
      if (state === null) await bootstrap();
      else if (!state.running) await launchctl('kickstart', target);
      return true;
    },
    /** `bootout`: unloaded until `uncage service start` or the next login. */
    async stop() {
      if (!(await installed())) return false;
      await bootout();
      return true;
    },
    async restart() {
      if (!(await installed())) return false;
      if ((await loaded()) === null) await bootstrap();
      else await launchctl('kickstart', '-k', target);
      return true;
    },
    async status(): Promise<ServiceStatus> {
      const text = await readFile(path, 'utf8').catch(() => null);
      if (text === null) return { kind: 'launchd', installed: false, running: false, pid: null, unitPath: null, spec: null };
      const state = await loaded();
      return {
        kind: 'launchd',
        installed: true,
        running: state?.running ?? false,
        pid: state?.running ? state.pid : null,
        unitPath: path,
        spec: parsePlist(text),
        ...(state === null && { detail: 'not loaded (run: uncage service start)' }),
      };
    },
  };
}
