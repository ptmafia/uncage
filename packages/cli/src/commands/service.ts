import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { agentLockHolder, defaultExec, type ExecFn } from '@uncage/agent';
import { resolveHome } from '../context.js';
import { CliError, EXIT, errorMessage, usageError, type Io } from '../output.js';
import { agentService, instanceId, serviceNames, serviceSpec, type AgentService, type ServiceStatus } from '../service/index.js';
import { registerUrlHandler, unregisterUrlHandler, type RegisterResult } from '../service/url-handler.js';
import type { Command } from './types.js';

export const SERVICE_HELP = `uncage service - run the agent of this computer in the background

Usage:
  uncage service install     Install the agent as a service and start it (it starts at every login),
                             and the uncage:// link handler (one-click connect from a website).
  uncage service uninstall   Stop it and remove the service and the link handler (config and sites stay).
  uncage service status      Whether it is installed and running, its process id and unit file.
  uncage service start | stop | restart

Options:
  --json       Print the result as JSON.
  -h, --help   Show this help.

The service runs "<node> <this CLI> agent --foreground" with the Node that runs this command: run
"uncage service install" again after changing Node or reinstalling the CLI (it replaces a unit whose
paths differ and restarts it). macOS: launchd (~/Library/LaunchAgents/dev.uncage.agent.plist),
Linux: systemd --user (~/.config/systemd/user/uncage-agent.service), Windows: the scheduled task
"Uncage Agent", at logon. Logs: ~/.uncage/logs. Restarted when it crashes. "install" exits 1 when
the agent has not started within 10 s (see the logs).

With UNCAGE_HOME set, everything is named for that home (dev.uncage.agent.<id>, uncage-<id>://)
so it never replaces your own install; on macOS its unit stays inside UNCAGE_HOME (it runs until
you log out).`;

/** What `uncage service` takes from its surroundings (tests replace them). */
export type ServiceCommandDeps = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exec?: ExecFn;
  /** The OS user's home (default `os.homedir()`). */
  osHome?: string;
  uid?: number;
  /** The Node the unit pins (default `process.execPath`). */
  execPath?: string;
  /** The CLI entry the unit pins (default `process.argv[1]`). */
  argv1?: string;
  /** The service of this computer (default `agentService`). */
  service?: () => Promise<AgentService>;
  /** The link handler (default the OS's). */
  urlHandler?: { register: (spec: Awaited<ReturnType<typeof serviceSpec>>) => Promise<RegisterResult>; unregister: () => Promise<{ removed: boolean }> };
  /** How long start/restart wait to see the agent running (default 5 s). */
  waitMs?: number;
  /** How long install waits for the service's agent to hold the agent lock (default 10 s). */
  installWaitMs?: number;
  /** The pid holding this home's agent lock (default `agentLockHolder`). */
  lockHolder?: () => Promise<number | null>;
};

type Env = { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; exec: ExecFn; home: string; osHome: string };

function envOf(d: ServiceCommandDeps): Env {
  const env = d.env ?? process.env;
  return { env, platform: d.platform ?? process.platform, exec: d.exec ?? defaultExec, home: resolveHome(env), osHome: d.osHome ?? homedir() };
}

/** The service of this computer for `d`. */
export function serviceOf(d: ServiceCommandDeps = {}): Promise<AgentService> {
  if (d.service) return d.service();
  const e = envOf(d);
  return agentService({ platform: e.platform, home: e.home, osHome: e.osHome, env: e.env, exec: e.exec, ...(d.uid !== undefined && { uid: d.uid }) });
}

/** `status()` with the pid filled from the agent lock when the manager does not say. */
export async function serviceStatus(d: ServiceCommandDeps = {}): Promise<ServiceStatus> {
  const st = await (await serviceOf(d)).status();
  if (st.running && st.pid === null) return { ...st, pid: await agentLockHolder(envOf(d).home) };
  return st;
}

