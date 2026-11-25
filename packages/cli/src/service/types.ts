import type { ExecFn } from '@uncage/agent';

/** How the background agent is kept running on this computer. */
export type ServiceKind = 'launchd' | 'systemd' | 'schtasks' | 'none';

/** Everything a service definition pins: the exact Node and CLI entry, arguments, environment and folders. */
export interface ServiceSpec {
  /** realpath of the Node binary used at install time (`process.execPath`, never a version-manager shim). */
  nodePath: string;
  /** realpath of the CLI's `dist/bin.js`. */
  cliEntry: string;
  /** `['agent', '--foreground']`. */
  args: string[];
  /**
   * The unit's environment: `PATH` and `HOME`, plus `UNCAGE_HOME` only when it is set. Nothing else
   * (no shell secrets end up in a unit file); the agent re-execs itself with its minimal environment.
   */
  env: Record<string, string>;
  workingDir: string;
  logsDir: string;
}

export interface ServiceStatus {
  kind: ServiceKind;
  installed: boolean;
  /** null when the service manager cannot tell. */
  running: boolean | null;
  /** The agent's process id when it runs and the manager (or the agent lock) says which. */
  pid: number | null;
  /** The unit file (or Windows task name) when installed. */
  unitPath: string | null;
  /** The spec read back from the installed definition. */
  spec: ServiceSpec | null;
  detail?: string;
}

export interface InstallResult {
  unitPath: string;
  /** `installed` (nothing was there), `replaced` (a unit with other paths was there), `unchanged`. */
  change: 'installed' | 'replaced' | 'unchanged';
  /** Hints to print (e.g. linger). */
  notes: string[];
}

export interface AgentService {
  readonly kind: ServiceKind;
  /** The service's name for the manager: launchd label, systemd unit, task name. */
  readonly name: string;
  /**
   * Writes the definition and (re)starts the agent. An installed unit with the same spec is only
   * started (when it does not run); one whose spec differs is replaced and restarted.
   */
  install(spec: ServiceSpec): Promise<InstallResult>;
  /** Stops the agent and removes the definition; `removed: false` (no error) when nothing was installed. */
  uninstall(): Promise<{ removed: boolean }>;
  /** Starts an installed agent; false when nothing is installed. */
  start(): Promise<boolean>;
  /** Stops it (it starts again at the next login); false when nothing is installed. */
  stop(): Promise<boolean>;
  /** Restarts it; false when nothing is installed. */
  restart(): Promise<boolean>;
  status(): Promise<ServiceStatus>;
}

export interface ServiceDeps {
  platform: NodeJS.Platform;
  /** The Uncage home (`UNCAGE_HOME`, else the user's): logs, the agent lock, the macOS unit. */
  home: string;
  /** The OS user's home (where systemd and xdg look). Default `os.homedir()`. */
  osHome?: string;
  env: NodeJS.ProcessEnv;
  exec: ExecFn;
  uid?: number;
  /** POSIX user name (loginctl) or Windows `DOMAIN\user` (task principal). */
  username?: string;
  /** The pid holding the agent lock of `home` (default `agentLockHolder`). */
  lockHolder?: () => Promise<number | null>;
}
