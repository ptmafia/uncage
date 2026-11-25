import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { RunPermission, RuntimeMeta } from '@uncage/protocol';

/**
 * What a site's run may touch on this computer, as real paths (Seatbelt and Landlock match the
 * resolved vnode path, ledger F4). Everything not listed is denied (deny-default); `denyUnder` is
 * denied even inside an allowance, and the run's own dirs inside a denied tree are allowed again
 * after it (Seatbelt applies the last matching rule, ledger X35).
 */
export type SandboxPlan = {
  /** The user's home (real path). */
  home: string;
  /** The workspace (unless the run is read-only), the run's scratch dir, the runtime's state dir(s). */
  readWrite: string[];
  /** System dirs, toolchain and runtime install dirs, model credential files (and a read-only run's workspace). */
  readOnly: string[];
  /** Trees no run may read or write: the agent's own state, other sites, keys and personal files. */
  denyUnder: string[];
  /** The egress proxy's TCP port on 127.0.0.1, or null (no network). */
  proxyPort: number | null;
  /** The egress proxy's Unix socket, when it listens on one. */
  proxySocket: string | null;
  /** Further loopback ports the run may connect to (its site MCP server). */
  allowLoopbackPorts: number[];
};

/** Filesystem reads the planner makes (injectable for tests). `realpath` is null for a missing path. */
export type PlanFs = { realpath(p: string): string | null; exists(p: string): boolean };

export const nodePlanFs: PlanFs = {
  realpath: (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return null;
    }
  },
  exists: (p) => existsSync(p),
};

export type PlanArgs = {
  home: string;
  siteKey: string;
  workspace: string;
  scratchDir: string;
  stateDir: string | null;
  meta: RuntimeMeta;
  isolation: 'isolated' | 'shared';
  /** The run's tier: `read` keeps the workspace read-only (§7.4, ledger X34). */
  permission: RunPermission;
  /** Dirs of the executables the agent itself starts (its Node install). */
  executableDirs: string[];
  /** The child's `PATH` entries. */
  pathDirs: string[];
  platform: NodeJS.Platform;
  proxyPort: number | null;
  proxySocket?: string | null;
  /** Loopback ports the run's own servers listen on (the site MCP server, ledger X11). */
  loopbackPorts?: number[];
  fs?: PlanFs;
};

/**
 * Read-only system dirs per platform (kept only when present). darwin: the OS, Homebrew and
 * `/usr/local` toolchains, Xcode and the Command Line Tools (`/usr/bin/git` and other shims exec
 * into them, ledger F6); no `/dev` (the Seatbelt profile allows the few device files a run needs,
 * never another terminal's tty). linux: the usual FHS roots.
 */
const SYSTEM_READ_ONLY: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: [
    '/usr',
    '/bin',
    '/sbin',
    '/System',
    '/Library/Apple',
    '/Library/Preferences',
    '/private/etc',
    '/private/var/db/timezone',
    '/opt/homebrew',
    '/usr/local',
    '/Applications/Xcode.app',
    '/Library/Developer/CommandLineTools',
  ],
  linux: ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt', '/sys', '/proc'],
};

/**
 * Home-relative trees denied to every run, even inside an allowance (default-deny already covers
 * them; the explicit rule keeps them denied should a broader allowance ever include them).
 */
const DENY_UNDER_HOME: readonly string[] = [
  '.uncage',
  'Uncage',
  '.ssh',
  'Documents',
  'Desktop',
  'Downloads',
  '.aws',
  '.config/gcloud',
  '.azure',
  '.kube',
  '.docker',
  '.gnupg',
];

/** True when `p` is `parent` or below it. */
export function within(parent: string, p: string): boolean {
  const rel = relative(parent, p);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * System trees denied inside the read-only system dirs: Homebrew's `var` (`brew services` data such
 * as PostgreSQL, MySQL and Redis databases, and logs) is the user's data, not toolchain. Homebrew's
 * `etc` stays readable: it holds the CA bundles (`ca-certificates`, `openssl@3/cert.pem`) and tool
 * configs Homebrew's curl, git and openssl need; a service config there that embeds a password is
 * a recorded residual risk.
 */
