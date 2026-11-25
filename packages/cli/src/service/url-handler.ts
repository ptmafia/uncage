import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, posix } from 'node:path';
import type { ExecFn } from '@uncage/agent';
import { findCommand as defaultFindCommand, systemTool } from '@uncage/protocol/node';
import { instanceId, serviceNames, unitEnv } from './spec.js';
import type { ServiceSpec } from './types.js';

/**
 * The OS handler for `uncage://connect?site=<origin>` links (spec §6.5: one-click connect is just
 * another way to start step 1). It runs the pinned Node + CLI `connect --from-link -- <link>`, which
 * shows who the site is (registrable domain, full URL, warnings) and asks before anything starts,
 * then runs the usual loopback pairing and reports the outcome in a system notification.
 */

export const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

export interface UrlHandlerDeps {
  platform: NodeJS.Platform;
  /** The Uncage home (`UNCAGE_HOME`, else the user's): the macOS applet lives under it. */
  home: string;
  /** The OS user's home (xdg folders). Default `os.homedir()`. */
  osHome?: string;
  exec: ExecFn;
  /** UNCAGE_HOME, XDG_DATA_HOME / XDG_CONFIG_HOME (Linux), SystemRoot (Windows), PATH. */
  env: NodeJS.ProcessEnv;
  /** Finds xdg-mime (Linux). Default `findCommand` from @uncage/protocol/node. */
  findCommand?: (cmd: string) => Promise<string | null>;
}

export interface RegisterResult {
  /** Whether the OS now opens the scheme with us. */
  registered: boolean;
  /** The scheme registered (`uncage`, or `uncage-<id>` for a custom UNCAGE_HOME). */
  scheme: string;
  /** The bundle, .desktop file or registry key ('' when nothing was written). */
  location: string;
  /** Hints to print (why it is not registered). */
  notes: string[];
}

const errText = (e: unknown): string => (e as { stderr?: string }).stderr?.trim() || (e instanceof Error ? e.message : String(e));
const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );

const names = (d: UrlHandlerDeps) => serviceNames(instanceId(d.env, d.osHome));

/** The CLI arguments a link runs with (the link itself is appended after `--`, so it is never an option). */
export const LINK_ARGS = ['connect', '--from-link', '--'] as const;

function assertNoLineBreaks(spec: ServiceSpec): void {
  for (const [what, v] of [['Node path', spec.nodePath], ['CLI path', spec.cliEntry], ['logs folder', spec.logsDir], ...unitEnv(spec)] as const) {
    if (/[\r\n\0]/.test(v)) throw new Error(`Cannot register the uncage:// link handler: the ${what} contains a line break (${JSON.stringify(v)}).`);
  }
}

/** The variables the handler sets for the CLI (the unit's, without HOME which the OS already sets). */
const handlerEnv = (spec: ServiceSpec): Array<[string, string]> => unitEnv(spec).filter(([k]) => k !== 'HOME');

// ---------- macOS: a compiled AppleScript applet (URLs arrive as Apple Events, not argv) ----------

const macDir = (home: string): string => posix.join(home, 'Library', 'Application Support', 'Uncage');
export const macAppPath = (home: string): string => posix.join(macDir(home), 'UncageConnect.app');
const macSourcePath = (home: string): string => posix.join(macDir(home), 'UncageConnect.applescript');

/** POSIX shell single quoting. */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
/** An AppleScript string literal's content. */
const asq = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/**
 * The applet: `on open location` runs `<node> <cli> connect --from-link -- <url>` (the URL quoted by
 * AppleScript's `quoted form of`) in the background with the unit's PATH (and UNCAGE_HOME), logging
 * to `connect.log` (its folder created first).
 */
