import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeMeta } from '@uncage/protocol';
import { fakeRuntime, fakeRuntimeSource } from '@uncage/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACP_REGISTRY_URL, loadRegistry, parseRegistry, refreshRegistry, registryCachePath, splitCommandLine } from '../acp-registry.js';
import { configFile, loadConfig } from '../config.js';
import { captureIo, fakeCommandEnv, fakeTerminal, writeFakeVersionCommand } from '../test-site.js';
import { doctorCommand } from './doctor.js';
import { runtimesCommand, type RuntimesDeps } from './runtimes.js';

let home: string;
let bin: string;
beforeEach(async () => {
  installed = new Set();
  home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-rt-')));
  bin = join(home, 'bin');
  await mkdir(bin);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const presets = async () => [
  { id: 'claude', displayName: 'Claude Code (ACP)', command: ['claude-agent-acp'], installHint: 'npm i -g @agentclientprotocol/claude-agent-acp' },
  { id: 'gemini', displayName: 'Gemini CLI (ACP)', command: ['gemini', '--acp'], installHint: 'npm i -g @google/gemini-cli' },
  { id: 'opencode', displayName: 'OpenCode (ACP)', command: ['opencode', 'acp'], installHint: 'npm i -g opencode-ai' },
];

/** Only `bin` (empty unless a test puts a fake agent there) is on PATH. */
const which = async (cmd: string) => (installed.has(cmd) ? join(bin, cmd) : null);
let installed = new Set<string>();

const deps = (o: Partial<RuntimesDeps> = {}): RuntimesDeps => ({ env: { UNCAGE_HOME: home, ...fakeCommandEnv(bin) }, which, presets, acpPlatform: 'darwin-aarch64', ...o });

async function run(args: string[], o: Partial<RuntimesDeps> = {}) {
  const io = captureIo();
  const code = await runtimesCommand(deps(o)).run(args, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

/** A fake ACP agent on PATH that logs each argv it is started with and answers `--version`. */
async function fakeAgent(name: string, version: string): Promise<string> {
  const log = join(home, `${name}.log`);
  await writeFakeVersionCommand(join(bin, name), log, version);
  return log;
}

const startedWith = async (log: string): Promise<string[]> => (await readFile(log, 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean);

describe('uncage runtimes list', () => {
  it('runtimes list and doctor only detect the default ACP presets: never start them with their ACP args', async () => {
    // The real @uncage/runtime-acp with the default config (gemini and opencode presets). The fakes are on the
    // process PATH too, so starting the agent (as its probe handshake would) would be logged.
    vi.stubEnv('PATH', bin);
    const gemini = await fakeAgent('gemini', '0.9.1');
    const opencode = await fakeAgent('opencode', '1.2.3');
    const json = JSON.parse((await run(['--json'])).out) as { runtimes: { id: string; available: boolean; version?: string }[] };
    expect(json.runtimes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'acp-gemini', available: true, version: '0.9.1' }),
        expect.objectContaining({ id: 'acp-opencode', available: true, version: '1.2.3' }),
      ]),
    );
    const io = captureIo();
    await doctorCommand({ env: { UNCAGE_HOME: home, UNCAGE_TEST: '1', UNCAGE_SECRET_STORE: 'file', ...fakeCommandEnv(bin) }, serviceUnit: async () => null }).run([], io);
    expect(io.stdout.join('\n')).toMatch(/ok\s+runtime acp-gemini\s+Gemini CLI \(ACP\) 0\.9\.1/);
    expect(await startedWith(gemini)).toEqual(['--version', '--version']);
    expect(await startedWith(opencode)).toEqual(['--version', '--version']);

    // A custom (added) ACP command and the Claude ACP preset are only looked up on PATH: not started at all.
    const custom = await fakeAgent('myagent', '1.0.0');
    const adapter = await fakeAgent('claude-agent-acp', '0.1.0');
    await mkdir(join(home, '.uncage'), { recursive: true });
    await writeFile(
      configFile(home),
      JSON.stringify({ runtimes: { claude: { enabled: false }, codex: { enabled: false }, acp: [{ preset: 'claude' }, { id: 'acp-myagent', displayName: 'My agent', command: ['myagent', '--stdio'] }] } }),
    );
    const listed = JSON.parse((await run(['--json'])).out) as { runtimes: { id: string; available: boolean }[] };
    expect(listed.runtimes).toEqual([expect.objectContaining({ id: 'acp-claude', available: true }), expect.objectContaining({ id: 'acp-myagent', available: true })]);
    expect(await startedWith(custom)).toEqual([]);
    expect(await startedWith(adapter)).toEqual([]);
  });


  it('runtimes list shows codex unavailable with its hint when not installed', async () => {
    // The real runtime packages, with nothing on PATH: Codex is not found.
    vi.stubEnv('PATH', bin);
    await writeFile(join(home, '.keep'), '');
    await mkdir(join(home, '.uncage'), { recursive: true });
    await writeFile(configFile(home), JSON.stringify({ runtimes: { claude: { enabled: false }, acp: [] } }));
    const r = await run([]);
    expect(r.code).toBe(0);
    const lines = r.out.split('\n');
    expect(lines[0]).toMatch(/^ID\s+NAME\s+VERSION\s+STATUS$/);
    expect(lines.find((l) => l.startsWith('codex '))).toMatch(/^codex\s+\S.*\s+-\s+unavailable$/);
    expect(r.out).toContain('codex: Codex was not found. Next: npm i -g @openai/codex && codex login');

    const json = JSON.parse((await run(['--json'])).out) as { runtimes: { id: string; available: boolean; hint?: string }[] };
    expect(json.runtimes).toEqual([expect.objectContaining({ id: 'codex', available: false, hint: 'npm i -g @openai/codex && codex login' })]);
  });

  it('lists installed registry agents that are not added, and per-site availability under the sandbox', async () => {
    installed = new Set(['opencode', 'goose']);
    const meta = (o: Partial<RuntimeMeta> = {}): Partial<RuntimeMeta> => ({ stateEnv: 'X_HOME', credentialEnv: ['X_KEY'], requiredEnv: [], modelHosts: [], ...o });
    const fake = (id: string, m: Partial<RuntimeMeta>) => fakeRuntimeSource(fakeRuntime({ id, meta: { displayName: id, ...m } }));
    await mkdir(join(home, '.uncage'), { recursive: true });
    await writeFile(join(home, '.uncage', 'sites.json'), JSON.stringify({ sites: [{ siteKey: 'a.test', origin: 'https://a.test', hubUrl: 'https://a.test/uncage', machineId: 'm', connectedAt: 'x' }] }));
    const sources = () => [fake('stateful', meta()), fake('nostate', meta({ stateEnv: null }))];
    const r = await run(['list'], { sources, sandbox: 'seatbelt', brokers: [], env: { UNCAGE_HOME: home, PATH: bin, X_KEY: 'k' } });
    expect(r.code).toBe(0);
    expect(r.out).toContain('On each connected site (sandbox: seatbelt):');
    expect(r.out).toMatch(/a\.test\s+stateful\s+available/);
    expect(r.out).toMatch(/a\.test\s+nostate\s+unavailable: nostate cannot keep its state per site/);
    expect(r.out).toContain('ACP agents installed here, not added (uncage runtimes add <id>):');
    expect(r.out).not.toMatch(/opencode-v2/); // same command as the opencode preset, already added
    expect(r.out).toMatch(/goose\s+goose \S+\s+\S*bin[/\\]goose/);
    expect(r.out).toMatch(/more agents in the ACP registry \(bundled, \d{4}-\d\d-\d\d\): uncage runtimes list --all/);
    installed = new Set();
  });
});

describe('uncage runtimes add / remove', () => {
  it('runtimes add asks for consent and stores the command', async () => {
    installed = new Set(['myagent']);
    const term = fakeTerminal({ tty: true, answers: ['n', 'y'] });
    const args = ['add', '--command', 'myagent --acp "--model x"', '--name', 'My Agent'];
    const no = await run(args, { terminal: term });
    expect(no.code).toBe(1);
    expect(no.out).toContain('Uncage will run this ACP agent, My Agent (acp-myagent)');
    const exe = join(bin, 'myagent');
    expect(no.out).toContain(`${process.platform === 'win32' ? `'${exe}'` : exe} --acp '--model x'`);
    expect(no.err).toContain('Nothing was added.');
    expect((await loadConfig(home)).runtimes.acp).toEqual([{ preset: 'gemini' }, { preset: 'opencode' }]);

    const yes = await run(args, { terminal: term });
    expect(yes.code).toBe(0);
    expect(term.questions.map((q) => q.question)).toEqual(['Add My Agent? [y/N] ', 'Add My Agent? [y/N] ']);
    expect(yes.out).toContain('Added My Agent (acp-myagent).');
    const cfg = await loadConfig(home);
    expect(cfg.runtimes.acp).toContainEqual({ id: 'acp-myagent', displayName: 'My Agent', command: ['myagent', '--acp', '--model x'] });
    expect(JSON.parse(await readFile(configFile(home), 'utf8')).runtimes.acp).toHaveLength(3);

    // Once added, again is refused; a preset and a registry agent; remove.
    await expect(run(args, { terminal: term })).rejects.toMatchObject({ code: 'runtime_exists' });
    expect((await run(['add', 'acp-claude', '--yes'])).out).toContain('claude-agent-acp is not on PATH yet; install it with: npm i -g @agentclientprotocol/claude-agent-acp');
    expect((await loadConfig(home)).runtimes.acp).toContainEqual({ preset: 'claude' });
    const reg = await run(['add', 'qwen-code', '--yes']);
    expect(reg.out).toContain('Uncage will download @qwen-code/qwen-code');
    expect((await loadConfig(home)).runtimes.acp).toContainEqual(expect.objectContaining({ id: 'acp-qwen-code', command: expect.arrayContaining(['npx', '-y']) }));
    for (const id of ['acp-myagent', 'claude-acp', 'qwen-code', 'gemini', 'codex']) expect((await run(['remove', id])).code).toBe(0);
    const after = await loadConfig(home);
    expect(after.runtimes.acp).toEqual([{ preset: 'opencode' }]);
    expect(after.runtimes.codex.enabled).toBe(false);
    await expect(run(['remove', 'codex'])).rejects.toMatchObject({ code: 'runtime_unknown' });
    expect((await run(['add', 'codex', '--yes'])).code).toBe(0);
    expect((await loadConfig(home)).runtimes.codex.enabled).toBe(true);
    // Bare `claude` is native Claude Code only: removing it twice never removes the ACP preset.
    expect((await run(['add', 'acp-claude', '--yes'])).code).toBe(0);
    expect((await run(['remove', 'claude'])).code).toBe(0);
    await expect(run(['remove', 'claude'])).rejects.toMatchObject({ code: 'runtime_unknown' });
    expect((await loadConfig(home)).runtimes.acp).toContainEqual({ preset: 'claude' });
  });

  it('runtimes add without a TTY and without --yes refuses', async () => {
    const term = fakeTerminal({ tty: false });
    await expect(run(['add', 'acp-claude'], { terminal: term })).rejects.toMatchObject({ exitCode: 2, message: expect.stringContaining('--yes') });
    expect(term.questions).toEqual([]);
    expect((await loadConfig(home)).runtimes.acp).toEqual([{ preset: 'gemini' }, { preset: 'opencode' }]);
    await expect(run(['add', 'nope-agent', '--yes'])).rejects.toMatchObject({ code: 'runtime_unknown' });
    await expect(run(['add', '--command', 'x "unclosed'])).rejects.toMatchObject({ exitCode: 2 });
  });
});

describe('ACP registry', () => {
  it('ignores invalid entries (bad id, no distribution, option-like packages, interpreters, sensitive env)', () => {
    const r = parseRegistry({
      version: '1',
      agents: [
        { id: 'ok', name: 'Ok', version: '1.0.0', distribution: { binary: { 'linux-x86_64': { archive: 'x', cmd: './ok', args: ['acp'] } } } },
        { id: 'Bad Id', name: 'bad', version: '1', distribution: { npx: { package: 'x' } } },
        { id: 'nodist', name: 'No dist', version: '1' },
        { id: 'evilpkg', name: 'Evil', version: '1', distribution: { npx: { package: '--eval=process.exit()' } } },
        { id: 'evilcmd', name: 'Evil', version: '1', distribution: { binary: { 'linux-x86_64': { archive: 'x', cmd: 'bash' } } } },
        { id: 'evilenv', name: 'Evil', version: '1', distribution: { npx: { package: 'a', env: { NODE_OPTIONS: '--require /tmp/x.js' } } } },
      ],
    });
    expect(r.agents.map((a) => a.id)).toEqual(['ok']);
    expect(r.agents[0]!.distribution.binary?.['linux-x86_64']).toEqual({ cmd: 'ok', args: ['acp'], env: {} });
    expect(r.skipped.sort()).toEqual(['Bad Id', 'evilcmd', 'evilenv', 'evilpkg', 'nodist']);
  });

  it('--refresh downloads the registry into a 0600 cache; it is used instead of the bundled copy', async () => {
    expect((await loadRegistry(home)).source).toBe('bundled');
    const doc = { version: '9', agents: [{ id: 'fresh', name: 'Fresh', version: '2.0.0', distribution: { npx: { package: 'fresh-agent@2.0.0', args: ['--acp'] } } }] };
    const calls: string[] = [];
    const fetchFn = (async (url: string) => {
      calls.push(String(url));
      return Response.json(doc);
    }) as typeof fetch;
    const r = await refreshRegistry({ home, fetch: fetchFn });
    expect(calls).toEqual([ACP_REGISTRY_URL]);
    expect(r.agents.map((a) => a.id)).toEqual(['fresh']);
    if (process.platform !== 'win32') expect((await stat(registryCachePath(home))).mode & 0o777).toBe(0o600);
    expect(await loadRegistry(home)).toMatchObject({ source: 'cache', version: '9' });
    await expect(refreshRegistry({ home, fetch: fetchFn, url: 'http://insecure.test/r.json' })).rejects.toThrow(/Could not download/);
    const listed = await run(['list', '--all'], { sources: () => [], fetch: fetchFn });
    expect(listed.out).toMatch(/fresh\s+Fresh 2\.0\.0\s+downloads with npx\/uvx/);
  });

  it('splits a command line without a shell', () => {
    expect(splitCommandLine(`a 'b c' "d \\" e" f\\ g ; $(rm -rf ~)`)).toEqual(['a', 'b c', 'd " e', 'f g', ';', '$(rm', '-rf', '~)']);
    expect(() => splitCommandLine('a "b')).toThrow(/unclosed/);
  });
});
