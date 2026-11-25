import type { ExecFn } from '@uncage/agent';
import type { ServiceSpec } from './types.js';

/** A spec as `serviceSpec` makes it, for `home`. */
export const specFor = (home: string, o: Partial<ServiceSpec> = {}): ServiceSpec => ({
  nodePath: '/opt/node/bin/node',
  cliEntry: '/opt/node/lib/node_modules/@uncage/cli/dist/bin.js',
  args: ['agent', '--foreground'],
  env: { PATH: '/opt/node/bin:/usr/bin:/bin', HOME: home },
  workingDir: home,
  logsDir: `${home}/.uncage/logs`,
  ...o,
});

/** A fake `launchctl`: loaded labels run with pid 4242; every call is recorded. */
export function fakeLaunchctl() {
  const loaded = new Set<string>();
  const calls: string[][] = [];
  const fail = (msg: string) => Object.assign(new Error(msg), { code: 113, stderr: msg });
  const exec: ExecFn = async (file, args) => {
    calls.push([file, ...args]);
    if (file !== 'launchctl') return { stdout: '', stderr: '' };
    const [cmd, a, b] = args;
    if (cmd === 'print') {
      if (!loaded.has(a!)) throw fail(`Could not find service "${a}"`);
      return { stdout: `${a} = {\n\tstate = running\n\tpid = 4242\n}\n`, stderr: '' };
    }
    if (cmd === 'bootstrap') {
      const label = /([^/]+)\.plist$/.exec(b!)![1]!;
      loaded.add(`${a}/${label}`);
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'bootout') {
      if (!loaded.delete(a!)) throw fail('Boot-out failed: 3: No such process');
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'kickstart') {
      const target = args[args.length - 1]!;
      if (!loaded.has(target)) throw fail('Could not find service');
    }
    return { stdout: '', stderr: '' };
  };
  return { exec, loaded, calls };
}