export function appleScriptSource(spec: ServiceSpec): string {
  assertNoLineBreaks(spec);
  const vars = handlerEnv(spec)
    .map(([k, v]) => `${k}=${shq(v)}`)
    .join(' ');
  const cmd = `/bin/mkdir -p ${shq(spec.logsDir)}; ${vars} ${shq(spec.nodePath)} ${shq(spec.cliEntry)} ${LINK_ARGS.join(' ')} `;
  const tail = ` >> ${shq(posix.join(spec.logsDir, 'connect.log'))} 2>&1 &`;
  return ['on open location theURL', `\tdo shell script "${asq(cmd)}" & quoted form of theURL & "${asq(tail)}"`, 'end open location', '', 'on run', 'end run', ''].join('\n');
}

const plistString = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** osacompile's Info.plist + our bundle id, the URL scheme and no Dock icon (idempotent). */
export function patchInfoPlist(text: string, scheme: string, bundleId: string): string {
  // osacompile writes no CFBundleIdentifier: replace one when present, else add it below.
  const hasId = /<key>CFBundleIdentifier<\/key>/.test(text);
  let out = text.replace(/(<key>CFBundleIdentifier<\/key>\s*<string>)[^<]*(<\/string>)/, `$1${plistString(bundleId)}$2`);
  out = out.replace(/\s*<key>CFBundleURLTypes<\/key>\s*<array>[\s\S]*?<\/array>\s*<\/dict>\s*<\/array>/, '');
  out = out.replace(/\s*<key>LSUIElement<\/key>\s*<(true|false)\/>/, '');
  const add = [
    ...(hasId ? [] : ['\t<key>CFBundleIdentifier</key>', `\t<string>${plistString(bundleId)}</string>`]),
    '\t<key>CFBundleURLTypes</key>',
    '\t<array>',
    '\t\t<dict>',
    '\t\t\t<key>CFBundleURLName</key>',
    `\t\t\t<string>${plistString(bundleId)}</string>`,
    '\t\t\t<key>CFBundleURLSchemes</key>',
    '\t\t\t<array>',
    `\t\t\t\t<string>${plistString(scheme)}</string>`,
    '\t\t\t</array>',
    '\t\t</dict>',
    '\t</array>',
    '\t<key>LSUIElement</key>',
    '\t<true/>',
  ].join('\n');
  const end = out.lastIndexOf('</dict>');
  if (end < 0) throw new Error('Unexpected Info.plist from osacompile (no <dict>).');
  return `${out.slice(0, end).trimEnd()}\n${add}\n${out.slice(end)}`;
}

async function registerMac(d: UrlHandlerDeps, spec: ServiceSpec): Promise<RegisterResult> {
  const { urlScheme: scheme, macBundleId } = names(d);
  const app = macAppPath(d.home);
  const src = macSourcePath(d.home);
  const fail = (location: string, note: string): RegisterResult => ({ registered: false, scheme, location, notes: [note] });
  await mkdir(macDir(d.home), { recursive: true });
  await writeFile(src, appleScriptSource(spec), { mode: 0o644 });
  // A previous applet is unregistered before it is rebuilt (LaunchServices keeps stale paths otherwise).
  if (await exists(app)) await d.exec(LSREGISTER, ['-u', app]).catch(() => undefined);
  await rm(app, { recursive: true, force: true });
  try {
    await d.exec('/usr/bin/osacompile', ['-o', app, src]);
    const plistPath = posix.join(app, 'Contents', 'Info.plist');
    await writeFile(plistPath, patchInfoPlist(await readFile(plistPath, 'utf8'), scheme, macBundleId));
  } catch (e) {
    await rm(app, { recursive: true, force: true });
    return fail('', `Could not build the ${scheme}:// link handler (osacompile): ${errText(e)}`);
  }
  // Info.plist changed after osacompile signed the applet: sign it again (ad hoc) and check it, since
  // an applet with a broken signature does not launch on Apple silicon.
  try {
    await d.exec('/usr/bin/codesign', ['--force', '--sign', '-', app]);
    await d.exec('/usr/bin/codesign', ['--verify', app]);
  } catch (e) {
    return fail(app, `Could not sign the ${scheme}:// link handler (codesign): ${errText(e)}`);
  }
  try {
    await d.exec(LSREGISTER, ['-f', app]);
  } catch (e) {
    return fail(app, `Could not register the ${scheme}:// link handler with LaunchServices: ${errText(e)}`);
  }
  return { registered: true, scheme, location: app, notes: [] };
}

