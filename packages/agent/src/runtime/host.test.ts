/* eslint-disable require-yield -- scripted runtimes that only call host services are still async generators */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AuditLog, readAudit } from '../audit.js';
import { unrestrictedGrantGuard, type GrantGuard } from '../grants.js';
import type { OutgoingReport } from '../outbox.js';
import { SiteState } from '../state.js';
import { MAX_TOOL_INPUT_BYTES, RuntimeHost, type StartRunArgs } from './host.js';
import { RuntimeRegistry } from './registry.js';
import type { HostedRuntime, HostRunContext, HostRunInput, HostRuntimeEvent } from './types.js';

type Script = (input: HostRunInput, ctx: HostRunContext) => AsyncIterable<HostRuntimeEvent>;

/** A runtime whose run is whatever the test scripts. */
function scripted(id: string, script: Script): HostedRuntime & { inputs: HostRunInput[] } {
  const inputs: HostRunInput[] = [];
  return {
    id,
    inputs,
    probe: async () => ({ available: true, version: '1' }),
    run(input, ctx) {
      inputs.push(input);
      return script(input, ctx);
    },
  };
}

/** A promise the test resolves by hand. */
function gate<T = void>() {
  let open!: (v: T) => void;
  const p = new Promise<T>((r) => (open = r));
  return { p, open };
}

async function setup(runtimes: HostedRuntime[], o: { guard?: GrantGuard; cancelGraceMs?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'uncage-host-'));
  const state = await SiteState.open(join(dir, 'site'));
  const auditFile = join(dir, 'audit.jsonl');
  const audit = new AuditLog(auditFile, 'site1');
  const registry = new RuntimeRegistry(runtimes.map((rt) => ({ id: rt.id, load: async () => rt })));
  await registry.load();
  const reports: OutgoingReport[] = [];
  // Serializes like the real outbox does, so an unserializable report fails to enqueue.
  const sink = {
    enqueue: async (r: OutgoingReport) => {
      JSON.stringify(r);
      return reports.push(r);
    },
  };
  const host = new RuntimeHost({
    site: 'site1',
    registry,
    guard: o.guard ?? unrestrictedGrantGuard(),
    audit,
    state,
    sink,
    cancelGraceMs: o.cancelGraceMs,
  });
  let seq = 0;
  const start = async (over: Partial<StartRunArgs> = {}) => {
    const a: StartRunArgs = {
      commandId: `c${++seq}`,
      sessionId: 's1',
      runId: 'r1',
      prompt: 'top secret prompt',
      permission: 'write',
      tools: [],
      runtime: runtimes[0]?.id ?? 'none',
      settings: {},
      ...over,
    };
    const r = host.startRun(a);
    if (!r.ok) throw new Error(`startRun refused: ${r.error.code}`);
    await state.commit({ seq, id: a.commandId, addRun: { runId: a.runId, sessionId: a.sessionId } });
    r.launch();
    return a;
  };
  const events = (runId = 'r1') =>
    reports.filter((r): r is Extract<OutgoingReport, { kind: 'event' }> => r.kind === 'event' && r.runId === runId);
  const types = (runId = 'r1') => events(runId).map((e) => e.type);
  const ended = (runId = 'r1') =>
    vi.waitFor(() => {
      expect(types(runId).some((t) => /^run\.(completed|failed|cancelled|incomplete)$/.test(t))).toBe(true);
      expect(host.active()).not.toContain(runId);
      expect(state.activeRuns().map((r) => r.runId)).not.toContain(runId);
    });
  const auditEntries = async () => {
    await audit.flush();
    return readAudit(auditFile);
  };
  return { host, state, reports, events, types, ended, auditEntries, start };
}

const tool = (name: string) => ({ name, description: name, inputSchema: { type: 'object' } });

