/* eslint-disable require-yield -- scripted runtimes */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Command } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { AuditLog, readAudit } from './audit.js';
import { processCommand } from './commands.js';
import { unrestrictedGrantGuard, type GrantAction, type GrantGuard } from './grants.js';
import { silentLogger } from './logger.js';
import type { OutgoingReport } from './outbox.js';
import { RuntimeHost } from './runtime/host.js';
import { RuntimeRegistry } from './runtime/registry.js';
import { scriptedRuntime, stubEnvironment } from './runtime/test-support.js';
import { SiteState } from './state.js';

type Fake = ReturnType<typeof scriptedRuntime>;

function fakeRuntime(id: string, available = true): Fake {
  return scriptedRuntime(
    id,
    async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    },
    available ? {} : { probe: { available: false, login: 'unknown', reason: 'not installed' } },
  );
}

/** A runtime that waits until the run is aborted. */
function blockingRuntime(): Fake {
  return scriptedRuntime('fake', async function* (_input, ctx) {
    await new Promise<void>((r) => ctx.signal.addEventListener('abort', () => r(), { once: true }));
  });
}

async function setup(o: { guard?: GrantGuard; fake?: Fake } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'uncage-cmd-'));
  const state = await SiteState.open(join(dir, 'site'));
  const auditFile = join(dir, 'audit.jsonl');
  const audit = new AuditLog(auditFile, 'site1');
  const fake = o.fake ?? fakeRuntime('fake');
  const registry = new RuntimeRegistry([
    { id: 'fake', load: async () => fake },
    { id: 'gone', load: async () => fakeRuntime('gone', false) },
  ]);
  await registry.load();
  const reports: OutgoingReport[] = [];
  const sink = { enqueue: async (r: OutgoingReport) => reports.push(r) };
  const guard = o.guard ?? unrestrictedGrantGuard();
  const environment = await stubEnvironment();
  const host = new RuntimeHost({ site: 'site1', siteKey: 'site1', registry, environment, guard, audit, state, sink });
  let seq = 0;
  const run = async (op: string, args: unknown, id?: string, extra: { stale?: true } = {}) => {
    seq++;
    const cmd: Command = { seq, id: id ?? `c${seq}`, op, args, at: new Date().toISOString(), ...extra };
    await processCommand(cmd, { host, state, sink, guard, audit, logger: silentLogger });
    return cmd;
  };
  const results = () => reports.filter((r) => r.kind === 'commandResult');
  const auditEntries = async () => {
    await audit.flush();
    return readAudit(auditFile);
  };
  return { state, host, fake, reports, results, run, auditEntries };
}

const startArgs = { sessionId: 's1', runId: 'r1', prompt: 'hi', permission: 'write', tools: [], runtime: 'fake', settings: {} };

