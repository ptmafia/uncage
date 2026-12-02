import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, win32 } from 'node:path';
import { agentLockHolder } from '@uncage/agent';
import { systemTool } from '@uncage/protocol/node';
import { serviceLauncherFiles } from '../daemon/launcher.js';
import { assertDefinitionValues, sameSpec } from './spec.js';
import type { AgentService, ServiceDeps, ServiceSpec, ServiceStatus } from './types.js';

export const TASK_NAME = 'Uncage Agent';

/** Appended to the task's command: `uncage agent` runs as the service's launcher (logs, restarts). */
const SERVICE_FLAG = '--service';

/** `%SystemRoot%\System32\conhost.exe`, resolved (a task's command is not expanded reliably). */
export function conhostPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR ?? 'C:\\Windows';
  return win32.join(root, 'System32', 'conhost.exe');
}

/** `DOMAIN\user` of the person installing (the task's logon trigger and principal). */
export function windowsUser(env: NodeJS.ProcessEnv): string {
  const user = env.USERNAME ?? userInfo().username;
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${user}` : user;
}

/** Element text: `&`, `<`, `>` (quotes need no escaping outside attributes). */
const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unxml = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

/**
 * One argument for a Windows command line (MSVC CRT rules): quoted when it is a path or holds
 * spaces/quotes; backslashes before a quote (and at the end) are doubled, quotes become `\"`.
 */
export function winQuote(a: string): string {
  if (a !== '' && /^[A-Za-z0-9_.=:,+@-]+$/.test(a)) return a;
  let out = '"';
  let bs = 0;
  for (const ch of a) {
    if (ch === '\\') bs++;
    else if (ch === '"') {
      out += '\\'.repeat(bs * 2 + 1) + '"';
      bs = 0;
    } else {
      out += '\\'.repeat(bs) + ch;
      bs = 0;
    }
  }
  return `${out}${'\\'.repeat(bs * 2)}"`;
}

/** Splits a Windows command line the way the MSVC CRT does (inverse of `winQuote`). */
export function winSplit(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i++;
    if (i >= line.length) break;
    let w = '';
    let inQuote = false;
    for (; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === '\\') {
        let n = 0;
        while (line[i] === '\\') {
          n++;
          i++;
        }
        if (line[i] === '"') {
          w += '\\'.repeat(Math.floor(n / 2));
          if (n % 2 === 1) w += '"';
          else inQuote = !inQuote;
        } else {
          w += '\\'.repeat(n);
          i--;
        }
      } else if (ch === '"') inQuote = !inQuote;
      else if (!inQuote && (ch === ' ' || ch === '\t')) break;
      else w += ch;
    }
    out.push(w);
  }
  return out;
}

const tag = (text: string, name: string): string | undefined => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text);
  return m ? unxml(m[1]!) : undefined;
};

/**
 * The scheduled task, as a UTF-16 XML document for `schtasks /create /xml`: runs at `userId`'s logon
 * (LogonTrigger.UserId), as that user with an interactive token and least privilege (no UAC), one
 * instance, no time limit, restarted every minute when it fails to run (999 times), not stopped on
 * battery, hidden. Exec: `conhost.exe --headless "<node>" "<bin.js>" agent --foreground --service` (no
 * console window). `--service`: Node has no `process.execve` on Windows, so that process is a
 * launcher (`runLauncher`) that starts the agent as a child with the minimal environment, writes its
 * output to `<logsDir>\agent.log`, and starts it again 10 s after a non-zero exit (Task Scheduler's
 * RestartOnFailure covers only a task that fails to launch). A task has no environment of its own (the agent inherits the user's); the spec's env and
 * logs folder are kept in `Documentation` so `parseTaskXml` can read the spec back.
 */
export function taskXml(spec: ServiceSpec, userId: string, conhost: string = conhostPath()): string {
  assertDefinitionValues(spec, 'schtasks');
  if (/[\r\n]/.test(userId)) throw new Error('Cannot install the background agent: the Windows user name contains a line break.');
  const args = ['--headless', spec.nodePath, spec.cliEntry, ...spec.args, SERVICE_FLAG];
  const doc = JSON.stringify({ uncage: 1, env: spec.env, logsDir: spec.logsDir });
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Uncage agent: connects this computer to the websites you approved. Remove with "uncage service uninstall".</Description>
    <Documentation>${xml(doc)}</Documentation>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xml(userId)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xml(userId)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(conhost)}</Command>
      <Arguments>${xml(args.map(winQuote).join(' '))}</Arguments>
      <WorkingDirectory>${xml(spec.workingDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

/** Reads a spec back from a task document written by `taskXml` (null when it is not one). */
export function parseTaskXml(text: string): ServiceSpec | null {
  const t = text.replace(/^\uFEFF/, '');
  const command = tag(t, 'Command');
  const args = tag(t, 'Arguments');
  if (command === undefined || args === undefined) return null;
  let argv = winSplit(args);
  if (/(^|\\)conhost(\.exe)?$/i.test(command) && argv[0] === '--headless') argv = argv.slice(1);
  else argv = [command, ...argv];
  if (argv.length < 2) return null;
  if (argv[argv.length - 1] === SERVICE_FLAG) argv = argv.slice(0, -1);
  let doc: { env?: Record<string, string>; logsDir?: string } = {};
  try {
    doc = JSON.parse(tag(t, 'Documentation') ?? '{}') as typeof doc;
  } catch {
    // not ours, or edited by hand
  }
  return { nodePath: argv[0]!, cliEntry: argv[1]!, args: argv.slice(2), env: doc.env ?? {}, workingDir: tag(t, 'WorkingDirectory') ?? '', logsDir: doc.logsDir ?? '' };
}

/** Rows of `schtasks /query /fo csv /v` → the `Status` of the first task row (e.g. `Running`, `Ready`). */
export function parseTaskCsvStatus(csv: string): string | null {
  const rows = csv
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => [...l.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1]!.replace(/""/g, '"')));
  const header = rows[0];
  const row = rows.find((r, i) => i > 0 && r.join() !== header?.join());
  if (!header || !row) return null;
  const col = header.indexOf('Status');
  if (col >= 0) return row[col] ?? null;
  return row.includes('Running') ? 'Running' : null; // localized headers
}