const MANAGERS = { launchd: 'launchd', systemd: 'systemd --user', schtasks: 'Task Scheduler', none: 'none' } as const;

function statusLines(st: ServiceStatus): string[] {
  if (!st.installed) return [st.detail ?? 'The background agent is not installed. Install it with: uncage service install'];
  const state = st.running === null ? 'state unknown' : st.running ? `running${st.pid !== null ? ` (pid ${st.pid})` : ''}` : 'not running';
  const lines = [`The background agent is installed (${MANAGERS[st.kind]}) and ${state}.`, `Unit: ${st.unitPath}`];
  if (st.spec) lines.push(`Runs: ${[st.spec.nodePath, st.spec.cliEntry, ...st.spec.args].join(' ')}`, `Logs: ${st.spec.logsDir}`);
  if (st.detail) lines.push(`Detail: ${st.detail}`);
  if (st.running === false) lines.push('Start it with: uncage service start');
  return lines;
}

const notInstalled = (): CliError => new CliError('service_not_installed', 'The background agent is not installed. Install it with: uncage service install');

async function waitRunning(d: ServiceCommandDeps): Promise<ServiceStatus> {
  const until = Date.now() + (d.waitMs ?? 5000);
  for (;;) {
    const st = await serviceStatus(d);
    if (st.running !== false || Date.now() >= until) return st;
    await new Promise((r) => setTimeout(r, 250));
  }
}

const lockHolderOf = (d: ServiceCommandDeps): (() => Promise<number | null>) => d.lockHolder ?? (() => agentLockHolder(envOf(d).home));

/**
 * After install: waits (default 10 s) until the service runs and its process holds the agent lock,
 * i.e. the agent really started. `up: false` with the last status when it did not.
 */
async function waitAgentUp(d: ServiceCommandDeps): Promise<{ up: boolean; st: ServiceStatus }> {
  const until = Date.now() + (d.installWaitMs ?? 10_000);
  const holder = lockHolderOf(d);
  for (;;) {
    const st = await serviceStatus(d);
    const pid = await holder();
    if (st.running === true && pid !== null && (st.pid === null || st.pid === pid)) return { up: true, st: { ...st, pid } };
    if (Date.now() >= until) return { up: false, st };
    await new Promise((r) => setTimeout(r, 250));
  }
}