async function unregisterMac(d: UrlHandlerDeps): Promise<{ removed: boolean }> {
  const app = macAppPath(d.home);
  const had = await exists(app);
  if (had) await d.exec(LSREGISTER, ['-u', app]).catch(() => undefined);
  await rm(app, { recursive: true, force: true });
  await rm(macSourcePath(d.home), { force: true });
  return { removed: had };
}

// ---------- Linux: a .desktop file + xdg-mime ----------

const xdgDir = (env: NodeJS.ProcessEnv, name: 'XDG_DATA_HOME' | 'XDG_CONFIG_HOME', fallback: string): string => {
  const v = env[name];
  // Absolute for the filesystem this runs on (a `C:/…` folder in tests on a Windows host).
  return v && (posix.isAbsolute(v) || isAbsolute(v)) ? v : fallback;
};
const osHomeOf = (d: UrlHandlerDeps): string => d.osHome ?? homedir();
export const desktopPath = (d: UrlHandlerDeps): string =>
  posix.join(xdgDir(d.env, 'XDG_DATA_HOME', posix.join(osHomeOf(d), '.local', 'share')), 'applications', names(d).desktopFile);

/** One Exec argument (Desktop Entry spec): quoted when needed, `%` doubled, then string-escaped. */
function execArg(a: string): string {
  const pct = a.replace(/%/g, '%%');
  const quoted = /^[A-Za-z0-9_\-./+,:=@%]+$/.test(pct) ? pct : `"${pct.replace(/(["`$\\])/g, '\\$1')}"`;
  return quoted.replace(/\\/g, '\\\\');
}

/** The `.desktop` entry: `Exec=/usr/bin/env PATH=… <node> <cli> connect --from-link -- %u`, hidden from menus. */
export function desktopEntry(spec: ServiceSpec, scheme: string): string {
  assertNoLineBreaks(spec);
  const vars = handlerEnv(spec).map(([k, v]) => execArg(`${k}=${v}`));
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Uncage Connect',
    'Comment=Connect this computer to a website that uses Uncage',
    `Exec=/usr/bin/env ${[...vars, execArg(spec.nodePath), execArg(spec.cliEntry), ...LINK_ARGS].join(' ')} %u`,
    `MimeType=x-scheme-handler/${scheme};`,
    'NoDisplay=true',
    'Terminal=false',
    '',
  ].join('\n');
}

async function registerLinux(d: UrlHandlerDeps, spec: ServiceSpec): Promise<RegisterResult> {
  const { urlScheme: scheme, desktopFile } = names(d);
  const file = desktopPath(d);
  await mkdir(posix.dirname(file), { recursive: true });
  await writeFile(file, desktopEntry(spec, scheme), { mode: 0o644 });
  const find = d.findCommand ?? ((c: string) => defaultFindCommand(c, { platform: 'linux', env: d.env }));
  const xdgMime = await find('xdg-mime');
  if (!xdgMime) {
    return { registered: false, scheme, location: file, notes: [`xdg-mime was not found, so ${scheme}:// links do not open Uncage. Install xdg-utils, then run: uncage service install`] };
  }
  try {
    await d.exec(xdgMime, ['default', desktopFile, `x-scheme-handler/${scheme}`]);
  } catch (e) {
    return { registered: false, scheme, location: file, notes: [`xdg-mime could not register the ${scheme}:// link handler: ${errText(e)}`] };
  }
  return { registered: true, scheme, location: file, notes: [] };
}

async function unregisterLinux(d: UrlHandlerDeps): Promise<{ removed: boolean }> {
  const { urlScheme: scheme, desktopFile } = names(d);
  const file = desktopPath(d);
  const had = await exists(file);
  await rm(file, { force: true });
  // Drop our default from mimeapps.list (xdg-mime has no "unset"); other lines stay untouched.
  const list = posix.join(xdgDir(d.env, 'XDG_CONFIG_HOME', posix.join(osHomeOf(d), '.config')), 'mimeapps.list');
  const text = await readFile(list, 'utf8').catch(() => null);
  if (text !== null) {
    const ours = `x-scheme-handler/${scheme}=${desktopFile}`;
    const all = text.split('\n');
    const kept = all.filter((l) => l.trim() !== ours);
    if (kept.length !== all.length) await writeFile(list, kept.join('\n'));
  }
  return { removed: had };
}