describe('processCommand', () => {
  it('createSession stores the session and answers ok', async () => {
    const t = await setup();
    await t.run('createSession', { sessionId: 's1', runtime: 'fake' });
    expect(t.results()).toMatchObject([{ kind: 'commandResult', commandId: 'c1', ok: true }]);
    expect(t.state.session('s1')).toEqual({ runtime: 'fake' });
    expect(t.state.commandCursor).toBe(1);
    expect((await t.auditEntries()).map((e) => [e.action, e.decision])).toEqual([['command.createSession', 'allow']]);
  });

  it('createSession for an unavailable runtime answers runtime_unavailable', async () => {
    const t = await setup();
    await t.run('createSession', { sessionId: 's1', runtime: 'gone' });
    await t.run('createSession', { sessionId: 's2', runtime: 'missing' });
    expect(t.results()).toMatchObject([
      { commandId: 'c1', ok: false, error: { code: 'runtime_unavailable' } },
      { commandId: 'c2', ok: false, error: { code: 'runtime_unavailable' } },
    ]);
    expect(t.state.session('s1')).toBeUndefined();
    expect(t.state.commandCursor).toBe(2);
  });

  it('startRun commits the run before launching it', async () => {
    const t = await setup();
    await t.run('startRun', startArgs);
    expect(t.state.commandCursor).toBe(1);
    await expect.poll(() => t.reports.map((r) => (r.kind === 'event' ? r.type : r.kind))).toEqual([
      'run.started',
      'run.completed',
    ]);
    expect(t.fake.inputs).toHaveLength(1);
    expect(t.fake.inputs[0]?.skills).toEqual([]);
    await expect.poll(() => t.state.activeRuns()).toEqual([]);
  });

  it('startRun hands the command skills to the runtime, after the guard saw their names', async () => {
    const seen: GrantAction[] = [];
    const t = await setup({ guard: { check: (_s, a) => (seen.push(a), { allow: true, grantRef: null }) } });
    const skills = [{ name: 'greet', description: 'Greets', markdown: '# Greet', files: [{ path: 'a.txt', content: 'a' }] }];
    await t.run('startRun', { ...startArgs, skills });
    await expect.poll(() => t.fake.inputs.length).toBe(1);
    expect(t.fake.inputs[0]?.skills).toEqual(skills);
    expect(seen).toContainEqual(expect.objectContaining({ kind: 'command', op: 'startRun', skills: ['greet'] }));
  });

  it('startRun falls back to the stored session runtime', async () => {
    const t = await setup();
    await t.run('createSession', { sessionId: 's1', runtime: 'fake' });
    await t.run('startRun', { ...startArgs, runtime: undefined, settings: undefined });
    await expect.poll(() => t.fake.inputs.length).toBe(1);
  });

  it('a guard-denied startRun answers grant_denied and never launches', async () => {
    const guard: GrantGuard = {
      check: (_site, a) =>
        a.kind === 'command' && a.op === 'startRun'
          ? { allow: false, grantRef: 'g1', code: 'grant_denied', message: 'no' }
          : { allow: true, grantRef: null },
    };
    const t = await setup({ guard });
    await t.run('startRun', startArgs);
    expect(t.results()).toMatchObject([{ commandId: 'c1', ok: false, error: { code: 'grant_denied' } }]);
    expect(t.state.commandCursor).toBe(1);
    expect(t.state.activeRuns()).toEqual([]);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.fake.inputs).toHaveLength(0);
    expect(t.reports.filter((r) => r.kind === 'event')).toEqual([]);
    const audit = await t.auditEntries();
    expect(audit).toMatchObject([{ action: 'command.startRun', decision: 'deny', grantRef: 'g1' }]);
    expect(JSON.stringify(audit)).not.toContain('hi');
  });

  it('a startRun refused by the host (unavailable runtime) answers its error', async () => {
    const t = await setup();
    await t.run('startRun', { ...startArgs, runtime: 'gone' });
    expect(t.results()).toMatchObject([{ ok: false, error: { code: 'runtime_unavailable' } }]);
    expect(t.state.activeRuns()).toEqual([]);
  });

  it('a seen command id only advances the cursor', async () => {
    const t = await setup();
    await t.state.commit({ seq: 0, id: 'dup' });
    await t.run('createSession', { sessionId: 's1', runtime: 'fake' }, 'dup');
    expect(t.reports).toEqual([]);
    expect(t.state.commandCursor).toBe(1);
    expect(t.state.session('s1')).toBeUndefined();
    expect(await t.auditEntries()).toEqual([]);
  });

  it('unknown ops are ignored and the cursor advances', async () => {
    const t = await setup();
    await t.run('teleport', { anything: 1 });
    expect(t.reports).toEqual([]);
    expect(t.state.commandCursor).toBe(1);
    expect(await t.auditEntries()).toEqual([]);
  });

  it('malformed args answer invalid_request', async () => {
    const t = await setup();
    await t.run('createSession', { sessionId: 7 });
    await t.run('startRun', null);
    expect(t.results()).toMatchObject([
      { commandId: 'c1', ok: false, error: { code: 'invalid_request' } },
      { commandId: 'c2', ok: false, error: { code: 'invalid_request' } },
    ]);
    expect(t.state.commandCursor).toBe(2);
    expect(t.fake.inputs).toHaveLength(0);
    expect((await t.auditEntries()).map((e) => e.action)).toEqual(['command.createSession', 'command.startRun']);
  });

  it('a path-like runId or sessionId answers invalid_request and never launches', async () => {
    const t = await setup();
    await t.run('startRun', { ...startArgs, runId: '../../..' });
    await t.run('startRun', { ...startArgs, sessionId: '../x' });
    await t.run('cancelRun', { runId: '..' });
    expect(t.results()).toMatchObject([
      { commandId: 'c1', ok: false, error: { code: 'invalid_request' } },
      { commandId: 'c2', ok: false, error: { code: 'invalid_request' } },
      { commandId: 'c3', ok: false, error: { code: 'invalid_request' } },
    ]);
    expect(t.fake.inputs).toHaveLength(0);
    expect(t.state.commandCursor).toBe(3);
  });

  it('updateSettings merges settings and grantUpdate refreshes the guard', async () => {
    const refreshed: string[] = [];
    const guard: GrantGuard = { check: () => ({ allow: true, grantRef: null }), refresh: async (site) => void refreshed.push(site) };
    const t = await setup({ guard });
    await t.run('createSession', { sessionId: 's1', runtime: 'fake' });
    await t.run('updateSettings', { sessionId: 's1', settings: { model: 'x' } });
    await t.run('grantUpdate', { version: 2, hash: 'sha256:ab' });
    expect(t.state.session('s1')).toEqual({ runtime: 'fake', settings: { model: 'x' } });
    expect(refreshed).toEqual(['site1']);
    expect(t.state.commandCursor).toBe(3);
    expect((await t.auditEntries()).map((e) => e.action)).toEqual([
      'command.createSession',
      'command.updateSettings',
      'command.grantUpdate',
    ]);
  });

  it('cancelRun, decide and toolResult for unknown ids are audited and harmless', async () => {
    const t = await setup();
    await t.run('cancelRun', { runId: 'nope' });
    await t.run('decide', { approvalId: 'apr_x', decision: 'allow' });
    await t.run('toolResult', { toolCallId: 'tc_x', ok: true, result: 1 });
    await t.run('revoke', {});
    expect(t.state.commandCursor).toBe(4);
    expect((await t.auditEntries()).map((e) => e.action)).toEqual([
      'command.cancelRun',
      'approval.decide',
      'command.toolResult',
      'command.revoke',
    ]);
  });

  it('cancelRun is never blocked by the guard: audited deny, the run is cancelled anyway', async () => {
    const blocking = blockingRuntime();
    const { inputs } = blocking;
    const guard: GrantGuard = {
      check: (_site, a) =>
        a.kind === 'command' && a.op === 'cancelRun'
          ? { allow: false, grantRef: 'g9', code: 'grant_denied', message: 'no' }
          : { allow: true, grantRef: null },
    };
    const t = await setup({ guard, fake: blocking });
    await t.run('startRun', startArgs);
    await expect.poll(() => inputs.length).toBe(1);
    await t.run('cancelRun', { runId: 'r1' });
    await expect.poll(() => t.reports.map((r) => (r.kind === 'event' ? r.type : r.kind))).toEqual(['run.started', 'run.cancelled']);
    expect((await t.auditEntries()).find((e) => e.action === 'command.cancelRun')).toMatchObject({ decision: 'deny', grantRef: 'g9' });
  });

  it('cancelRun is applied even while the guard hangs', async () => {
    const blocking = blockingRuntime();
    const { inputs } = blocking;
    const guard: GrantGuard = {
      check: (_site, a) =>
        a.kind === 'command' && a.op === 'cancelRun' ? new Promise<never>(() => {}) : { allow: true, grantRef: null },
    };
    const t = await setup({ guard, fake: blocking });
    await t.run('startRun', startArgs);
    await expect.poll(() => inputs.length).toBe(1);
    const t0 = Date.now();
    void t.run('cancelRun', { runId: 'r1' }); // never settles: its audit waits on the guard
    await expect
      .poll(() => t.reports.map((r) => (r.kind === 'event' ? r.type : r.kind)), { timeout: 1_000, interval: 10 })
      .toEqual(['run.started', 'run.cancelled']);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('a denied updateSettings answers ok: false with the guard error', async () => {
    const guard: GrantGuard = {
      check: (_site, a) =>
        a.kind === 'command' && a.op === 'updateSettings'
          ? { allow: false, grantRef: null, code: 'grant_pending', message: 'waiting' }
          : { allow: true, grantRef: null },
    };
    const t = await setup({ guard });
    await t.run('createSession', { sessionId: 's1', runtime: 'fake' });
    await t.run('updateSettings', { sessionId: 's1', settings: { model: 'x' } });
    expect(t.results()).toMatchObject([
      { commandId: 'c1', ok: true },
      { commandId: 'c2', ok: false, error: { code: 'grant_pending', message: 'waiting' } },
    ]);
    expect(t.state.session('s1')).toEqual({ runtime: 'fake' });
  });

  it('a stale startRun is committed and never launched', async () => {
    const t = await setup();
    await t.run('createSession', { sessionId: 's1', runtime: 'fake' });
    await t.run('startRun', startArgs, undefined, { stale: true });
    expect(t.state.commandCursor).toBe(2);
    expect(t.state.seen('c2')).toBe(true);
    expect(t.state.activeRuns()).toEqual([]);
    expect(t.results()).toMatchObject([{ commandId: 'c1', ok: true }]);
    await new Promise((r) => setTimeout(r, 50));
    expect(t.fake.inputs).toEqual([]);
    expect((await t.auditEntries()).find((e) => e.action === 'command.startRun')).toMatchObject({
      sessionId: 's1',
      runId: 'r1',
      decision: 'info',
      grantRef: null,
      detail: { stale: true },
    });
  });

  it('a startRun at or below the replay floor is refused, audited and never launched', async () => {
    const t = await setup();
    await t.state.setReplayFloor(2);
    await t.run('createSession', { sessionId: 's1', runtime: 'fake' });
    await t.run('startRun', startArgs);
    await t.run('startRun', { ...startArgs, runId: 'r2' });
    await expect.poll(() => t.fake.inputs.map((i) => i.runId)).toEqual(['r2']);
    expect(t.results()).toMatchObject([
      { commandId: 'c1', ok: true },
      { commandId: 'c2', ok: false, error: { code: 'invalid_request', message: 'stale startRun not executed after agent state loss' } },
    ]);
    expect(t.state.commandCursor).toBe(3);
    const audit = await t.auditEntries();
    expect(audit.find((e) => e.action === 'command.startRun' && e.runId === 'r1')).toMatchObject({
      sessionId: 's1',
      decision: 'deny',
      grantRef: null,
      detail: { code: 'invalid_request', stale: true },
    });
  });
});
