import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AGENT_HELP, SERVICE_MANAGED, agentCommand } from './commands/agent.js';
import { versionOutput } from './commands/version.js';
import { helpText, main } from './main.js';
import type { Io } from './output.js';
import { versionLine } from './version.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

function capture(): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (t) => void stdout.push(t), err: (t) => void stderr.push(t) };
}

describe('uncage version', () => {
  it('prints @uncage/cli <version> (protocol <min>–<max>), then the Node in use', async () => {
    expect(versionLine()).toBe(`@uncage/cli ${pkg.version} (protocol 1.0–1.0)`);
    expect(versionOutput({ version: 'v22.23.4', execPath: '/opt/node/bin/node' })).toBe(`${versionLine()}\nnode v22.23.4 (/opt/node/bin/node)`);
    for (const argv of [['version'], ['--version'], ['-v']]) {
      const io = capture();
      expect(await main(argv, io)).toBe(0);
      expect(io.stdout[0]!.split('\n')[0]).toBe(versionLine());
    }
    // Keep the prerelease suffix in the advertised CLI version.
    expect(/^@uncage\/cli (\S+)/.exec(versionOutput())?.[1]).toBe(pkg.version);
  });

  it('the built bin prints it', () => {
    const out = execFileSync(process.execPath, [BIN, 'version'], { encoding: 'utf8' });
    expect(out.split('\n')[0]).toBe(`@uncage/cli ${pkg.version} (protocol 1.0–1.0)`);
  });
});

describe('uncage help and dispatch', () => {
  it('lists the commands; help <command> and <command> --help print its help', async () => {
    const io = capture();
    expect(await main([], io)).toBe(0);
    expect(io.stdout[0]).toBe(helpText());
    expect(io.stdout[0]).toMatch(/^\s+agent\s+Run the agent/m);
    expect(io.stdout[0]).toMatch(/^\s+version\s+/m);
    const h = capture();
    expect(await main(['help', 'agent'], h)).toBe(0);
    expect(h.stdout[0]).toBe(AGENT_HELP);
    const a = capture();
    expect(await main(['agent', '--help'], a)).toBe(0);
    expect(a.stdout[0]).toBe(AGENT_HELP);
  });

  it('an unknown command or argument is a usage error (exit 2)', async () => {
    const io = capture();
    expect(await main(['setup'], io)).toBe(2);
    expect(io.stderr[0]).toMatch(/^Unknown command "setup"/);
    const bad = capture();
    expect(await main(['agent', '--nope'], bad)).toBe(2);
    expect(bad.stderr[0]).toMatch(/^Unknown argument --nope/);
    const extra = capture();
    expect(await main(['version', 'x'], extra)).toBe(2);
  });

  it('uncage agent without --foreground defers to an installed service', async () => {
    const io = capture();
    expect(await agentCommand({ serviceInstalled: async () => true }).run([], io)).toBe(0);
    expect(io.stdout).toEqual([SERVICE_MANAGED]);
    expect(SERVICE_MANAGED).toBe('The background agent is managed by the service: uncage service status');
  });
});
