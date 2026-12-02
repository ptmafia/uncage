import { randomUUID } from 'node:crypto';
import { join, relative, isAbsolute } from 'node:path';
import { rm } from 'node:fs/promises';
import type { RunExec, RunPermission, RuntimeCapabilities, RuntimeMeta } from '@uncage/protocol';
import type { AuditInput } from '../audit.js';
import type { SandboxKind } from '../trust/types.js';
import { runtimeStateDir, siteDir, workspaceDir } from '../paths.js';
import { checkWorkspaceDir } from '../sandbox/plan.js';
import { ensureRunDirs, ensureWorkspaceDir, PathTamperedError } from './run-dirs.js';

/** What the host tells the run environment about a run it is about to start. */
export type PrepareArgs = {
  site: string;
  siteKey: string;
  /** The site's origin, when known (grants are keyed by it, §6.5). */
  origin?: string;
  runtime: RuntimeMeta;
  caps: RuntimeCapabilities;
  sessionId: string;
  runId: string;
  permission: RunPermission;
  /** Names of the skills the run was sent (phase 4 checks them against the grant's `skills`). */
  skills?: string[];
  /**
   * Loopback ports of servers the host started for this run before preparing it (the site MCP
   * server, ledger X11): the OS sandbox lets the run connect to them.
   */
  loopbackPorts?: number[];
  /** Writes one entry to the site's audit log (the host's own log: one writer per file, ledger X14). */
  audit?: (e: AuditInput) => void;
};

/**
 * Thrown by `prepare` when the runtime cannot run for this site on this computer (no login usable
 * in the sandbox, no per-site state): the host reports `runtime_unavailable` with the hint, never a
 * weaker run (§6.4).
 */
export class RunUnavailableError extends Error {
  readonly hint: string | undefined;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = 'RunUnavailableError';
    this.hint = hint;
  }
}

/** Why a runtime is unavailable for a site (shown with the runtime, never silently degraded). */
export type Unavailable = { reason: string; hint?: string };

/**
 * Where a run executes. The host derives `RunExec.innerSandbox` from it and the runtime's
 * capabilities. `cleanup` runs once after the run's terminal event (it removes the scratch dir).
 */
export type PreparedExec = Omit<RunExec, 'innerSandbox'> & {
  outerSandbox: boolean;
  isolation: 'isolated' | 'shared';
  cleanup(): Promise<void>;
};

/**
 * The seam between the host and the machine (phase 4 implements it from the grant, the OS sandbox
 * and the proxy): the shell a site may use, whether a runtime's native state is per site, and the
 * workspace, scratch dir and environment of each run.
 */
export interface RunEnvironment {
  siteShell(site: string): 'none' | 'workspace';
  isolation(meta: RuntimeMeta): 'isolated' | 'shared';
  prepare(a: PrepareArgs): Promise<PreparedExec>;
  /**
   * Re-reads what the synchronous answers rest on (the site's accepted manifest, the sandbox kind,
   * runtime logins). The host calls it before it describes its runtimes (`hello`) and when the
   * site's grant changes (ledger X6).
   */
  refresh?(site: string, runtimes: RuntimeMeta[]): Promise<void>;
  /** Why `meta` cannot run for `site` here, or null (as of the last `refresh`; `prepare` checks again). */
  unavailable?(site: string, meta: RuntimeMeta): Unavailable | null;
  /** The OS sandbox runs are confined by (`none`: no sandbox at all). */
  sandboxKind?(): SandboxKind | 'none';
}

/** Variables every run may inherit from the agent's environment (besides the runtime's own). */
export const BASE_ENV_ALLOW: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
];

/** A runtime id usable as one path segment. */
const SAFE_SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;

/** True when `child` is strictly below `parent`. */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** The entries of `env` named in `names` (case-insensitively on Windows), unset ones skipped. */
export function pickEnv(
  env: Record<string, string | undefined>,
  names: Iterable<string>,
  caseInsensitive = process.platform === 'win32',
): Record<string, string> {
  const fold = (k: string) => (caseInsensitive ? k.toUpperCase() : k);
  const wanted = new Set([...names].map(fold));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && wanted.has(fold(k))) out[k] = v;
  }
  return out;
}

