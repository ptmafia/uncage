import { mkdtemp, readFile, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CapabilityManifest, RuntimeMeta } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import type { AuditInput } from '../audit.js';
import type { EgressProxyOptions } from '../proxy/proxy.js';
import { RunUnavailableError, type PrepareArgs } from '../runtime/environment.js';
import { TEST_CAPABILITIES } from '../runtime/test-support.js';
import { claudeKeychainBroker, type CredentialBroker, type SecretRead } from './credentials.js';
import { auditHost, describeSandbox, sandboxedRunEnvironment, type SandboxedRunEnvironmentOptions } from './environment.js';

const meta = (over: Partial<RuntimeMeta> = {}): RuntimeMeta => ({
  id: 'x',
  displayName: 'X',
  stateEnv: 'X_HOME',
  credentialEnv: ['X_KEY'],
  requiredEnv: [],
  modelHosts: ['api.model.test'],
  ...over,
});

const manifest = (over: Partial<CapabilityManifest> = {}): CapabilityManifest => ({
  version: 1,
  files: 'workspace',
  network: { allow: ['cdn.site.test'] },
  shell: 'workspace',
  tools: [],
  skills: [],
  maxPermission: 'write',
  ...over,
});

const args = (runtime: RuntimeMeta, over: Partial<PrepareArgs> = {}): PrepareArgs => ({
  site: 'site1',
  siteKey: 'site.test',
  origin: 'https://site.test',
  runtime,
  caps: TEST_CAPABILITIES,
  sessionId: 's1',
  runId: 'r1',
  permission: 'write',
  ...over,
});

const exists = (p: string) => stat(p).then(() => true, () => false);
const home = async () => realpath(await mkdtemp(join(tmpdir(), 'uncage-sbenv-')));

/** A fake proxy: records its options and whether it was closed. */
function fakeProxy() {
  const started: EgressProxyOptions[] = [];
  let closed = 0;
  const startProxy: SandboxedRunEnvironmentOptions['startProxy'] = async (opts) => {
    started.push(opts);
    return { url: 'http://127.0.0.1:47001', port: 47001, socketPath: null, close: async () => void closed++ };
  };
  return { started, startProxy, closed: () => closed };
}

const granted = (m: CapabilityManifest | null) => ({ manifest: async () => m });