const errText = (e: unknown): string => `${(e as { stderr?: string }).stderr ?? ''} ${(e as Error).message ?? ''}`.trim();

/**
 * Windows: a scheduled task `Uncage Agent` for the current user (`schtasks /create /xml`). Ending a
 * task stops only conhost: the agent itself (the pid holding the agent lock) is ended too.
 */
export function schtasksService(d: ServiceDeps): AgentService {
  const user = d.username ?? windowsUser(d.env);
  const dir = join(d.home, '.uncage', 'service');
  const defPath = join(dir, 'agent-task.xml');
  const conhost = conhostPath(d.env);
  const tool = (name: 'schtasks' | 'taskkill') => systemTool(name, { platform: 'win32', env: d.env });
  const schtasks = (...args: string[]) => d.exec(tool('schtasks'), args);
  const holder = d.lockHolder ?? (() => agentLockHolder(d.home));
  const ok = (p: Promise<unknown>): Promise<boolean> =>
    p.then(
      () => true,
      () => false,
    );
  const exists = () => ok(schtasks('/query', '/tn', TASK_NAME));
  const readSpec = async (): Promise<ServiceSpec | null> => {
    const raw = await readFile(defPath).catch(() => null);
    if (!raw) return null;
    const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.subarray(2).toString('utf16le') : raw.toString('utf8');
    return parseTaskXml(text);
  };
  const { pidFile } = serviceLauncherFiles(d.home);
  // Only a node.exe with that pid (a stale pid file or lock may name a reused pid of another program).
  const killNode = (pid: number) =>
    d.exec(tool('taskkill'), ['/fi', `PID eq ${pid}`, '/im', 'node.exe', '/t', '/f']).catch(() => undefined);
  const end = async () => {
    await schtasks('/end', '/tn', TASK_NAME).catch(() => undefined);
    // Ending the task stops only conhost: end the launcher (and with /t its agent), then any agent left.
    const launcher = Number.parseInt((await readFile(pidFile, 'utf8').catch(() => '')).trim(), 10);
    if (Number.isSafeInteger(launcher) && launcher > 0) await killNode(launcher);
    const pid = await holder();
    if (pid !== null) await killNode(pid);
    await rm(pidFile, { force: true });
  };

  return {
    kind: 'schtasks',
    name: TASK_NAME,
    async install(spec) {
      assertDefinitionValues(spec, 'schtasks');
      const had = await exists();
      if (had && sameSpec(await readSpec(), spec)) {
        if ((await holder()) === null) await schtasks('/run', '/tn', TASK_NAME);
        return { unitPath: TASK_NAME, change: 'unchanged', notes: [] };
      }
      await mkdir(spec.logsDir, { recursive: true });
      await mkdir(dir, { recursive: true });
      // schtasks reads the file as UTF-16 (BOM) like the document declares.
      await writeFile(defPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml(spec, user, conhost), 'utf16le')]));
      try {
        await schtasks('/create', '/tn', TASK_NAME, '/xml', defPath, '/f');
      } catch (e) {
        throw new Error(`schtasks /create failed: ${errText(e)}`, { cause: e });
      }
      await end();
      await schtasks('/run', '/tn', TASK_NAME);
      return { unitPath: TASK_NAME, change: had ? 'replaced' : 'installed', notes: [] };
    },
    async uninstall() {
      if (!(await exists())) {
        await rm(defPath, { force: true });
        return { removed: false };
      }
      await end();
      await schtasks('/delete', '/tn', TASK_NAME, '/f');
      await rm(defPath, { force: true });
      return { removed: true };
    },
    async start() {
      if (!(await exists())) return false;
      if ((await holder()) === null) await schtasks('/run', '/tn', TASK_NAME);
      return true;
    },
    async stop() {
      if (!(await exists())) return false;
      await end();
      return true;
    },
    async restart() {
      if (!(await exists())) return false;
      await end();
      await schtasks('/run', '/tn', TASK_NAME);
      return true;
    },
    async status(): Promise<ServiceStatus> {
      let csv: string;
      try {
        csv = (await schtasks('/query', '/tn', TASK_NAME, '/fo', 'csv', '/v')).stdout;
      } catch {
        return { kind: 'schtasks', installed: false, running: false, pid: null, unitPath: null, spec: null };
      }
      const st = parseTaskCsvStatus(csv);
      const pid = await holder();
      const running = pid !== null ? true : st === null ? null : st === 'Running';
      return {
        kind: 'schtasks',
        installed: true,
        running,
        pid,
        unitPath: TASK_NAME,
        spec: await readSpec(),
        ...(st && st !== 'Running' && pid === null && { detail: st }),
      };
    },
  };
}
