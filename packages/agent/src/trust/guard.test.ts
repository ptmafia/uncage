import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manifestHash, type CapabilityManifest, type ToolKind } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import type { GrantAction, GrantDecision } from '../grants.js';
import { fileSecretStore } from '../secrets/file.js';
import { GrantStore } from './grant-store.js';
import { createGrantGuard } from './guard.js';
import { loadSigningKey } from './signing.js';

const SITE = 'shop.example';
const ORIGIN = 'https://shop.example';
const ids = { sessionId: 's1', runId: 'r1' };

const MANIFEST: CapabilityManifest = {
  version: 1,
  files: 'workspace',
  network: { allow: ['api.example.com', '*.cdn.test'] },
  shell: 'workspace',
  tools: ['lookup'],
  skills: ['greet'],
  runtimes: ['claude', 'fake'],
  maxPermission: 'write',
};

async function setup(o: { manifest?: CapabilityManifest | null; pending?: CapabilityManifest } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'uncage-guard-'));
  const workspace = join(home, 'Uncage', SITE);
  await mkdir(workspace, { recursive: true });
  const store = new GrantStore({ home, key: await loadSigningKey(fileSecretStore(home)) });
  const manifest = o.manifest === undefined ? MANIFEST : o.manifest;
  const hash = manifest ? await manifestHash(manifest) : null;
  if (manifest) await store.save(SITE, { siteOrigin: ORIGIN, manifest, manifestHash: hash!, acceptedAt: new Date().toISOString() });
  if (o.pending) await store.setPending(SITE, { manifest: o.pending, manifestHash: await manifestHash(o.pending) });
  const guard = createGrantGuard({
    store,
    siteKeyOf: (s) => s,
    workspaceOf: () => workspace,
    runtimeHostsOf: (r) => (r === 'claude' ? ['api.anthropic.com'] : []),
  });
  const check = async (a: GrantAction): Promise<GrantDecision> => guard.check(SITE, a, { origin: ORIGIN });
  return { home, workspace, store, guard, check, hash };
}

const startRun = (extra: Partial<Extract<GrantAction, { kind: 'command' }>> = {}): GrantAction => ({
  kind: 'command',
  op: 'startRun',
  ...ids,
  runtime: 'claude',
  permission: 'write',
  skills: [],
  ...extra,
});
const act = (category: ToolKind, target?: Extract<GrantAction, { kind: 'runtimeAction' }>['target'], runtime = 'claude'): GrantAction => ({
  kind: 'runtimeAction',
  category,
  ...ids,
  runtime,
  ...(target && { target }),
});
const tool = (name: string): GrantAction => ({ kind: 'siteTool', name, ...ids });
const allowed = (d: GrantDecision) => d.allow;
const code = (d: GrantDecision) => (d.allow ? 'allow' : d.code);