describe('sandboxedRunEnvironment', () => {
  it('prepare starts a proxy with origin, allow list and model hosts and cleanup closes it', async () => {
    const p = fakeProxy();
    const env = sandboxedRunEnvironment({ home: await home(), env: { PATH: '/bin' }, grants: granted(manifest()), sandbox: 'weak', startProxy: p.startProxy });
    const run = await env.prepare(args(meta()));
    expect(p.started.map((s) => s.allow)).toEqual([['site.test:443', 'cdn.site.test', 'api.model.test']]);
    expect(run.network.allow).toEqual(['site.test:443', 'cdn.site.test', 'api.model.test']);
    expect(run.proxy).toEqual({ url: 'http://127.0.0.1:47001' });
    expect(p.closed()).toBe(0);
    await run.cleanup();
    expect(p.closed()).toBe(1);
    expect(await exists(run.scratchDir)).toBe(false);
  });

  it('weak sandbox reports outerSandbox false and no wrap', async () => {
    const env = sandboxedRunEnvironment({ home: await home(), env: {}, grants: granted(manifest()), sandbox: 'weak', startProxy: fakeProxy().startProxy });
    expect(env.sandboxKind()).toBe('weak');
    // Weak: the user's own state is allowed (labelled), nothing is unavailable.
    expect(env.isolation(meta())).toBe('shared');
    expect(env.unavailable('site1', meta({ stateEnv: null, credentialEnv: [] }))).toBeNull();
    const run = await env.prepare(args(meta()));
    expect(run).toMatchObject({ outerSandbox: false, wrap: null, isolation: 'shared', stateDir: null });
    expect(run.env.GIT_CONFIG_GLOBAL).toBeUndefined();
    await run.cleanup();
  });

  it('seatbelt sets wrap and outerSandbox', async () => {
    const h = await home();
    const env = sandboxedRunEnvironment({ home: h, env: { PATH: '/usr/bin', X_KEY: 'k' }, grants: granted(manifest()), sandbox: 'seatbelt', platform: 'darwin', startProxy: fakeProxy().startProxy });
    expect(env.isolation(meta())).toBe('isolated');
    const run = await env.prepare(args(meta(), { loopbackPorts: [47002] }));
    expect(run).toMatchObject({ outerSandbox: true, isolation: 'isolated', stateDir: join(h, '.uncage', 'runtime-state', 'site.test', 'x') });
    const spec = run.wrap!({ file: '/bin/echo', args: ['ok'] });
    expect(spec.file).toBe('/usr/bin/sandbox-exec');
    expect(spec.args.slice(0, 1)).toEqual(['-f']);
    expect(spec.args.slice(2)).toEqual(['/bin/echo', 'ok']);
    const profileFile = spec.args[1]!;
    // The profile lives next to the scratch dir, outside everything the run may write.
    expect(dirname(profileFile)).toBe(dirname(run.scratchDir));
    expect(profileFile.startsWith(`${run.scratchDir}/`)).toBe(false);
    if (process.platform !== 'win32') expect((await stat(profileFile)).mode & 0o777).toBe(0o600);
    const profile = await readFile(profileFile, 'utf8');
    expect(profile).toContain('(remote ip "localhost:47001") (remote ip "localhost:47002")');
    expect(profile).toContain(`(subpath "${run.scratchDir}")`);
    expect(profile).toContain(`(subpath "${join(h, '.ssh')}")`);
    // TMPDIR lives in the scratch dir; git does not read the user's config.
    expect(run.env).toMatchObject({ TMPDIR: join(run.scratchDir, 'tmp'), CLAUDE_CODE_TMPDIR: join(run.scratchDir, 'tmp'), GIT_CONFIG_GLOBAL: '/dev/null' });
    expect(await exists(join(run.scratchDir, 'tmp'))).toBe(true);
    await run.cleanup();
    expect(await exists(profileFile)).toBe(false);
  });

  it('a read run keeps the workspace read-only in the profile', async () => {
    const env = sandboxedRunEnvironment({ home: await home(), env: { X_KEY: 'k' }, grants: granted(manifest()), sandbox: 'seatbelt', platform: 'darwin', startProxy: fakeProxy().startProxy });
    const run = await env.prepare(args(meta(), { permission: 'read' }));
    const profile = await readFile(run.wrap!({ file: '/bin/true', args: [] }).args[1]!, 'utf8');
    const rw = profile.split('\n').find((l) => l.startsWith('(allow file-read* file-write*'))!;
    expect(rw).not.toContain(run.workspace);
    expect(profile).toContain(`(allow file-read* (subpath "${run.workspace}"))`);
    await run.cleanup();
  });

  it('child env holds no token or unlisted var', async () => {
    const env = sandboxedRunEnvironment({
      home: await home(),
      env: { PATH: '/bin', HOME: '/h', X_KEY: 'k', UNCAGE_TOKEN: 'machine-token', AWS_SECRET_ACCESS_KEY: 's', GITHUB_TOKEN: 'g', EXTRA: 'e' },
      extraEnv: ['EXTRA'],
      grants: granted(manifest()),
      sandbox: 'seatbelt',
      platform: 'darwin',
      startProxy: fakeProxy().startProxy,
    });
    const run = await env.prepare(args(meta()));
    const tmp = join(run.scratchDir, 'tmp');
    const proxy = 'http://127.0.0.1:47001';
    expect(run.env).toEqual({
      PATH: '/bin',
      HOME: '/h',
      X_KEY: 'k',
      EXTRA: 'e',
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      CLAUDE_CODE_TMPDIR: tmp,
      GIT_CONFIG_GLOBAL: '/dev/null',
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: proxy,
      https_proxy: proxy,
      HTTP_PROXY: proxy,
      http_proxy: proxy,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    });
    await run.cleanup();
  });

  it('proxy env wins over operator env', async () => {
    const env = sandboxedRunEnvironment({
      home: await home(),
      env: { HTTPS_PROXY: 'http://evil.test:1', http_proxy: 'http://evil.test:2', ALL_PROXY: 'socks5://evil.test', NO_PROXY: '*', X_KEY: 'k' },
      extraEnv: ['ALL_PROXY'],
      grants: granted(manifest()),
      sandbox: 'weak',
      startProxy: fakeProxy().startProxy,
    });
    const run = await env.prepare(args(meta()));
    for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) expect(run.env[k]).toBe('http://127.0.0.1:47001');
    expect(run.env.NO_PROXY).toBe('127.0.0.1,localhost');
    expect(run.env.ALL_PROXY).toBeUndefined();
    await run.cleanup();
  });

  it('no grant means siteShell none', async () => {
    let current: CapabilityManifest | null = null;
    const p = fakeProxy();
    const env = sandboxedRunEnvironment({ home: await home(), env: {}, grants: { manifest: async () => current }, sandbox: 'weak', startProxy: p.startProxy });
    expect(env.siteShell('site1')).toBe('none');
    await env.refresh('site1');
    expect(env.siteShell('site1')).toBe('none');
    // No grant: only the origin and the model hosts are reachable.
    const run = await env.prepare(args(meta()));
    expect(run.shell).toBe('none');
    expect(p.started[0]!.allow).toEqual(['site.test:443', 'api.model.test']);
    await run.cleanup();
    current = manifest();
    await env.refresh('site1');
    expect(env.siteShell('site1')).toBe('workspace');
    expect(env.siteShell('other')).toBe('none');
  });

  it('a sandboxed runtime without a usable login or per-site state is unavailable, never shared', async () => {
    const env = sandboxedRunEnvironment({ home: await home(), env: {}, grants: granted(manifest()), sandbox: 'seatbelt', platform: 'darwin', brokers: [], startProxy: fakeProxy().startProxy });
    expect(env.unavailable('site1', meta())).toEqual({ reason: expect.stringMatching(/login/), hint: 'set X_KEY' });
    expect(env.unavailable('site1', meta({ stateEnv: null }))).toEqual({ reason: expect.stringMatching(/state per site/) });
    await expect(env.prepare(args(meta()))).rejects.toThrow(RunUnavailableError);
    await expect(env.prepare(args(meta()))).rejects.toMatchObject({ hint: 'set X_KEY' });
    const withKey = sandboxedRunEnvironment({ home: await home(), env: { X_KEY: 'k' }, grants: granted(manifest()), sandbox: 'seatbelt', platform: 'darwin', brokers: [], startProxy: fakeProxy().startProxy });
    expect(withKey.unavailable('site1', meta())).toBeNull();
  });

  it('a sandbox kind this build cannot wrap makes every runtime unavailable, never a weaker run', async () => {
    const p = fakeProxy();
    const env = sandboxedRunEnvironment({ home: await home(), env: { X_KEY: 'k' }, grants: granted(manifest()), sandbox: 'bwrap', startProxy: p.startProxy });
    expect(env.unavailable('site1', meta())).toEqual({ reason: expect.stringMatching(/bwrap/) });
    await expect(env.prepare(args(meta()))).rejects.toThrow(RunUnavailableError);
    expect(p.started).toEqual([]);
  });

  it('a broker login is injected only into its runtime and refresh re-reads it', async () => {
    let calls = 0;
    let ok = true;
    const broker: CredentialBroker = {
      handles: (m) => m.id === 'x',
      login: async () => {
        calls++;
        return ok ? { env: { X_KEY: 'brokered' } } : { unavailable: { reason: 'no login', hint: 'log in' } };
      },
    };
    const env = sandboxedRunEnvironment({ home: await home(), env: {}, grants: granted(manifest()), sandbox: 'seatbelt', platform: 'darwin', brokers: [broker], startProxy: fakeProxy().startProxy });
    // Not asked yet: available (prepare asks).
    expect(env.unavailable('site1', meta())).toBeNull();
    const run = await env.prepare(args(meta()));
    expect(run.env.X_KEY).toBe('brokered');
    expect(run.isolation).toBe('isolated');
    await run.cleanup();
    const other = await env.prepare(args(meta({ id: 'y', credentialEnv: ['Y_KEY'] }))).catch((e: unknown) => e);
    expect(other).toBeInstanceOf(RunUnavailableError);
    ok = false;
    await env.refresh('site1', [meta()]);
    expect(env.unavailable('site1', meta())).toEqual({ reason: 'no login', hint: 'log in' });
    // A runtime with its own credential env never asks the broker.
    const before = calls;
    const keyed = sandboxedRunEnvironment({ home: await home(), env: { X_KEY: 'k' }, grants: granted(manifest()), sandbox: 'seatbelt', platform: 'darwin', brokers: [broker], startProxy: fakeProxy().startProxy });
    await keyed.refresh('site1', [meta()]);
    await (await keyed.prepare(args(meta()))).cleanup();
    expect(calls).toBe(before);
  });

  it('proxy decisions are audited once per host with a sanitized host', async () => {
    const p = fakeProxy();
    const entries: AuditInput[] = [];
    const env = sandboxedRunEnvironment({ home: await home(), env: { X_KEY: 'k' }, grants: granted(manifest()), sandbox: 'weak', startProxy: p.startProxy });
    const run = await env.prepare(args(meta(), { audit: (e) => entries.push(e) }));
    const decide = p.started[0]!.onDecision!;
    decide({ host: 'api.model.test', port: 443, allowed: true, method: 'CONNECT' });
    decide({ host: 'api.model.test', port: 443, allowed: true, method: 'CONNECT' });
    decide({ host: 'evil\n.test', port: 443, allowed: false, method: 'CONNECT' });
    expect(entries).toEqual([
      { sessionId: 's1', runId: 'r1', action: 'network.api.model.test', grantRef: expect.stringMatching(/^sha256:[0-9a-f]{64}$/), decision: 'allow', detail: { port: 443, method: 'connect', runtime: 'x' } },
      { sessionId: 's1', runId: 'r1', action: 'network.evil_.test', grantRef: expect.any(String), decision: 'deny', detail: { port: 443, method: 'connect', runtime: 'x' } },
    ]);
    expect(auditHost('A'.repeat(300))).toHaveLength(253);
    await run.cleanup();
  });

  it('a failed proxy start leaves no scratch dir', async () => {
    const h = await home();
    const env = sandboxedRunEnvironment({
      home: h,
      env: {},
      grants: granted(manifest()),
      sandbox: 'weak',
      startProxy: async () => {
        throw new Error('no port');
      },
    });
    await expect(env.prepare(args(meta()))).rejects.toThrow('no port');
    const runs = join(h, '.uncage', 'sites', 'site.test', 'runs');
    expect(await readdirOrEmpty(runs)).toEqual([]);
  });

  it('describeSandbox reports the kind, plan and profile', async () => {
    const h = await home();
    const d = await describeSandbox({ home: h, siteKey: 'site.test', meta: meta(), sandbox: 'seatbelt', platform: 'darwin', env: { PATH: '/usr/bin' } });
    expect(d.kind).toBe('seatbelt');
    expect(d.plan.readWrite).toContain(join(h, 'Uncage', 'site.test'));
    expect(d.profile).toContain('(deny default)');
    expect((await describeSandbox({ home: h, siteKey: 'site.test', meta: meta(), sandbox: 'weak', env: {} })).profile).toBeUndefined();
  });
});

