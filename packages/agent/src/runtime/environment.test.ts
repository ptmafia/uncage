import { mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { RuntimeMeta } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { defaultRunEnvironment, pickEnv, type PrepareArgs } from './environment.js';
import { TEST_CAPABILITIES } from './test-support.js';

const meta = (over: Partial<RuntimeMeta> = {}): RuntimeMeta => ({
  id: 'x',
  displayName: 'X',
  stateEnv: 'X_HOME',
  credentialEnv: ['X_KEY'],
  requiredEnv: [],
  modelHosts: [],
  ...over,
});

const args = (runtime: RuntimeMeta, runId = 'r1'): PrepareArgs => ({
  site: 'site1',
  siteKey: 'key1',
  runtime,
  caps: TEST_CAPABILITIES,
  sessionId: 's1',
  runId,
  permission: 'write',
});

const exists = (p: string) => stat(p).then(() => true, () => false);
const home = () => mkdtemp(join(tmpdir(), 'uncage-envhome-'));

describe('defaultRunEnvironment', () => {
  it('default environment: isolated state dir only with a credential env var', async () => {
    const h = await home();
    const without = defaultRunEnvironment({ home: h, env: { PATH: '/bin' } });
    expect(without.isolation(meta())).toBe('shared');
    const p1 = await without.prepare(args(meta()));
    expect(p1).toMatchObject({ stateDir: null, isolation: 'shared' });

    const withKey = defaultRunEnvironment({ home: h, env: { PATH: '/bin', X_KEY: 'k' } });
    expect(withKey.isolation(meta())).toBe('isolated');
    const p2 = await withKey.prepare(args(meta(), 'r2'));
    const stateDir = join(h, '.uncage', 'runtime-state', 'key1', 'x');
    expect(p2).toMatchObject({ stateDir, isolation: 'isolated' });
    expect(await exists(stateDir)).toBe(true);
    if (process.platform !== 'win32') expect((await stat(stateDir)).mode & 0o777).toBe(0o700);

    // No relocatable state: shared even with a credential.
    expect(withKey.isolation(meta({ stateEnv: null }))).toBe('shared');
    // An unsafe runtime id never becomes a path.
    await expect(withKey.prepare(args(meta({ id: '..' })))).rejects.toThrow();
  });

  it('default environment: env is the allowlist only', async () => {
    const env = defaultRunEnvironment({
      home: await home(),
      env: { PATH: '/bin', HOME: '/h', SECRET: '1', X_KEY: 'k', X_REQ: 'r', EXTRA: 'e', UNSET: undefined },
      extraEnv: ['EXTRA', 'UNSET'],
    });
    const p = await env.prepare(args(meta({ requiredEnv: ['X_REQ'] })));
    expect(p.env).toEqual({ PATH: '/bin', HOME: '/h', X_KEY: 'k', X_REQ: 'r', EXTRA: 'e' });
    expect(p).toMatchObject({ shell: 'workspace', network: { allow: [] }, proxy: null, wrap: null, outerSandbox: false });
  });

  it('pickEnv compares names case-insensitively on Windows only', () => {
    expect(pickEnv({ Path: 'p', path2: 'x' }, ['PATH'], true)).toEqual({ Path: 'p' });
    expect(pickEnv({ Path: 'p' }, ['PATH'], false)).toEqual({});
  });

  it('default environment: workspace and scratch dirs are 0700; cleanup removes scratch', async () => {
    const h = await home();
    const env = defaultRunEnvironment({ home: h, env: {}, shell: 'none' });
    expect(env.siteShell('site1')).toBe('none');
    const p = await env.prepare(args(meta()));
    expect(p.workspace).toBe(join(h, 'Uncage', 'key1'));
    expect(dirname(p.scratchDir)).toBe(join(h, '.uncage', 'sites', 'key1', 'runs'));
    expect(basename(p.scratchDir)).toMatch(/^[0-9a-f-]{36}$/);
    expect(p.shell).toBe('none');
    if (process.platform !== 'win32') {
      expect((await stat(p.workspace)).mode & 0o777).toBe(0o700);
      expect((await stat(p.scratchDir)).mode & 0o777).toBe(0o700);
    }
    await p.cleanup();
    expect(await exists(p.scratchDir)).toBe(false);
    expect(await exists(p.workspace)).toBe(true);
  });

  it('a hostile runId never names the scratch dir (no traversal, cleanup stays inside runs/)', async () => {
    const h = await home();
    const env = defaultRunEnvironment({ home: h, env: {} });
    const runs = join(h, '.uncage', 'sites', 'key1', 'runs');
    for (const runId of ['..', '../x', '../../../..', '/etc']) {
      const p = await env.prepare(args(meta(), runId));
      expect(dirname(p.scratchDir)).toBe(runs);
      expect(basename(p.scratchDir)).toMatch(/^[0-9a-f-]{36}$/);
      await p.cleanup();
      expect(await exists(p.scratchDir)).toBe(false);
    }
    // Nothing above the runs dir was touched.
    expect(await exists(join(h, '.uncage', 'sites', 'key1'))).toBe(true);
    expect(await exists(h)).toBe(true);
  });

  it('an empty credential env var counts as unset (shared state)', () => {
    const env = defaultRunEnvironment({ home: '/nowhere', env: { X_KEY: '' } });
    expect(env.isolation(meta())).toBe('shared');
  });
});