/**
 * The unsandboxed run environment: the building block of `sandboxedRunEnvironment` (the agent's
 * default, which adds the grant, the OS sandbox and the egress proxy), and a test fixture:
 * - workspace `<home>/Uncage/<siteKey>` and scratch dir `<home>/.uncage/sites/<siteKey>/runs/<uuid>`
 *   (both `0700`; `cleanup` removes the scratch dir). The scratch dir name is a fresh random UUID, never
 *   wire input such as the hub's `runId`. Every run dir and its agent-owned ancestors below the home
 *   must be a real directory of this user (no link): otherwise the run is refused and audited
 *   `sandbox.path_tampered` (`ensureRunDirs`, review A1);
 * - `isolated` native state in `<home>/.uncage/runtime-state/<siteKey>/<runtimeId>` (`0700`) when the
 *   runtime can relocate its state (`meta.stateEnv`) and one of its `credentialEnv` vars is set
 *   to a non-empty value,
 *   else `shared` (the user's own runtime state, `stateDir: null`);
 * - the child environment is `env` (default `process.env`) cut to `BASE_ENV_ALLOW`, the runtime's
 *   `requiredEnv` and `credentialEnv`, and `extraEnv` (names compare case-insensitively on Windows);
 * - shell `o.shell` (default `workspace`) for every site, no network allowlist, proxy, wrapper or
 *   outer sandbox.
 */
export function defaultRunEnvironment(o: {
  home: string;
  env?: Record<string, string | undefined>;
  extraEnv?: string[];
  shell?: 'none' | 'workspace';
  /**
   * A site's workspace instead of `<home>/Uncage/<siteKey>` (`AgentOptions.workspaceOf`). Another
   * dir is checked on every run (`checkWorkspaceDir`: not the home or an ancestor, no denied tree in
   * or around it; `ensureWorkspaceDir`: a real directory of this user, given as its real path).
   */
  workspaceOf?: (siteKey: string) => string;
}): RunEnvironment {
  const source = o.env ?? process.env;
  const shell = o.shell ?? 'workspace';
  const isolation = (meta: RuntimeMeta): 'isolated' | 'shared' =>
    meta.stateEnv !== null && Object.values(pickEnv(source, meta.credentialEnv)).some((v) => v !== '')
      ? 'isolated'
      : 'shared';
  return {
    siteShell: () => shell,
    isolation,
    sandboxKind: () => 'none',
    async prepare(a) {
      const meta = a.runtime;
      const mode = isolation(meta);
      const own = workspaceDir(o.home, a.siteKey);
      const workspace = o.workspaceOf?.(a.siteKey) ?? own;
      const custom = workspace !== own;
      const runsDir = join(siteDir(o.home, a.siteKey), 'runs');
      const scratchDir = join(runsDir, randomUUID());
      if (!isInside(runsDir, scratchDir)) throw new Error('scratch dir escapes the site dir');
      let stateDir: string | null = null;
      if (mode === 'isolated') {
        if (!SAFE_SEGMENT.test(meta.id)) throw new Error('runtime id is not a safe directory name');
        stateDir = runtimeStateDir(o.home, a.siteKey, meta.id);
      }
      // A previous run may have swapped one of these for a link (the next profile would then grant
      // read-write on its target): refuse, and audit it (review A1).
      try {
        if (custom) {
          if (checkWorkspaceDir(o.home, workspace) !== workspace) throw new PathTamperedError(workspace, 'not its real path');
          await ensureWorkspaceDir(workspace);
        }
        await ensureRunDirs(o.home, [...(custom ? [] : [workspace]), scratchDir, ...(stateDir !== null ? [stateDir] : [])]);
      } catch (e) {
        if (e instanceof PathTamperedError) {
          a.audit?.({ sessionId: a.sessionId, runId: a.runId, action: 'sandbox.path_tampered', grantRef: null, decision: 'deny', detail: { path: e.path, runtime: meta.id } });
        }
        throw e;
      }
      return {
        workspace,
        scratchDir,
        stateDir,
        env: pickEnv(source, [...BASE_ENV_ALLOW, ...meta.requiredEnv, ...meta.credentialEnv, ...(o.extraEnv ?? [])]),
        shell,
        network: { allow: [] },
        proxy: null,
        wrap: null,
        outerSandbox: false,
        isolation: mode,
        cleanup: async () => {
          if (isInside(runsDir, scratchDir)) await rm(scratchDir, { recursive: true, force: true });
        },
      };
    },
  };
}
