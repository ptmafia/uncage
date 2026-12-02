import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import type { ExecFn } from '@uncage/agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { instanceId } from './spec.js';
import { specFor } from './test-helpers.js';
import {
  LSREGISTER,
  appleScriptSource,
  desktopEntry,
  desktopPath,
  macAppPath,
  patchInfoPlist,
  registerUrlHandler,
  unregisterUrlHandler,
  windowsCommand,
} from './url-handler.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'uncage-url-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const ok: ExecFn = async () => ({ stdout: '', stderr: '' });

describe('url handler', () => {
  it('renders connect --from-link with the link after "--", quoted for each OS', () => {
    const spec = specFor("/Users/it's me", { env: { PATH: '/usr/bin', HOME: "/Users/it's me", UNCAGE_HOME: "/Users/it's me" } });
    const script = appleScriptSource(spec);
    expect(script).toContain('on open location theURL');
    expect(script).toContain('connect --from-link -- " & quoted form of theURL');
    // The applet passes the unit's UNCAGE_HOME, single-quoted for the shell.
    expect(script).toContain(`UNCAGE_HOME='/Users/it'\\\\''s me'`);
    const desktop = desktopEntry(specFor('/home/me'), 'uncage');
    expect(desktop).toMatch(/^Exec=\/usr\/bin\/env PATH=\/opt\/node\/bin:\/usr\/bin:\/bin \/opt\/node\/bin\/node \/opt\/node\/lib\/node_modules\/@uncage\/cli\/dist\/bin\.js connect --from-link -- %u$/m);
    expect(desktop).toContain('MimeType=x-scheme-handler/uncage;');
    expect(windowsCommand(specFor('C:\\Users\\me', { nodePath: 'C:\\Program Files\\nodejs\\node.exe', cliEntry: 'C:\\npm\\bin.js' }))).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\npm\\bin.js" connect --from-link -- "%1"',
    );
  });

  it.skipIf(process.platform === 'win32')('the macOS applet shell passes the entire link as a single argument', async () => {
    const unas = (s: string) => s.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const url = "uncage://connect?site=https://x.test'; touch /tmp/pwned; '";
    const bin = join(home, 'bin');
    await mkdir(bin);
    const argsFile = join(home, 'args');
    await writeFile(join(bin, 'node'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > '${argsFile}'\n`, { mode: 0o755 });
    const local = specFor(home, { nodePath: join(bin, 'node'), cliEntry: '/cli/bin.js', logsDir: join(home, 'logs'), env: { PATH: '/usr/bin:/bin', HOME: home } });
    const localLine = /do shell script "(.*)" & quoted form/.exec(appleScriptSource(local))![1]!;
    await promisify(execFile)('/bin/sh', ['-c', `${unas(localLine)}'${url.replace(/'/g, `'\\''`)}'`]);
    expect((await readFile(argsFile, 'utf8')).split('\n').filter(Boolean)).toEqual(['/cli/bin.js', 'connect', '--from-link', '--', url]);
  });

  it('macOS: builds, signs and registers the applet; a custom UNCAGE_HOME claims uncage-<id>://, not uncage://', async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (file, args) => {
      calls.push([file, ...args]);
      if (file === '/usr/bin/osacompile') {
        const app = args[1]!;
        await mkdir(join(app, 'Contents'), { recursive: true });
        await writeFile(join(app, 'Contents', 'Info.plist'), '<plist><dict>\n\t<key>CFBundleIdentifier</key>\n\t<string>com.apple.ScriptEditor.id.x</string>\n</dict></plist>');
      }
      return { stdout: '', stderr: '' };
    };
    const env = { UNCAGE_HOME: home };
    const id = instanceId(env, '/Users/real')!;
    const r = await registerUrlHandler({ platform: 'darwin', home, osHome: '/Users/real', exec, env, spec: specFor(home) });
    expect(r).toEqual({ registered: true, scheme: `uncage-${id}`, location: macAppPath(home), notes: [] });
    expect(macAppPath(home).startsWith(home)).toBe(true);
    const plist = await readFile(join(macAppPath(home), 'Contents', 'Info.plist'), 'utf8');
    expect(plist).toContain(`<string>uncage-${id}</string>`);
    expect(plist).toContain(`<string>dev.uncage.connect.${id}</string>`);
    expect(plist).not.toMatch(/<string>uncage<\/string>/);
    expect(calls.map((c) => c[0])).toEqual(['/usr/bin/osacompile', '/usr/bin/codesign', '/usr/bin/codesign', LSREGISTER]);
    expect(await unregisterUrlHandler({ platform: 'darwin', home, osHome: '/Users/real', exec, env })).toEqual({ removed: true });
    expect(calls.at(-1)).toEqual([LSREGISTER, '-u', macAppPath(home)]);
    expect(existsSync(macAppPath(home))).toBe(false);
    expect(await unregisterUrlHandler({ platform: 'darwin', home, osHome: '/Users/real', exec, env })).toEqual({ removed: false });
    // The user's own home claims plain uncage://.
    const own = patchInfoPlist('<dict></dict>', 'uncage', 'dev.uncage.connect');
    expect(own).toContain('<string>uncage</string>');
    // osacompile writes no bundle id: one is added (LaunchServices binds URL schemes by it).
    expect(own).toContain('<key>CFBundleIdentifier</key>\n\t<string>dev.uncage.connect</string>');
    expect(patchInfoPlist(own, 'uncage', 'dev.uncage.connect').match(/CFBundleIdentifier/g)).toHaveLength(1);
  });

  it('Linux: writes the .desktop file, sets the xdg default, and removes only our mimeapps line', async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (file, args) => (calls.push([file, ...args]), { stdout: '', stderr: '' });
    const d = { platform: 'linux' as const, home, osHome: home, exec, env: {}, findCommand: async () => '/usr/bin/xdg-mime' };
    const r = await registerUrlHandler({ ...d, spec: specFor(home) });
    expect(r).toMatchObject({ registered: true, scheme: 'uncage', location: posix.join(home, '.local', 'share', 'applications', 'uncage-connect.desktop') });
    expect(calls).toEqual([['/usr/bin/xdg-mime', 'default', 'uncage-connect.desktop', 'x-scheme-handler/uncage']]);
    await mkdir(join(home, '.config'), { recursive: true });
    await writeFile(join(home, '.config', 'mimeapps.list'), '[Default Applications]\nx-scheme-handler/uncage=uncage-connect.desktop\ntext/html=firefox.desktop\n');
    expect(await unregisterUrlHandler(d)).toEqual({ removed: true });
    expect(existsSync(desktopPath(d))).toBe(false);
    expect(await readFile(join(home, '.config', 'mimeapps.list'), 'utf8')).toBe('[Default Applications]\ntext/html=firefox.desktop\n');
    // No xdg-mime: written but not registered, with the next step.
    const none = await registerUrlHandler({ ...d, findCommand: async () => null, spec: specFor(home) });
    expect(none.registered).toBe(false);
    expect(none.notes[0]).toMatch(/xdg-utils/);
  });

  it('Windows: HKCU\\Software\\Classes\\uncage, never for a custom UNCAGE_HOME', async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (file, args) => (calls.push([file, ...args]), { stdout: '', stderr: '' });
    const spec = specFor('C:\\Users\\me', { nodePath: 'C:\\node.exe', cliEntry: 'C:\\bin.js' });
    const r = await registerUrlHandler({ platform: 'win32', home, osHome: home, exec, env: { SystemRoot: 'C:\\Windows' }, spec });
    expect(r).toMatchObject({ registered: true, location: 'HKCU\\Software\\Classes\\uncage' });
    expect(calls.at(-1)?.slice(1)).toEqual(['add', 'HKCU\\Software\\Classes\\uncage\\shell\\open\\command', '/ve', '/d', windowsCommand(spec), '/f']);
    const custom = await registerUrlHandler({ platform: 'win32', home, osHome: 'C:\\Users\\me', exec: ok, env: { UNCAGE_HOME: home }, spec });
    expect(custom.registered).toBe(false);
  });
});