describe('RuntimeHost', () => {
  it('a run reports started, mapped events and completed with runId on each', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'message.started', payload: { messageId: 'm1', role: 'assistant' } };
      yield { type: 'message.delta', payload: { messageId: 'm1', chunkIndex: 0, text: 'hi' } };
      yield { type: 'message.completed', payload: { messageId: 'm1', text: 'hi' } };
    });
    const h = await setup([rt]);
    await h.start({ settings: { model: 'x' }, tools: [tool('t')] });
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'message.started', 'message.delta', 'message.completed', 'run.completed']);
    for (const e of h.events()) {
      expect(e).toMatchObject({ kind: 'event', sessionId: 's1', runId: 'r1' });
      expect(Number.isNaN(Date.parse(e.at))).toBe(false);
    }
    const ev = h.events();
    expect(ev[0]?.payload).toEqual({ run: { id: 'r1', sessionId: 's1', prompt: 'top secret prompt' } });
    expect(ev[2]?.payload).toEqual({ messageId: 'm1', chunkIndex: 0, text: 'hi' });
    expect(ev[4]?.payload).toEqual({ runId: 'r1', durationMs: expect.any(Number) });
    expect(rt.inputs[0]).toEqual({
      sessionId: 's1',
      runId: 'r1',
      prompt: 'top secret prompt',
      permission: 'write',
      tools: [tool('t')],
      settings: { model: 'x' },
    });
  });

  it('unknown or hub-only event types from a runtime are dropped', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'vendor.thing', payload: {} } as unknown as HostRuntimeEvent;
      yield { type: 'session.created', payload: {} } as unknown as HostRuntimeEvent;
      yield { type: 'run.completed', payload: {} } as unknown as HostRuntimeEvent;
      yield { type: 'system.warning', payload: { code: 'w', message: 'careful' } };
    });
    const h = await setup([rt]);
    await h.start();
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'system.warning', 'run.completed']);
  });

  it('a runtime throw becomes run.failed runtime_error', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'message.started', payload: { messageId: 'm1', role: 'assistant' } };
      throw new Error('kaboom');
    });
    const h = await setup([rt]);
    await h.start();
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'message.started', 'run.failed']);
    expect(h.events().at(-1)?.payload).toEqual({ runId: 'r1', error: { code: 'runtime_error', message: 'kaboom' } });
  });

  it('a run.failed event from the runtime is the terminal event', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'run.failed', error: { code: 'auth', message: 'log in first' } };
      yield { type: 'message.started', payload: { messageId: 'late', role: 'assistant' } };
    });
    const h = await setup([rt]);
    await h.start();
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'run.failed']);
    expect(h.events().at(-1)?.payload).toEqual({ runId: 'r1', error: { code: 'auth', message: 'log in first' } });
  });

  it('an unknown or unavailable runtime is refused runtime_unavailable', async () => {
    const h = await setup([]);
    const r = h.host.startRun({
      commandId: 'c',
      sessionId: 's',
      runId: 'r',
      prompt: 'p',
      permission: 'read',
      tools: [],
      runtime: 'ghost',
      settings: {},
    });
    expect(r).toEqual({ ok: false, error: { code: 'runtime_unavailable', message: expect.any(String) } });
  });

  it('cancel reports run.cancelled; a runtime ignoring abort is cut off after cancelGraceMs', async () => {
    // A runtime that honours the abort.
    const polite = scripted('polite', async function* (_i, ctx) {
      yield { type: 'message.started', payload: { messageId: 'm1', role: 'assistant' } };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      yield { type: 'message.delta', payload: { messageId: 'm1', chunkIndex: 0, text: 'after abort' } };
    });
    // A runtime that ignores it and keeps going long after.
    const late = gate();
    const stubborn = scripted('stubborn', async function* () {
      yield { type: 'message.started', payload: { messageId: 'm1', role: 'assistant' } };
      await late.p;
      yield { type: 'message.delta', payload: { messageId: 'm1', chunkIndex: 0, text: 'too late' } };
    });
    const h = await setup([polite, stubborn], { cancelGraceMs: 50 });

    await h.start({ runtime: 'polite', runId: 'rp', sessionId: 'sp' });
    await vi.waitFor(() => expect(h.types('rp')).toContain('message.started'));
    h.host.cancelRun('rp');
    await h.ended('rp');
    expect(h.types('rp').at(-1)).toBe('run.cancelled');
    expect(h.events('rp').at(-1)?.payload).toEqual({ runId: 'rp' });
    expect(h.types('rp').filter((t) => t.startsWith('run.') && t !== 'run.started')).toEqual(['run.cancelled']);

    await h.start({ runtime: 'stubborn', runId: 'rs', sessionId: 'ss' });
    await vi.waitFor(() => expect(h.types('rs')).toContain('message.started'));
    const t0 = Date.now();
    h.host.cancelRun('rs');
    await h.ended('rs');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(40);
    expect(h.types('rs')).toEqual(['run.started', 'message.started', 'run.cancelled']);
    late.open();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.types('rs')).toEqual(['run.started', 'message.started', 'run.cancelled']);
  });

  it('a runtime that answers a cancel with run.failed or a throw is reported run.cancelled', async () => {
    const failing = scripted('failing', async function* (_i, ctx) {
      yield { type: 'message.started', payload: { messageId: 'm', role: 'assistant' } };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      yield { type: 'run.failed', error: { code: 'aborted', message: 'stopped by user' } };
    });
    const throwing = scripted('throwing', async function* (_i, ctx) {
      yield { type: 'message.started', payload: { messageId: 'm', role: 'assistant' } };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      throw new Error('aborted');
    });
    const h = await setup([failing, throwing], { cancelGraceMs: 10_000 });
    for (const [runtime, runId, sessionId] of [['failing', 'rf', 'sf'], ['throwing', 'rt', 'st']] as const) {
      await h.start({ runtime, runId, sessionId });
      await vi.waitFor(() => expect(h.types(runId)).toContain('message.started'));
      h.host.cancelRun(runId);
      await h.ended(runId);
      expect(h.types(runId)).toEqual(['run.started', 'message.started', 'run.cancelled']);
    }
  });

  it('cancel then stopAll reports a single terminal event', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'message.started', payload: { messageId: 'm', role: 'assistant' } };
      await new Promise(() => {}); // ignores the abort entirely
    });
    const h = await setup([rt], { cancelGraceMs: 10_000 });
    await h.start();
    await vi.waitFor(() => expect(h.types()).toContain('message.started'));
    h.host.cancelRun('r1');
    await h.host.stopAll('machine_revoked');
    await h.ended();
    await new Promise((r) => setTimeout(r, 20));
    const terminals = h.types().filter((t) => /^run\.(completed|failed|cancelled|incomplete)$/.test(t));
    expect(terminals).toHaveLength(1);
  });

  it('a toolCall or approval that cannot be enqueued does not leave the runtime waiting', async () => {
    const outcomes: unknown[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      outcomes.push(await ctx.callSiteTool('t', { n: 1n }));
      outcomes.push(await ctx.requestApproval({ title: 'x', detail: { n: 2n } }).catch((e: Error) => `rejected:${e.message}`));
    });
    const h = await setup([rt]);
    await h.start({ tools: [tool('t')] });
    await h.ended();
    expect(outcomes).toEqual([
      { ok: false, error: { code: 'internal', message: expect.any(String) } },
      expect.stringMatching(/^rejected:/),
    ]);
    expect(h.types().at(-1)).toBe('run.completed');
  });

  it('a runId that is already active is refused invalid_request', async () => {
    const hold = gate();
    const rt = scripted('fake', async function* () {
      await hold.p;
    });
    const h = await setup([rt]);
    await h.start();
    const r = h.host.startRun({
      commandId: 'c9',
      sessionId: 'other',
      runId: 'r1',
      prompt: 'p',
      permission: 'read',
      tools: [],
      runtime: 'fake',
      settings: {},
    });
    expect(r).toEqual({ ok: false, error: { code: 'invalid_request', message: expect.any(String) } });
    hold.open();
    await h.ended();
  });

  it('approval round-trip: approval.requested then decide resolves the runtime', async () => {
    const answers: string[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      answers.push(await ctx.requestApproval({ title: 'Edit file?', detail: { path: 'a.ts' } }));
      yield { type: 'system.warning', payload: { code: 'x', message: 'done' } };
    });
    const h = await setup([rt]);
    await h.start();
    await vi.waitFor(() => expect(h.types()).toContain('approval.requested'));
    const req = h.events().find((e) => e.type === 'approval.requested');
    const approval = (req?.payload as { approval: { id: string } }).approval;
    expect(approval).toEqual({ id: expect.stringMatching(/^apr_[0-9a-f-]{36}$/), runId: 'r1', title: 'Edit file?', detail: { path: 'a.ts' } });
    await h.host.decide({ approvalId: approval.id, decision: 'allow' });
    await h.ended();
    expect(answers).toEqual(['allow']);
    expect(h.types().at(-1)).toBe('run.completed');
    const audits = await h.auditEntries();
    expect(audits.find((a) => a.action === 'approval.decide')).toMatchObject({
      site: 'site1',
      sessionId: 's1',
      runId: 'r1',
      decision: 'allow',
      grantRef: null,
    });
  });

  it('a decide denied by the guard resolves deny and is audited deny', async () => {
    const guard: GrantGuard = {
      check: (_site, a) =>
        a.kind === 'approval'
          ? { allow: false, grantRef: 'g-7', code: 'grant_denied', message: 'no approvals for you' }
          : { allow: true, grantRef: 'g-1' },
    };
    const answers: string[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      answers.push(await ctx.requestApproval({ title: 'Run rm?' }));
    });
    const h = await setup([rt], { guard });
    await h.start();
    await vi.waitFor(() => expect(h.types()).toContain('approval.requested'));
    const id = (h.events()[1]?.payload as { approval: { id: string } }).approval.id;
    await h.host.decide({ approvalId: id, decision: 'allow' });
    await h.ended();
    expect(answers).toEqual(['deny']);
    const audits = await h.auditEntries();
    expect(audits.find((a) => a.action === 'approval.decide')).toMatchObject({
      decision: 'deny',
      grantRef: 'g-7',
      detail: expect.objectContaining({ code: 'grant_denied' }),
    });
  });

  it('decide for an unknown approval is audited info only; a guard that throws fails closed', async () => {
    const h = await setup([]);
    await h.host.decide({ approvalId: 'apr_nope', decision: 'allow' });
    const throwing: GrantGuard = {
      check: () => {
        throw new Error('guard broke');
      },
    };
    const h2 = await setup([], { guard: throwing });
    const d = await h2.host.check({ kind: 'command', op: 'run.start', sessionId: 's', runtime: 'x', permission: 'read' }, { sessionId: 's' });
    expect(d).toMatchObject({ allow: false, code: 'grant_denied' });
    expect(await h.auditEntries()).toEqual([
      expect.objectContaining({ action: 'approval.decide', decision: 'info', detail: { unknown: true } }),
    ]);
    expect(await h2.auditEntries()).toEqual([
      expect.objectContaining({
        action: 'command.run.start',
        decision: 'deny',
        sessionId: 's',
        detail: expect.objectContaining({ runtime: 'x', permission: 'read', code: 'grant_denied' }),
      }),
    ]);
  });

  it('cancel rejects pending approval and tool waits with AbortError', async () => {
    const errors: string[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      await Promise.all([
        ctx.requestApproval({ title: 'x' }).catch((e: Error) => errors.push(e.name)),
        ctx.callSiteTool('t', {}).catch((e: Error) => errors.push(e.name)),
      ]);
      await ctx.requestApproval({ title: 'after' }).catch((e: Error) => errors.push(`late:${e.name}`));
    });
    const h = await setup([rt]);
    await h.start({ tools: [tool('t')] });
    await vi.waitFor(() => expect(h.reports.some((r) => r.kind === 'toolCall')).toBe(true));
    h.host.cancelRun('r1');
    await h.ended();
    expect(errors.sort()).toEqual(['AbortError', 'AbortError', 'late:AbortError']);
    expect(h.types().at(-1)).toBe('run.cancelled');
  });

  it('site tool: unoffered or guard-denied calls report nothing', async () => {
    const guard: GrantGuard = {
      check: (_site, a) =>
        a.kind === 'siteTool' && a.name === 'forbidden'
          ? { allow: false, grantRef: 'g-2', code: 'grant_denied', message: 'not granted' }
          : { allow: true, grantRef: null },
    };
    const outcomes: unknown[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      outcomes.push(await ctx.callSiteTool('unoffered', { a: 1 }));
      outcomes.push(await ctx.callSiteTool('forbidden', { secret: 'tool input' }));
    });
    const h = await setup([rt], { guard });
    await h.start({ tools: [tool('forbidden')] });
    await h.ended();
    expect(outcomes).toEqual([
      { ok: false, error: { code: 'tool_not_offered', message: expect.any(String) } },
      { ok: false, error: { code: 'grant_denied', message: 'not granted' } },
    ]);
    expect(h.reports.filter((r) => r.kind === 'toolCall')).toEqual([]);
    expect(h.types()).toEqual(['run.started', 'run.completed']);
    const audits = await h.auditEntries();
    expect(audits.find((a) => a.action === 'tool.forbidden')).toMatchObject({ decision: 'deny', grantRef: 'g-2' });
    // an unoffered call is audited as a deny too (never asked of the guard)
    expect(audits.find((a) => a.action === 'tool.unoffered')).toMatchObject({
      sessionId: 's1',
      runId: 'r1',
      decision: 'deny',
      grantRef: null,
      detail: { code: 'tool_not_offered', inputBytes: 7 },
    });
  });

  it('a site tool call whose input could never be reported is refused invalid_request and audited', async () => {
    const checked: string[] = [];
    const guard: GrantGuard = { check: (_s, a) => (checked.push(a.kind), { allow: true, grantRef: null }) };
    const outcomes: unknown[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      outcomes.push(await ctx.callSiteTool('t', { blob: 'b'.repeat(MAX_TOOL_INPUT_BYTES) }));
    });
    const h = await setup([rt], { guard });
    await h.start({ tools: [tool('t')] });
    await h.ended();
    expect(outcomes).toEqual([{ ok: false, error: { code: 'invalid_request', message: 'tool input too large' } }]);
    expect(h.reports.filter((r) => r.kind === 'toolCall')).toEqual([]);
    expect(checked).not.toContain('siteTool');
    expect((await h.auditEntries()).find((a) => a.action === 'tool.t')).toMatchObject({ decision: 'deny', detail: { code: 'invalid_request' } });
  });

  it('a long run does not pile up one abandon listener per event', async () => {
    const N = 2000;
    const rt = scripted('fake', async function* () {
      for (let i = 0; i < N; i++) yield { type: 'message.delta', payload: { messageId: 'm', chunkIndex: i, text: 'x' } };
    });
    const h = await setup([rt]);
    const race = vi.spyOn(Promise, 'race');
    try {
      await h.start();
      await h.ended();
      expect(race.mock.calls.length).toBeLessThan(N / 10);
    } finally {
      race.mockRestore();
    }
    expect(h.types().filter((t) => t === 'message.delta')).toHaveLength(N);
  });

  it('site tool round-trip: toolCall then toolResult resolves the runtime', async () => {
    const outcomes: unknown[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      outcomes.push(await ctx.callSiteTool('lookup', { q: 'x' }));
      outcomes.push(await ctx.callSiteTool('lookup', { q: 'y' }));
    });
    const h = await setup([rt]);
    await h.start({ tools: [tool('lookup')] });
    const calls = () => h.reports.filter((r): r is Extract<OutgoingReport, { kind: 'toolCall' }> => r.kind === 'toolCall');
    await vi.waitFor(() => expect(calls().length).toBe(1));
    expect(calls()[0]).toEqual({
      kind: 'toolCall',
      toolCallId: expect.stringMatching(/^tc_[0-9a-f-]{36}$/),
      sessionId: 's1',
      runId: 'r1',
      name: 'lookup',
      input: { q: 'x' },
      at: expect.any(String),
    });
    h.host.toolResult({ toolCallId: 'tc_unknown', ok: true, result: 'ignored' });
    h.host.toolResult({ toolCallId: calls()[0]!.toolCallId, ok: true, result: { hits: 3 } });
    await vi.waitFor(() => expect(calls().length).toBe(2));
    h.host.toolResult({ toolCallId: calls()[1]!.toolCallId, ok: false, error: { code: 'boom', message: 'site failed' } });
    await h.ended();
    expect(outcomes).toEqual([
      { ok: true, result: { hits: 3 } },
      { ok: false, error: { code: 'boom', message: 'site failed' } },
    ]);
    expect(h.types().at(-1)).toBe('run.completed');
  });

  it('native.ref is stored in state, not reported', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'native.ref', ref: 'claude-session-9' };
    });
    const h = await setup([rt]);
    await h.state.setSession('s1', { runtime: 'fake' });
    await h.start();
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'run.completed']);
    expect(h.state.session('s1')).toEqual({ runtime: 'fake', nativeRef: 'claude-session-9' });
    // The next run in the session receives it.
    await h.start({ runId: 'r2' });
    await h.ended('r2');
    expect(rt.inputs[1]?.nativeRef).toBe('claude-session-9');
  });

  it('a second run in a busy session is refused session_busy', async () => {
    const hold = gate();
    const rt = scripted('fake', async function* () {
      await hold.p;
    });
    const h = await setup([rt]);
    await h.start();
    const args: StartRunArgs = {
      commandId: 'c9',
      sessionId: 's1',
      runId: 'r2',
      prompt: 'p',
      permission: 'read',
      tools: [],
      runtime: 'fake',
      settings: {},
    };
    expect(h.host.startRun(args)).toEqual({ ok: false, error: { code: 'session_busy', message: expect.any(String) } });
    expect(h.host.startRun({ ...args, sessionId: 's2' }).ok).toBe(true);
    hold.open();
    await h.ended();
    expect(h.host.startRun(args).ok).toBe(true);
  });

  it('stopAll reports run.incomplete for active runs', async () => {
    const rt = scripted('fake', async function* (_i, ctx) {
      yield { type: 'message.started', payload: { messageId: 'm', role: 'assistant' } };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      // Ignores the stop and finishes "normally": must not produce a second terminal event.
    });
    const h = await setup([rt]);
    await h.start({ runId: 'a', sessionId: 'sa' });
    await h.start({ runId: 'b', sessionId: 'sb' });
    await vi.waitFor(() => expect(h.types('a').length + h.types('b').length).toBe(4));
    expect(h.host.active().sort()).toEqual(['a', 'b']);
    await h.host.stopAll('machine_revoked');
    expect(h.host.active()).toEqual([]);
    expect(h.state.activeRuns()).toEqual([]);
    await new Promise((r) => setTimeout(r, 20));
    for (const id of ['a', 'b']) {
      expect(h.types(id)).toEqual(['run.started', 'message.started', 'run.incomplete']);
      expect(h.events(id).at(-1)?.payload).toEqual({ runId: id, reason: 'machine_revoked', droppedReports: 0 });
    }
  });

  it('a run launched after stopAll is reported run.incomplete and never reaches the runtime', async () => {
    const rt = scripted('fake', async function* () {});
    const h = await setup([rt]);
    await h.host.stopAll('agent_stopped');
    await h.start({ runId: 'late' });
    await h.ended('late');
    expect(rt.inputs).toEqual([]);
    expect(h.types('late')).toEqual(['run.incomplete']);
    expect(h.events('late')[0]?.payload).toEqual({ runId: 'late', reason: 'agent_stopped', droppedReports: 0 });
  });

  it('discardAll aborts runs without reporting or touching state', async () => {
    let aborted = false;
    const rt = scripted('fake', async function* (_i, ctx) {
      yield { type: 'message.started', payload: { messageId: 'm', role: 'assistant' } };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      aborted = true;
      yield { type: 'message.delta', payload: { messageId: 'm', chunkIndex: 0, text: 'late' } };
    });
    const h = await setup([rt]);
    await h.start({ runId: 'a' });
    await vi.waitFor(() => expect(h.types('a')).toEqual(['run.started', 'message.started']));
    h.host.discardAll();
    await vi.waitFor(() => expect(aborted).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(h.types('a')).toEqual(['run.started', 'message.started']);
    expect(h.host.active()).toEqual([]);
    // Left for the next process to report as agent_restarted.
    expect(h.state.activeRuns().map((r) => r.runId)).toEqual(['a']);
    // Later launches are silent too.
    const r = h.host.startRun({ commandId: 'x', sessionId: 's2', runId: 'b', prompt: 'p', permission: 'write', tools: [], runtime: 'fake', settings: {} });
    if (r.ok) r.launch();
    await new Promise((res) => setTimeout(res, 20));
    expect(h.types('b')).toEqual([]);
    expect(rt.inputs).toHaveLength(1);
  });

  it('toolCallRun names the run of a pending tool call', async () => {
    const rt = scripted('fake', async function* (_i, ctx) {
      await ctx.callSiteTool('t', {});
    });
    const h = await setup([rt]);
    await h.start({ tools: [tool('t')] });
    await vi.waitFor(() => expect(h.reports.some((r) => r.kind === 'toolCall')).toBe(true));
    const call = h.reports.find((r) => r.kind === 'toolCall') as Extract<OutgoingReport, { kind: 'toolCall' }>;
    expect(h.host.toolCallRun(call.toolCallId)).toEqual({ sessionId: 's1', runId: 'r1' });
    expect(h.host.toolCallRun('nope')).toBeUndefined();
    await h.host.stopAll('agent_stopped');
  });

  it('audit entries never contain the prompt or tool input', async () => {
    const rt = scripted('fake', async function* (_i, ctx) {
      await ctx.callSiteTool('lookup', { secret: 'tool-input-secret' });
    });
    const h = await setup([rt]);
    await h.host.check(
      { kind: 'command', op: 'run.start', sessionId: 's1', runId: 'r1', runtime: 'fake', permission: 'write' },
      { sessionId: 's1', runId: 'r1', detail: { promptLength: 'prompt-secret'.length } },
    );
    await h.start({ prompt: 'prompt-secret', tools: [tool('lookup')] });
    await vi.waitFor(() => expect(h.reports.some((r) => r.kind === 'toolCall')).toBe(true));
    const call = h.reports.find((r) => r.kind === 'toolCall');
    h.host.toolResult({ toolCallId: (call as { toolCallId: string }).toolCallId, ok: true, result: null });
    await h.ended();
    const audits = await h.auditEntries();
    expect(audits.map((a) => a.action)).toEqual(['command.run.start', 'tool.lookup']);
    expect(audits[0]?.detail).toMatchObject({ promptLength: 13 });
    expect(audits[1]?.detail).toMatchObject({ inputBytes: JSON.stringify({ secret: 'tool-input-secret' }).length });
    const raw = JSON.stringify(audits);
    expect(raw).not.toContain('prompt-secret');
    expect(raw).not.toContain('tool-input-secret');
  });
});