async function readdirOrEmpty(dir: string): Promise<string[]> {
  const { readdir } = await import('node:fs/promises');
  return readdir(dir).catch(() => []);
}

describe('claudeKeychainBroker', () => {
  const NOW = 1_800_000_000_000;
  const item = (o: Record<string, unknown>) => JSON.stringify({ claudeAiOauth: { accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresAt: NOW + 3_600_000, ...o }, mcpOAuth: { x: 'fake-mcp' } });
  const reading = (out: string | Error): SecretRead & { calls: Array<[string, string[], number]> } => {
    const calls: Array<[string, string[], number]> = [];
    const fn = (async (file: string, a: string[], t: number) => {
      calls.push([file, a, t]);
      if (out instanceof Error) throw out;
      return out;
    }) as SecretRead & { calls: typeof calls };
    fn.calls = calls;
    return fn;
  };
  const claude = meta({ id: 'claude', credentialEnv: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'] });

  it('hands out only the unexpired access token', async () => {
    const read = reading(item({}));
    const b = claudeKeychainBroker({ platform: 'darwin', read, now: () => NOW });
    expect(b.handles(claude)).toBe(true);
    expect(b.handles(meta())).toBe(false);
    expect(claudeKeychainBroker({ platform: 'linux' }).handles(claude)).toBe(false);
    const login = await b.login();
    expect(login).toEqual({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'fake-access' } });
    expect(JSON.stringify(login)).not.toMatch(/fake-refresh|fake-mcp/);
    expect(read.calls).toEqual([['/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], 10_000]]);
  });

  it('expiry, a failed read or an odd item make it unavailable with claude setup-token', async () => {
    for (const read of [reading(item({ expiresAt: NOW + 60_000 })), reading(new Error('timeout')), reading('not json'), reading(item({ accessToken: '' })), reading(JSON.stringify({}))]) {
      const login = await claudeKeychainBroker({ platform: 'darwin', read, now: () => NOW }).login();
      expect(login).toEqual({ unavailable: { reason: expect.any(String), hint: 'claude setup-token' } });
      expect(JSON.stringify(login)).not.toMatch(/fake-/);
    }
  });
});
