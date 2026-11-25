import { launchdService } from './launchd.js';
import { schtasksService } from './schtasks.js';
import { instanceId } from './spec.js';
import { systemdService } from './systemd.js';
import type { AgentService, ServiceDeps, ServiceKind, ServiceStatus } from './types.js';

export type { AgentService, InstallResult, ServiceDeps, ServiceKind, ServiceSpec, ServiceStatus } from './types.js';
export { instanceId, sameSpec, serviceNames, servicePath, serviceSpec } from './spec.js';
export { LAUNCHD_LABEL, launchdPlist, launchdService, parsePlist, plistPath } from './launchd.js';
export { SYSTEMD_UNIT, parseSystemdUnit, systemdService, systemdUnit, systemdUnitPath } from './systemd.js';
export { TASK_NAME, parseTaskXml, schtasksService, taskXml, winQuote, winSplit } from './schtasks.js';

export const NO_MANAGER =
  'This computer has no per-user service manager (systemd --user is not running), so the agent cannot run as a service here. ' +
  'Run it in a terminal (for example in tmux or screen): uncage agent --foreground';

export const NO_CUSTOM_HOME_TASK =
  'With UNCAGE_HOME set, the Windows service is not available (a scheduled task cannot carry UNCAGE_HOME). ' +
  'Run the agent in a terminal: uncage agent --foreground';

/** No service manager: every action is refused with `detail`, status says not installed. */
export function noneService(detail: string = NO_MANAGER): AgentService & { detail: string } {
  const status: ServiceStatus = { kind: 'none', installed: false, running: false, pid: null, unitPath: null, spec: null, detail };
  return {
    kind: 'none',
    name: '',
    detail,
    install: () => Promise.reject(new Error(detail)),
    uninstall: async () => ({ removed: false }),
    start: async () => false,
    stop: async () => false,
    restart: async () => false,
    status: async () => ({ ...status }),
  };
}

/**
 * Which service manager runs the agent here: macOS launchd; Linux systemd when
 * `systemctl --user show-environment` succeeds (a user manager runs), else none; Windows Task
 * Scheduler; anything else none.
 */
export async function detectServiceKind(d: Pick<ServiceDeps, 'platform' | 'exec'>): Promise<ServiceKind> {
  if (d.platform === 'darwin') return 'launchd';
  if (d.platform === 'win32') return 'schtasks';
  if (d.platform === 'linux') {
    try {
      await d.exec('systemctl', ['--user', 'show-environment']);
      return 'systemd';
    } catch {
      return 'none';
    }
  }
  return 'none';
}

/** The agent service of this computer. */
export async function agentService(d: ServiceDeps): Promise<AgentService> {
  switch (await detectServiceKind(d)) {
    case 'launchd':
      return launchdService(d);
    case 'systemd':
      return systemdService(d);
    case 'schtasks':
      return instanceId(d.env, d.osHome) !== null ? noneService(NO_CUSTOM_HOME_TASK) : schtasksService(d);
    default:
      return noneService();
  }
}
