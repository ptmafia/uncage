import { isAbsolute } from 'node:path';
import type { SpawnSpec } from '@uncage/protocol';
import { within, type SandboxPlan } from './plan.js';

/** `sandbox-exec`, present on every macOS since 10.5 (deprecated but working on macOS 26). */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/**
 * The Mach services a sandboxed run may look up. Found by running the real Claude Code 2.1.318
 * (`claude -p`, the native binary), Node 24, `git` and `/bin/sh` under the profile on macOS 26.6.2
 * with no Mach service allowed and reading the sandbox's deny log:
 * - `com.apple.system.opendirectoryd.libinfo`: user and group lookups (`getpwuid`, Node's
 *   `os.userInfo()`, `id`, `git`); without it the user has no name inside the sandbox;
 * - `com.apple.system.opendirectoryd.membership`: group membership checks (`git`).
 * Claude Code answered without any service; the other lookups seen were left denied on purpose:
 * `com.apple.SecurityServer` (keychain, ledger C1), `com.apple.FSEvents` (file watching outside the
 * workspace), `com.apple.SystemConfiguration.DNSConfiguration` and mDNSResponder (DNS: names are
 * resolved by the agent's proxy), `com.apple.bsd.dirhelper` (the user's shared temp dir; `TMPDIR`
 * points into the scratch dir), `com.apple.system.notification_center`, `com.apple.logd`,
 * `com.apple.analyticsd`.
 */
export const SEATBELT_MACH_SERVICES: readonly string[] = ['com.apple.system.opendirectoryd.libinfo', 'com.apple.system.opendirectoryd.membership'];

/**
 * Services denied by name even though deny-default already covers them (ledger X39): launching apps
 * outside the sandbox (LaunchServices), Apple events to other apps, and the keychain.
 */
const DENIED_MACH = '(global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents") (global-name "com.apple.SecurityServer") (global-name-regex #"^com\\.apple\\.securityd")';

/**
 * `s` as an SBPL string literal: `"` and `\` escaped. A string with a control character (a newline
 * would end the rule) is refused.
 */
export function sbplString(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error('a sandbox path contains a control character');
  return `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

const subpaths = (paths: readonly string[]): string =>
  paths
    .map((p) => {
      if (!isAbsolute(p)) throw new Error(`a sandbox path must be absolute: ${JSON.stringify(p)}`);
      return `(subpath ${sbplString(p)})`;
    })
    .join(' ');

const port = (p: number): number => {
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`invalid sandbox port: ${p}`);
  return p;
};

/**
 * The macOS Seatbelt (SBPL) profile of a plan. Deny-default; processes may exec and fork and
 * signal their own sandbox; Mach lookups only for `SEATBELT_MACH_SERVICES`; file metadata
 * everywhere (path traversal); reads of `readOnly`; then the `denyUnder` trees denied; then, since
 * the last matching rule wins (ledger X35), `readOnly` paths inside a denied tree and the
 * `readWrite` dirs allowed again; a few device files (`/dev/null`, `/dev/zero`, `/dev/random`,
 * `/dev/urandom`, the own `/dev/tty`, `/dev/fd`), never another terminal; outbound connections only to
 * `localhost:<proxyPort>`, the proxy's Unix socket and `allowLoopbackPorts`; nothing inbound.
 */
export function seatbeltProfile(p: SandboxPlan): string {
  const denied = (x: string) => p.denyUnder.some((d) => within(d, x));
  const before = p.readOnly.filter((x) => !denied(x));
  const after = p.readOnly.filter(denied);
  const remotes = [
    ...(p.proxyPort !== null ? [`(remote ip ${sbplString(`localhost:${port(p.proxyPort)}`)})`] : []),
    ...(p.proxySocket !== null ? [`(remote unix-socket (path-literal ${sbplString(p.proxySocket)}))`] : []),
    ...(p.proxyPort !== null || p.proxySocket !== null ? p.allowLoopbackPorts.map((n) => `(remote ip ${sbplString(`localhost:${port(n)}`)})`) : []),
  ];
  const lines = [
    '(version 1)',
    '(deny default)',
    '; Processes: run and fork anything readable; signal only processes of this sandbox.',
    '(allow process-exec process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    '; Mach services: a pinned allowlist (SEATBELT_MACH_SERVICES); the escape hatches are denied explicitly.',
    `(allow mach-lookup ${SEATBELT_MACH_SERVICES.map((s) => `(global-name ${sbplString(s)})`).join(' ')})`,
    `(deny mach-lookup ${DENIED_MACH})`,
    '; Metadata everywhere (path traversal); the root directory\'s listing.',
    '(allow file-read-metadata)',
    '(allow file-read-data (literal "/"))',
  ];
  if (before.length > 0) lines.push('; Read-only: system, toolchain, runtime install and credential paths.', `(allow file-read* ${subpaths(before)})`);
  if (p.denyUnder.length > 0) {
    lines.push('; Denied trees (also inside the allowances above; the last matching rule wins).', `(deny file-read* file-write* ${subpaths(p.denyUnder)})`);
  }
  if (after.length > 0) lines.push('; Read-only paths inside a denied tree (the workspace of a read-only run).', `(allow file-read* ${subpaths(after)})`);
  if (p.readWrite.length > 0) {
    lines.push(
      '; Read-write: the workspace, the run\'s scratch dir and the runtime\'s state.',
      `(allow file-read* file-write* ${subpaths(p.readWrite)})`,
      '; Their roots stay put: a run may not remove, rename or recreate them (a root swapped for a',
      '; link would widen the next run\'s profile, review A1). Their contents stay writable.',
      `(deny file-write-unlink file-write-create ${p.readWrite.map((x) => `(literal ${sbplString(x)})`).join(' ')})`,
    );
  }
  lines.push(
    '; Devices: these only. `/dev/tty` is the run\'s own controlling terminal (runs start on pipes and',
    '; have none); another terminal\'s tty (`/dev/ttys*`, `/dev/pty*`) is never openable.',
    '(allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (subpath "/dev/fd"))',
    '(allow file-read* (literal "/dev/random") (literal "/dev/urandom"))',
  );
  if (remotes.length > 0) lines.push('; Network: only the egress proxy and the run\'s loopback servers.', `(allow network-outbound ${remotes.join(' ')})`);
  return `${lines.join('\n')}\n`;
}

/**
 * A `RunExec.wrap` that starts each backend under `sandbox-exec -f <profile>`. `sandbox-exec`
 * applies the profile and execs the command in place, so the pid the adapter holds is the backend's
 * own and its process-group kill semantics hold.
 */
export function seatbeltWrap(profilePath: string): (cmd: SpawnSpec) => SpawnSpec {
  return (cmd) => ({ file: SANDBOX_EXEC, args: ['-f', profilePath, cmd.file, ...cmd.args] });
}