// ---------- Windows: HKCU\Software\Classes\uncage ----------

const winKey = (scheme: string): string => `HKCU\\Software\\Classes\\${scheme}`;

/** `"<node>" "<cli>" connect --from-link -- "%1"` (paths cannot hold `"` on Windows; refused anyway). */
export function windowsCommand(spec: ServiceSpec): string {
  assertNoLineBreaks(spec);
  for (const p of [spec.nodePath, spec.cliEntry]) {
    if (p.includes('"')) throw new Error(`Cannot register the uncage:// link handler: ${p} contains a quote.`);
  }
  return `"${spec.nodePath}" "${spec.cliEntry}" ${LINK_ARGS.join(' ')} "%1"`;
}

async function registerWindows(d: UrlHandlerDeps, spec: ServiceSpec): Promise<RegisterResult> {
  const scheme = names(d).urlScheme;
  if (instanceId(d.env, d.osHome) !== null) {
    return { registered: false, scheme, location: '', notes: ['With UNCAGE_HOME set, no link handler is registered on Windows; run: uncage connect <site>'] };
  }
  const reg = systemTool('reg', { platform: 'win32', env: d.env });
  const key = winKey(scheme);
  try {
    await d.exec(reg, ['add', key, '/ve', '/d', 'URL:Uncage Connect', '/f']);
    await d.exec(reg, ['add', key, '/v', 'URL Protocol', '/d', '', '/f']);
    await d.exec(reg, ['add', `${key}\\shell\\open\\command`, '/ve', '/d', windowsCommand(spec), '/f']);
  } catch (e) {
    return { registered: false, scheme, location: key, notes: [`Could not register the uncage:// link handler (reg add ${key}): ${errText(e)}`] };
  }
  return { registered: true, scheme, location: key, notes: [] };
}

async function unregisterWindows(d: UrlHandlerDeps): Promise<{ removed: boolean }> {
  if (instanceId(d.env, d.osHome) !== null) return { removed: false };
  return d.exec(systemTool('reg', { platform: 'win32', env: d.env }), ['delete', winKey(names(d).urlScheme), '/f']).then(
    () => ({ removed: true }),
    () => ({ removed: false }),
  );
}

// ---------- entry points ----------

/**
 * Makes `uncage://` links (`uncage-<id>://` for a custom UNCAGE_HOME) run
 * `<node> <cli> connect --from-link -- <link>` for this user, no admin rights: macOS
 * `<home>/Library/Application Support/Uncage/UncageConnect.app` (registered with lsregister),
 * Linux `uncage-connect.desktop` + `xdg-mime default`, Windows `HKCU\Software\Classes\uncage`.
 * Never throws for an OS refusal: `registered: false` with notes.
 */
export async function registerUrlHandler(d: UrlHandlerDeps & { spec: ServiceSpec }): Promise<RegisterResult> {
  if (d.platform === 'darwin') return registerMac(d, d.spec);
  if (d.platform === 'linux') return registerLinux(d, d.spec);
  if (d.platform === 'win32') return registerWindows(d, d.spec);
  return { registered: false, scheme: names(d).urlScheme, location: '', notes: [`uncage:// links are not supported on ${d.platform}; run: uncage connect <site>`] };
}

/** Removes what `registerUrlHandler` wrote. */
export async function unregisterUrlHandler(d: UrlHandlerDeps): Promise<{ removed: boolean }> {
  if (d.platform === 'darwin') return unregisterMac(d);
  if (d.platform === 'linux') return unregisterLinux(d);
  if (d.platform === 'win32') return unregisterWindows(d);
  return { removed: false };
}