export function serviceCommand(d: ServiceCommandDeps = {}): Command {
  return {
    name: 'service',
    summary: 'Run the agent in the background (install, uninstall, status, start, stop, restart).',
    help: SERVICE_HELP,
    async run(argv: string[], io: Io) {
      let parsed;
      try {
        parsed = parseArgs({ args: argv, options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: true, strict: true });
      } catch (e) {
        throw usageError(`${errorMessage(e)}\n\n${SERVICE_HELP}`);
      }
      const { values, positionals } = parsed;
      if (values.help) {
        io.out(SERVICE_HELP);
        return EXIT.ok;
      }
      const [action, ...extra] = positionals;
      if (action === undefined || extra.length > 0) throw usageError(SERVICE_HELP);
      const json = values.json === true;
      const print = (obj: unknown, lines: string[]) => io.out(json ? JSON.stringify(obj, null, 2) : lines.join('\n'));
      const e = envOf(d);
      const handler = d.urlHandler ?? {
        register: (spec) => registerUrlHandler({ platform: e.platform, home: e.home, osHome: e.osHome, exec: e.exec, env: e.env, spec }),
        unregister: () => unregisterUrlHandler({ platform: e.platform, home: e.home, osHome: e.osHome, exec: e.exec, env: e.env }),
      };

      switch (action) {
        case 'install': {
          const svc = await serviceOf(d);
          if (svc.kind === 'none') throw new CliError('no_service_manager', (await svc.status()).detail ?? 'No service manager on this computer.');
          const spec = await serviceSpec({
            home: e.home,
            execPath: d.execPath ?? process.execPath,
            argv1: d.argv1 ?? process.argv[1] ?? '',
            env: e.env,
            platform: e.platform,
            osHome: e.osHome,
          });
          const before = await svc.status();
          const holder = await lockHolderOf(d)();
          let result;
          try {
            result = await svc.install(spec);
          } catch (err) {
            throw new CliError('service_install_failed', `Could not install the background agent: ${errorMessage(err)}`);
          }
          // The service is in place: a handler the OS refuses is a note, not a failed install.
          const link = await handler.register(spec).catch(
            (err: unknown): RegisterResult => ({ registered: false, scheme: serviceNames(instanceId(e.env, e.osHome)).urlScheme, location: '', notes: [`The uncage:// link handler was not registered: ${errorMessage(err)}`] }),
          );
          const notes = [...result.notes, ...link.notes];
          if (holder !== null && !before.running) {
            notes.push(`An agent already runs outside the service (pid ${holder}); the service's agent takes over once you stop it.`);
          }
          const head =
            result.change === 'unchanged'
              ? `The background agent is already installed with these paths (${result.unitPath}); it is started.`
              : result.change === 'replaced'
                ? `Replaced the background agent's unit (its paths differed) and restarted it: ${result.unitPath}`
                : `Installed the background agent: ${result.unitPath}. It runs now and at every login.`;
          const { up, st } = await waitAgentUp(d);
          // An agent started outside the service keeps the lock: the service's agent cannot start yet (noted above).
          const outside = !up && holder !== null && !before.running;
          print({ action, change: result.change, unitPath: result.unitPath, running: up, pid: up ? st.pid : null, urlHandler: link, notes, ...(!up && { logsDir: spec.logsDir }) }, [
            head,
            ...(up ? [`It is running (pid ${st.pid}).`] : []),
            link.registered ? `${link.scheme}:// links now open "uncage connect" (${link.location}).` : `${link.scheme}:// links are not handled here.`,
            ...notes,
          ]);
          if (up || outside) return EXIT.ok;
          io.err(
            `The background agent is installed but did not start within ${Math.round((d.installWaitMs ?? 10_000) / 1000)} s. See the logs in ${spec.logsDir}, then: uncage service status`,
          );
          return EXIT.error;
        }
        case 'uninstall': {
          const svc = await serviceOf(d);
          const { removed } = await svc.uninstall();
          const link = await handler.unregister();
          print({ action, removed, urlHandlerRemoved: link.removed }, [
            removed ? 'Stopped and removed the background agent.' : 'The background agent is not installed; nothing to remove.',
            ...(link.removed ? ['Removed the uncage:// link handler.'] : []),
            ...(removed ? ['Your sites and settings stay; run the agent in a terminal with: uncage agent'] : []),
          ]);
          return EXIT.ok;
        }
        case 'status': {
          const st = await serviceStatus(d);
          print({ kind: st.kind, installed: st.installed, running: st.running, pid: st.pid, unitPath: st.unitPath, ...(st.spec && { spec: st.spec }), ...(st.detail && { detail: st.detail }) }, statusLines(st));
          return EXIT.ok;
        }
        case 'start':
        case 'restart': {
          const svc = await serviceOf(d);
          if (!(await (action === 'start' ? svc.start() : svc.restart()))) throw notInstalled();
          const st = await waitRunning(d);
          print({ action, running: st.running, pid: st.pid }, [
            st.running
              ? `${action === 'start' ? 'Started' : 'Restarted'} the background agent${st.pid !== null ? ` (pid ${st.pid})` : ''}.`
              : `Asked the service to ${action} the agent, but it is not running yet; see: uncage service status`,
          ]);
          return EXIT.ok;
        }
        case 'stop': {
          const svc = await serviceOf(d);
          if (!(await svc.stop())) throw notInstalled();
          print({ action, running: false }, ['Stopped the background agent. It starts again at your next login, or with: uncage service start']);
          return EXIT.ok;
        }
        default:
          throw usageError(`Unknown action "${action}".\n\n${SERVICE_HELP}`);
      }
    },
  };
}