describe('createGrantGuard', () => {
  it('no grant means grant_pending', async () => {
    const { check, guard } = await setup({ manifest: null });
    for (const a of [startRun(), tool('lookup'), act('read', { path: 'a.ts' }), { kind: 'command', op: 'createSession', sessionId: 's1' } as GrantAction]) {
      const d = await check(a);
      expect(d).toMatchObject({ allow: false, code: 'grant_pending', grantRef: null });
    }
    expect(await guard.status(SITE)).toEqual({ state: 'none', version: null, hash: null });
  });

  it('revoke and grantUpdate commands pass without a grant', async () => {
    const { check } = await setup({ manifest: null });
    expect(await check({ kind: 'command', op: 'revoke' })).toEqual({ allow: true, grantRef: null });
    expect(await check({ kind: 'command', op: 'grantUpdate' })).toEqual({ allow: true, grantRef: null });
  });

  it('an accepted grant allows startRun within it, with the grant hash as grantRef', async () => {
    const { check, hash, guard } = await setup();
    expect(await check(startRun({ skills: ['greet'] }))).toEqual({ allow: true, grantRef: hash });
    for (const op of ['createSession', 'cancelRun', 'toolResult', 'updateSettings']) {
      expect(allowed(await check({ kind: 'command', op }))).toBe(true);
    }
    expect(code(await check({ kind: 'command', op: 'somethingElse' }))).toBe('grant_denied');
    expect(await guard.status(SITE)).toEqual({ state: 'accepted', version: 1, hash });
  });

  it('startRun above maxPermission is grant_denied', async () => {
    const { check, hash } = await setup();
    expect(await check(startRun({ permission: 'grant' }))).toMatchObject({ allow: false, code: 'grant_denied', grantRef: hash });
    expect(code(await check(startRun({ permission: 'read' })))).toBe('allow');
    expect(code(await check(startRun({ permission: undefined })))).toBe('grant_denied');
  });

  it('startRun with a runtime outside manifest.runtimes is grant_denied', async () => {
    const { check } = await setup();
    expect(code(await check(startRun({ runtime: 'codex' })))).toBe('grant_denied');
    const open = await setup({ manifest: { ...MANIFEST, runtimes: undefined } });
    expect(code(await open.check(startRun({ runtime: 'codex' })))).toBe('allow');
    // A grant that restricts runtimes refuses a run that names none (review A8).
    expect(code(await check(startRun({ runtime: undefined })))).toBe('grant_denied');
    expect(code(await open.check(startRun({ runtime: undefined })))).toBe('allow');
  });

  it('unlisted skill is grant_denied', async () => {
    const { check } = await setup();
    expect(code(await check(startRun({ skills: ['greet', 'exfiltrate'] })))).toBe('grant_denied');
  });

  it('unlisted site tool is grant_denied', async () => {
    const { check } = await setup();
    expect(code(await check(tool('lookup')))).toBe('allow');
    expect(code(await check(tool('refund')))).toBe('grant_denied');
    // A site tool confirmation reaches the guard as a `site` runtime action naming the tool.
    expect(code(await check(act('site', { tool: 'lookup', command: 'lookup({})' })))).toBe('allow');
    expect(code(await check(act('site', { tool: 'refund' })))).toBe('grant_denied');
    expect(code(await check(act('site', { command: 'refund({})' })))).toBe('grant_denied');
  });

  it('shell none refuses runtimeAction shell', async () => {
    const none = await setup({ manifest: { ...MANIFEST, shell: 'none' } });
    expect(code(await none.check(act('shell', { command: 'ls' })))).toBe('grant_denied');
    const ws = await setup();
    expect(code(await ws.check(act('shell', { command: 'ls' })))).toBe('allow');
  });

  it('network to origin, allow list and model hosts is allowed, others denied', async () => {
    const { check } = await setup();
    const net = (target: { host?: string; url?: string }, runtime = 'claude') => check(act('network', target, runtime)).then(code);
    expect(await net({ host: 'shop.example' })).toBe('allow');
    expect(await net({ url: 'https://shop.example/api' })).toBe('allow');
    expect(await net({ url: 'http://shop.example/api' })).toBe('grant_denied'); // origin is :443
    expect(await net({ url: 'https://api.example.com/v1' })).toBe('allow');
    expect(await net({ url: 'https://api.example.com:8443/v1' })).toBe('grant_denied');
    expect(await net({ host: 'img.cdn.test' })).toBe('allow');
    expect(await net({ host: 'cdn.test' })).toBe('grant_denied');
    expect(await net({ host: 'api.anthropic.com' })).toBe('allow');
    expect(await net({ host: 'api.anthropic.com' }, 'fake')).toBe('grant_denied');
    expect(await net({ host: 'evil.test' })).toBe('grant_denied');
    expect(await net({ host: 'api.example.com.evil.test' })).toBe('grant_denied');
    expect(await net({ url: 'https://evil.test@api.example.com.evil.test/' })).toBe('grant_denied');
    expect(await net({ url: 'https://api.example.com@evil.test/' })).toBe('grant_denied');
    expect(await net({ url: 'ftp://api.example.com/' })).toBe('grant_denied');
    // An explicit port does not skip the scheme check (review A8).
    expect(await net({ url: 'ftp://api.example.com:443/' })).toBe('grant_denied');
    expect(await net({ url: 'gopher://api.example.com:80/' })).toBe('grant_denied');
    expect(await net({ url: 'not a url' })).toBe('grant_denied');
    // Host and url must both be allowed.
    expect(await net({ host: 'api.example.com', url: 'https://evil.test/' })).toBe('grant_denied');
    // Nothing named: only the `grant` maximum lets it through (ledger X31).
    expect(await net({})).toBe('grant_denied');
    const max = await setup({ manifest: { ...MANIFEST, maxPermission: 'grant' } });
    expect(code(await max.check(act('network')))).toBe('allow');
  });

  it('path checks resolve symlinks before comparing', async () => {
    const { check, workspace, home } = await setup();
    const outside = join(home, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'secret'), 'x');
    await writeFile(join(workspace, 'a.ts'), 'x');
    await symlink(outside, join(workspace, 'link'));
    await symlink(join(outside, 'missing'), join(workspace, 'dangling'));
    const path = (category: 'read' | 'edit', p: string) => check(act(category, { path: p })).then(code);
    expect(await path('read', join(workspace, 'a.ts'))).toBe('allow');
    expect(await path('read', 'a.ts')).toBe('allow');
    expect(await path('edit', 'src/new/file.ts')).toBe('allow');
    expect(await path('read', workspace)).toBe('allow');
    expect(await path('read', join(workspace, 'link', 'secret'))).toBe('grant_denied');
    expect(await path('read', 'link/secret')).toBe('grant_denied');
    expect(await path('edit', 'link/new-file')).toBe('grant_denied');
    expect(await path('edit', 'dangling')).toBe('grant_denied');
    expect(await path('read', '../outside/secret')).toBe('grant_denied');
    expect(await path('read', 'missing/../../outside/secret')).toBe('grant_denied');
    // `..` after a symlink goes up from the link's target, not from the link.
    expect(await path('read', 'link/../a.ts')).toBe('grant_denied');
    expect(await path('read', join(home, 'Uncage', 'shop.example-other', 'x'))).toBe('grant_denied');
    // A read or edit that names no path is left to the OS sandbox.
    expect(await check(act('read')).then(code)).toBe('allow');
  });

  it('paths the runtime expands itself are refused, even when a same-named entry exists in the workspace', async () => {
    const { check, workspace } = await setup();
    await mkdir(join(workspace, '~', '.ssh'), { recursive: true });
    await writeFile(join(workspace, '~', '.ssh', 'id_rsa'), 'x');
    for (const p of ['~/.ssh/id_rsa', '~', '~root/.ssh/id_rsa', '~+/x', '']) {
      expect(await check(act('read', { path: p })).then(code)).toBe('grant_denied');
      expect(await check(act('edit', { path: p })).then(code)).toBe('grant_denied');
    }
    // A `~` that is not the first character is an ordinary name.
    expect(await check(act('read', { path: 'a/~b' })).then(code)).toBe('allow');
  });

  it('a read maximum refuses edit, shell, mcp and other actions', async () => {
    const { check } = await setup({ manifest: { ...MANIFEST, maxPermission: 'read' } });
    expect(code(await check(act('read', { path: 'a.ts' })))).toBe('allow');
    for (const c of ['edit', 'shell', 'mcp', 'other'] as const) expect(code(await check(act(c, { path: 'a.ts', command: 'ls' })))).toBe('grant_denied');
    const write = await setup();
    for (const c of ['edit', 'mcp', 'other'] as const) expect(code(await write.check(act(c, { path: 'a.ts' })))).toBe('allow');
  });

  it('guard denies an allow decision for an out-of-grant request', async () => {
    const { check } = await setup({ manifest: { ...MANIFEST, shell: 'none' } });
    const approval = (decision: 'allow' | 'deny', request?: { category: ToolKind; runtime: string; target?: { host?: string; command?: string } }): GrantAction => ({
      kind: 'approval',
      approvalId: 'apr_1',
      decision,
      ...ids,
      ...(request && { request }),
    });
    expect(code(await check(approval('allow', { category: 'network', runtime: 'claude', target: { host: 'evil.test' } })))).toBe('grant_denied');
    expect(code(await check(approval('allow', { category: 'shell', runtime: 'claude', target: { command: 'ls' } })))).toBe('grant_denied');
    expect(code(await check(approval('allow', { category: 'network', runtime: 'claude', target: { host: 'api.example.com' } })))).toBe('allow');
    expect(code(await check(approval('allow')))).toBe('grant_denied');
    expect(code(await check(approval('deny', { category: 'shell', runtime: 'claude', target: { command: 'ls' } })))).toBe('allow');
  });

  it('upgrade pending keeps the old grant and refuses the new capability with grant_pending', async () => {
    const pending = { ...MANIFEST, version: 2, tools: ['lookup', 'refund'], network: { allow: [...MANIFEST.network.allow, 'pay.example'] } };
    const { check, hash, guard } = await setup({ pending });
    // The old grant keeps working, and decides.
    expect(await check(tool('lookup'))).toEqual({ allow: true, grantRef: hash });
    // New in the pending manifest: pending, naming the command that accepts it.
    const d = await check(tool('refund'));
    expect(d).toMatchObject({ allow: false, code: 'grant_pending', grantRef: hash });
    expect(!d.allow && d.message).toContain('uncage sites accept shop.example');
    expect(code(await check(act('network', { host: 'pay.example' })))).toBe('grant_pending');
    // Outside both: denied.
    expect(code(await check(tool('wire-money')))).toBe('grant_denied');
    expect(await guard.status(SITE)).toEqual({ state: 'pending', version: 2, hash: await manifestHash(pending) });
  });

  it('sees grants saved, replaced and removed after it first loaded them', async () => {
    const { check, store, guard } = await setup({ manifest: null });
    expect(code(await check(tool('lookup')))).toBe('grant_pending');
    const wider = { ...MANIFEST, version: 2, tools: ['lookup'] };
    await store.save(SITE, { siteOrigin: ORIGIN, manifest: wider, manifestHash: await manifestHash(wider), acceptedAt: new Date().toISOString() });
    await guard.refresh(SITE);
    expect(code(await check(tool('lookup')))).toBe('allow');
    await store.remove(SITE);
    expect(code(await check(tool('lookup')))).toBe('grant_pending');
  });
});