const SYSTEM_DENY_UNDER: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ['/opt/homebrew/var', '/usr/local/var'],
};

const uniq = (xs: string[]): string[] => [...new Set(xs)];

/**
 * The per-site sandbox plan of one run (spec §6.4):
 * - read-write: the workspace (read-only for a `read` run), the scratch dir (which holds `TMPDIR`),
 *   the runtime's per-site state dir, and its `sharedStatePaths` only with `shared` isolation;
 * - read-only: the platform's system dirs, the child's PATH dirs and the agent's executable dirs, the
 *   runtime's `installPaths`, and its `credentialPaths` with `shared` isolation only (an isolated run
 *   logs in through its env, ledger C1) (`~` = home). Such a dir is dropped when it is the
 *   home or a parent of it, or lies in, or contains, a denied tree (ledger X36): another site's
 *   workspace or state, the agent's own state, keys and personal files are never readable;
 * - denied: `~/.uncage`, `~/Uncage` (the own workspace is allowed again after it), `~/.ssh`,
 *   `~/Documents`, `~/Desktop`, `~/Downloads`, cloud credential dirs, `~/.gnupg`, and on macOS
 *   `~/Library/Keychains` (ledger C1) and Homebrew's `var` trees (`SYSTEM_DENY_UNDER`).
 * Every path is resolved to its real path (a missing one is kept as given). Throws when the
 * workspace is, or contains, the home or a denied tree (a malformed site key such as `..`), and when
 * the workspace, scratch or state dir resolves anywhere but its own place below the real home (a
 * dir swapped for a link, review A1). No
 * read-only entry is the home, a parent of it or of a denied tree of it (a system dir containing
 * the home is dropped too): Landlock cannot deny inside an allowed tree, so `planSandbox` asserts it.
 */
export function planSandbox(a: PlanArgs): SandboxPlan {
  const fs = a.fs ?? nodePlanFs;
  const real = (p: string): string => fs.realpath(p) ?? resolve(p);
  const home = real(a.home);
  const expand = (p: string): string => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p);

  const withTargets = (literals: string[]): string[] =>
    literals.flatMap((literal) => {
      const target = fs.realpath(literal);
      return target !== null && target !== literal ? [literal, target] : [literal];
    });
  const homeDenied = withTargets([...DENY_UNDER_HOME, ...(a.platform === 'darwin' ? ['Library/Keychains'] : [])].map((d) => join(home, d)));
  const denyUnder = uniq([...homeDenied, ...withTargets([...(SYSTEM_DENY_UNDER[a.platform] ?? [])])]);
  /**
   * True when a read-only `p` would contain the home or a denied tree of the home. (Homebrew's `var`
   * inside a read-only toolchain is denied by Seatbelt's deny-under; Linux has no such entry.)
   */
  const exposes = (p: string): boolean => within(p, home) || homeDenied.some((d) => within(p, d));

  // The agent's own run dirs must be the real directories it made, at the expected place below the
  // real home: a run may have swapped one for a link (review A1), which would make the profile allow
  // read-write on its target. (`prepare` refuses that first; this is the planner's own assertion.)
  const homeArg = resolve(a.home);
  const expected = (p: string): string => {
    const rel = relative(homeArg, resolve(p));
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? join(home, rel) : resolve(p);
  };
  const runDir = (p: string): string => {
    const r = fs.realpath(p);
    if (r !== null && r !== expected(p)) throw new Error(`the run dir ${JSON.stringify(p)} resolves to ${JSON.stringify(r)}, not ${JSON.stringify(expected(p))}`);
    return r ?? resolve(p);
  };
  const workspace = runDir(a.workspace);
  if (within(workspace, home) || denyUnder.some((d) => within(workspace, d))) {
    throw new Error(`the workspace ${JSON.stringify(workspace)} contains the home or a denied tree`);
  }
  const readWrite = uniq([
    ...(a.permission === 'read' ? [] : [workspace]),
    runDir(a.scratchDir),
    ...(a.stateDir !== null ? [runDir(a.stateDir)] : []),
    ...(a.isolation === 'shared' ? (a.meta.sharedStatePaths ?? []).map((p) => real(expand(p))) : []),
  ]);

  /** A non-system read-only path, resolved; null when it is missing or would expose the home or a denied tree. */
  const safeRead = (raw: string): string | null => {
    if (!raw || !isAbsolute(expand(raw))) return null;
    const p = fs.realpath(expand(raw));
    if (p === null) return null;
    if (exposes(p) || denyUnder.some((d) => within(d, p) || within(p, d))) return null;
    return p;
  };

  // A system dir that contains the home (a home under /opt) is dropped like any other (Landlock).
  const system = (SYSTEM_READ_ONLY[a.platform] ?? []).filter((d) => fs.exists(d)).map(real).filter((d) => !exposes(d));
  // Login files only where the runtime reads them: with its default (shared) state. An isolated run
  // logs in through its env, so a site's AI never reads the user's login (and its refresh token).
  const credentials = a.isolation === 'shared' ? (a.meta.credentialPaths ?? []) : [];
  const declared = [...a.pathDirs, ...a.executableDirs, ...(a.meta.installPaths ?? []), ...credentials]
    .map(safeRead)
    .filter((p): p is string => p !== null);
  const readOnly = uniq([...system, ...declared, ...(a.permission === 'read' ? [workspace] : [])]);
  // Landlock (and bubblewrap's binds) cannot deny inside an allowed tree: no read-only entry may be
  // the home, a parent of it, or a parent of a denied tree of the home.
  const parent = readOnly.find(exposes);
  if (parent !== undefined) throw new Error(`the read-only path ${JSON.stringify(parent)} contains the home or a denied tree`);

  return {
    home,
    readWrite,
    readOnly,
    denyUnder,
    proxyPort: a.proxyPort,
    proxySocket: a.proxySocket ?? null,
    allowLoopbackPorts: uniq((a.loopbackPorts ?? []).map(String)).map(Number),
  };
}

