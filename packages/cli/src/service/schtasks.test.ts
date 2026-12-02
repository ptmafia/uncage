import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ExecFn } from '@uncage/agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { serviceLauncherFiles } from '../daemon/launcher.js';
import { agentService, NO_CUSTOM_HOME_TASK } from './index.js';
import { TASK_NAME, conhostPath, parseTaskCsvStatus, parseTaskXml, schtasksService, taskXml, winQuote, winSplit } from './schtasks.js';
import type { ServiceSpec } from './types.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'uncage-schtasks-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const winSpec = (o: Partial<ServiceSpec> = {}): ServiceSpec => ({
  nodePath: 'C:\\Program Files\\nodejs\\node.exe',
  cliEntry: 'C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\node_modules\\@uncage\\cli\\dist\\bin.js',
  args: ['agent', '--foreground'],
  env: { PATH: 'C:\\Program Files\\nodejs;C:\\Windows\\System32', HOME: 'C:\\Users\\Jane Doe' },
  workingDir: 'C:\\Users\\Jane Doe',
  logsDir: 'C:\\Users\\Jane Doe\\.uncage\\logs',
  ...o,
});

describe('schtasks', () => {
  it('schtasks command quoting survives spaces in paths', () => {
    const spec = winSpec();
    const xml = taskXml(spec, 'DESKTOP\\Jane Doe', 'C:\\Windows\\System32\\conhost.exe');
    const args = /<Arguments>([\s\S]*?)<\/Arguments>/.exec(xml)![1]!;
    expect(args).toBe(
      '--headless "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\node_modules\\@uncage\\cli\\dist\\bin.js" agent --foreground --service',
    );
    expect(winSplit(args)).toEqual(['--headless', spec.nodePath, spec.cliEntry, 'agent', '--foreground', '--service']);
    expect(xml).toContain('<UserId>DESKTOP\\Jane Doe</UserId>');
    expect(xml).toContain('<LogonTrigger>');
    expect(parseTaskXml(xml)).toEqual(spec);
    // Quotes and trailing backslashes (MSVC rules) round-trip too.
    for (const a of ['C:\\a b\\', 'say "hi"', 'x\\\\"y', '', 'plain']) expect(winSplit(winQuote(a))).toEqual([a]);
    // Task Scheduler would expand %VAR% in the program or arguments: refused.
    expect(() => taskXml(winSpec({ cliEntry: 'C:\\50%\\bin.js' }), 'me')).toThrow(/"%"/);
  });

  it('reads the task status from schtasks CSV', () => {
    const csv = '"HostName","TaskName","Status"\r\n"PC","\\Uncage Agent","Running"\r\n';
    expect(parseTaskCsvStatus(csv)).toBe('Running');
    expect(parseTaskCsvStatus('"HostName","TaskName","Status"\r\n"PC","\\Uncage Agent","Ready"\r\n')).toBe('Ready');
    expect(parseTaskCsvStatus('')).toBeNull();
  });

  it('install creates the task "Uncage Agent" from the XML and runs it; uninstall twice', async () => {
    let exists = false;
    const calls: string[][] = [];
    const exec: ExecFn = async (file, args) => {
      calls.push([file, ...args]);
      if (args[0] === '/create') exists = true;
      if (args[0] === '/delete') exists = false;
      if (args[0] === '/query') {
        if (!exists) throw Object.assign(new Error('ERROR: The system cannot find the file specified.'), { code: 1 });
        return { stdout: '"HostName","TaskName","Status"\r\n"PC","\\Uncage Agent","Running"\r\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const env = { SystemRoot: 'C:\\Windows', USERDOMAIN: 'PC', USERNAME: 'jane' };
    const s = schtasksService({ platform: 'win32', home, osHome: home, env, exec, lockHolder: async () => (exists ? 555 : null) });
    const spec = winSpec({ logsDir: join(home, '.uncage', 'logs') });
    expect((await s.install(spec)).change).toBe('installed');
    expect(calls.find((c) => c[1] === '/create')!.slice(1, 4)).toEqual(['/create', '/tn', TASK_NAME]);
    expect(calls.some((c) => c[1] === '/run')).toBe(true);
    expect(await s.status()).toMatchObject({ installed: true, running: true, pid: 555, unitPath: 'Uncage Agent', spec });
    expect((await s.install(spec)).change).toBe('unchanged');
    expect(await s.uninstall()).toEqual({ removed: true });
    // Only a node.exe with that pid is ended (a reused pid of another program is left alone).
    expect(calls.find((c) => /taskkill/.test(c[0]!) && c.includes('PID eq 555'))!.slice(1)).toEqual(['/fi', 'PID eq 555', '/im', 'node.exe', '/t', '/f']);
    expect(await s.uninstall()).toEqual({ removed: false });
    expect(conhostPath(env)).toBe('C:\\Windows\\System32\\conhost.exe');
  });

  it('stopping the task ends the launcher named by its pid file, as node.exe only', async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (file, args) => {
      calls.push([file, ...args]);
      return { stdout: '"HostName","TaskName","Status"\r\n"PC","\\Uncage Agent","Running"\r\n', stderr: '' };
    };
    const { pidFile } = serviceLauncherFiles(home);
    await mkdir(dirname(pidFile), { recursive: true });
    await writeFile(pidFile, '777');
    const s = schtasksService({ platform: 'win32', home, osHome: home, env: { SystemRoot: 'C:\\Windows' }, exec, lockHolder: async () => null });
    expect(await s.stop()).toBe(true);
    const kills = calls.filter((c) => /taskkill/.test(c[0]!)).map((c) => c.slice(1));
    expect(kills).toEqual([['/fi', 'PID eq 777', '/im', 'node.exe', '/t', '/f']]);
    expect(existsSync(pidFile)).toBe(false);
  });

  it('a custom UNCAGE_HOME has no Windows task (it could not carry UNCAGE_HOME)', async () => {
    const s = await agentService({ platform: 'win32', home, osHome: 'C:\\Users\\jane', env: { UNCAGE_HOME: home }, exec: async () => ({ stdout: '', stderr: '' }) });
    expect(s.kind).toBe('none');
    expect((await s.status()).detail).toBe(NO_CUSTOM_HOME_TASK);
    await expect(s.install(winSpec())).rejects.toThrow(/UNCAGE_HOME/);
  });
});
