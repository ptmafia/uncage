import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeAcpCommand } from '@uncage/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AcpExitError, AcpProtocolError, CLIENT_CAPABILITIES, initializeAgent, startAcpAgent, type AcpAgentProcess } from './process.js';

let dir: string;
const started: AcpAgentProcess[] = [];
beforeEach(async () => {
  dir = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-acp-proc-')));
});
afterEach(async () => {
  for (const p of started.splice(0)) await p.kill(100);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

const handlers = { onUpdate: () => undefined, onPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }) };
function start(spec = fakeAcpCommand(), env: Record<string, string> = {}): AcpAgentProcess {
  const p = startAcpAgent(spec, { cwd: dir, env: { PATH: process.env.PATH ?? '', ...env }, wrap: null, handlers });
  started.push(p);
  return p;
}
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('startAcpAgent / initializeAgent', () => {
  it('initializes without fs or terminal capabilities; stdin EOF ends the agent', async () => {
    const trace = join(dir, 'trace.jsonl');
    const p = start(undefined, { UNCAGE_FAKE_TRACE: trace });
    const init = await initializeAgent(p, 10_000);
    expect(init.agentInfo).toMatchObject({ name: 'fake-acp', version: '1.0.0' });
    const sent = JSON.parse(readFileSync(trace, 'utf8').trim().split('\n')[0]!) as { method: string; params: Record<string, unknown> };
    expect(sent).toMatchObject({ method: 'initialize', params: { protocolVersion: 1, clientCapabilities: CLIENT_CAPABILITIES, clientInfo: { name: 'uncage' } } });
    expect(CLIENT_CAPABILITIES).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    p.end();
    expect(await p.exited).toMatchObject({ code: 0 });
  });

  it('rejects another protocol version, an exit before initialize (with stderr), a missing command and a timeout', async () => {
    await expect(initializeAgent(start(undefined, { UNCAGE_FAKE_ACP_PROTOCOL: '2' }), 10_000)).rejects.toBeInstanceOf(AcpProtocolError);

    const failing = start({ file: process.execPath, args: ['-e', 'process.stderr.write("no config\\n"); process.exit(3)'] });
    const err = await initializeAgent(failing, 10_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcpExitError);
    expect((err as AcpExitError).message).toMatch(/code 3.*no config/);

    const missing = start({ file: join(dir, 'no-such-agent'), args: [] });
    await expect(initializeAgent(missing, 10_000)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(missing.spawnError()).toMatchObject({ code: 'ENOENT' });

    const silent = start({ file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] });
    await expect(initializeAgent(silent, 200)).rejects.toThrow(/within 200 ms/);
  });

  it.skipIf(process.platform === 'win32')('kill ends the agent and what it started (its process group)', async () => {
    const script = join(dir, 'agent.sh');
    const fake = fakeAcpCommand();
    writeFileSync(script, `#!/bin/sh\nsleep 60 &\necho $! > "${dir}/child.pid"\nexec "${fake.file}" "${fake.args[0]}"\n`);
    chmodSync(script, 0o755);
    const p = start({ file: script, args: [] });
    await initializeAgent(p, 10_000);
    await vi.waitFor(() => expect(existsSync(join(dir, 'child.pid'))).toBe(true));
    const child = Number(readFileSync(join(dir, 'child.pid'), 'utf8'));
    expect(isAlive(child)).toBe(true);
    await p.kill(500);
    await vi.waitFor(() => expect(isAlive(child)).toBe(false), { timeout: 5_000 });
    expect(isAlive(p.child.pid!)).toBe(false);
  });
});