/**
 * Checks a workspace a site gets instead of its default `~/Uncage/<site>` (`AgentOptions.workspaceOf`,
 * `uncage serve --workspace`) and returns its real path. Refused (throws, with the reason) when it is
 * not absolute, is the home or an ancestor of it, contains a tree every run is denied (`~/.uncage`,
 * `~/Uncage`, `~/.ssh`, `~/Documents`, cloud credential dirs, `~/Library/Keychains`, Homebrew's
 * `var`, …), or lies inside one (another site's workspace, the agent's own state, personal files): the
 * sandbox would otherwise give a run read-write access to them.
 */
export function checkWorkspaceDir(home: string, dir: string, o: { platform?: NodeJS.Platform; fs?: PlanFs } = {}): string {
  if (!isAbsolute(dir)) throw new Error(`the workspace ${JSON.stringify(dir)} is not an absolute path`);
  const fs = o.fs ?? nodePlanFs;
  const platform = o.platform ?? process.platform;
  const real = (p: string): string => fs.realpath(p) ?? resolve(p);
  const realHome = real(home);
  const ws = real(dir);
  if (within(ws, realHome) || within(resolve(dir), resolve(home))) {
    throw new Error(`the workspace ${JSON.stringify(dir)} is the home directory or contains it`);
  }
  const denied = [...DENY_UNDER_HOME, ...(platform === 'darwin' ? ['Library/Keychains'] : [])]
    .flatMap((d) => [join(realHome, d), join(resolve(home), d)])
    .concat(SYSTEM_DENY_UNDER[platform] ?? []);
  for (const d of uniq(denied)) {
    const dr = real(d);
    if (within(ws, d) || within(ws, dr)) throw new Error(`the workspace ${JSON.stringify(dir)} contains ${JSON.stringify(d)}, which no run may use`);
    if (within(d, ws) || within(dr, ws)) throw new Error(`the workspace ${JSON.stringify(dir)} is inside ${JSON.stringify(d)}, which no run may use`);
  }
  return ws;
}
