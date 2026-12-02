/* eslint-disable require-yield -- scripted runtimes that only call host services are still async generators */
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  MAX_EXTENSIONS_BYTES,
  type RunInput,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type SiteMcpEndpoint,
  type ToolDescriptor,
} from '@uncage/protocol';
import { LINGER_KILL_MS, STOP_WAIT_MS } from '@uncage/protocol/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuditLog, readAudit } from '../audit.js';
import { unrestrictedGrantGuard, type GrantAction, type GrantGuard } from '../grants.js';
import { silentLogger, type AgentLogger } from '../logger.js';
import type { OutgoingReport } from '../outbox.js';
import { SiteState } from '../state.js';
import { RunUnavailableError, type RunEnvironment } from './environment.js';
import { MAX_TOOL_INPUT_BYTES, RuntimeHost, innerSandboxFor, withProxyEnv, type StartRunArgs } from './host.js';
import { processCommand } from '../commands.js';
import { RuntimeRegistry } from './registry.js';
import { TEST_CAPABILITIES, scriptedRuntime, stubEnvironment, type Script } from './test-support.js';

/** Set to make the next site MCP server fail to start. */
const mcpFail = vi.hoisted(() => ({ next: false }));
vi.mock('./site-mcp.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./site-mcp.js')>();
  return {
    ...orig,
    startSiteMcpServer: async (...a: Parameters<typeof orig.startSiteMcpServer>) => {
      if (mcpFail.next) {
        mcpFail.next = false;
        throw new Error('EADDRINUSE');
      }
      return orig.startSiteMcpServer(...a);
    },
  };
});

const scripted = (id: string, script: Script, caps?: RuntimeCapabilities) =>
  scriptedRuntime(id, script, caps ? { capabilities: async () => caps } : {});
type Scripted = ReturnType<typeof scripted>;

/** A promise the test resolves by hand. */
function gate<T = void>() {
  let open!: (v: T) => void;
  const p = new Promise<T>((r) => (open = r));
  return { p, open };
}

/** Events typed loosely, for runtimes that misbehave on purpose. */
const raw = (v: unknown) => v as RuntimeEvent;

async function setup(
  runtimes: Scripted[],
  o: {
    guard?: GrantGuard;
    cancelGraceMs?: number;
    settleMs?: number;
    drainMs?: number;
    lingerMs?: number;
    environment?: RunEnvironment;
    logger?: AgentLogger;
    origin?: string;
    files?: { download(fileId: string, signal?: AbortSignal): Promise<Response> };
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'uncage-host-'));
  const state = await SiteState.open(join(dir, 'site'));
  const auditFile = join(dir, 'audit.jsonl');
  const audit = new AuditLog(auditFile, 'site1');
  const registry = new RuntimeRegistry(runtimes.map((rt) => ({ id: rt.meta.id, load: async () => rt })));
  await registry.load();
  const env = await stubEnvironment();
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
    siteKey: 'key1',
    ...(o.origin !== undefined && { origin: o.origin }),
    registry,
    environment: o.environment ?? env,
    guard: o.guard ?? unrestrictedGrantGuard(),
    audit,
    state,
    sink,
    cancelGraceMs: o.cancelGraceMs,
    settleMs: o.settleMs,
    drainMs: o.drainMs,
    ...(o.lingerMs !== undefined && { lingerMs: o.lingerMs }),
    ...(o.logger && { logger: o.logger }),
    ...(o.files && { files: o.files }),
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
      runtime: runtimes[0]?.meta.id ?? 'none',
      settings: {},
      skills: [],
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
  const terminal = (runId = 'r1') => types(runId).filter((t) => /^run\.(completed|failed|cancelled|incomplete)$/.test(t));
  const ended = (runId = 'r1', timeout = 1000) =>
    vi.waitFor(() => {
      expect(terminal(runId).length).toBeGreaterThan(0);
      expect(host.active()).not.toContain(runId);
      expect(state.activeRuns().map((r) => r.runId)).not.toContain(runId);
    }, { timeout });
  const auditEntries = async () => {
    await audit.flush();
    return readAudit(auditFile);
  };
  /** The pending approval request of a run (waits for it). */
  const approval = async (runId = 'r1', n = 0) => {
    let found: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      const reqs = events(runId).filter((e) => e.type === 'approval.requested');
      expect(reqs.length).toBeGreaterThan(n);
      found = (reqs[n]?.payload as { approval: Record<string, unknown> }).approval;
    });
    return found as { id: string } & Record<string, unknown>;
  };
  return { host, state, env, reports, events, types, terminal, ended, auditEntries, approval, start };
}

const tool = (name: string, extra: Partial<ToolDescriptor> = {}): ToolDescriptor => ({
  name,
  description: name,
  inputSchema: { type: 'object' },
  ...extra,
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RuntimeHost', () => {
  it('a run prepares its environment, then reports started, mapped events and completed with runId on each', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'message.started', messageId: 'm1' };
      yield { type: 'message.delta', messageId: 'm1', text: 'hi' };
      yield { type: 'message.completed', messageId: 'm1', text: 'hi' };
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt]);
    const skills = [{ name: 'greet', description: 'Greets', markdown: '# Greet' }];
    await h.start({ settings: { model: 'x' }, tools: [tool('t')], skills });
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'message.started', 'message.delta', 'message.completed', 'run.completed']);
    for (const e of h.events()) {
      expect(e).toMatchObject({ kind: 'event', sessionId: 's1', runId: 'r1' });
      expect(Number.isNaN(Date.parse(e.at))).toBe(false);
    }
    const ev = h.events();
    expect(ev[0]?.payload).toEqual({ run: { id: 'r1', sessionId: 's1', prompt: 'top secret prompt' } });
    expect(ev[4]?.payload).toEqual({ runId: 'r1', durationMs: expect.any(Number) });
    expect(h.env.prepared).toEqual([
      { site: 'site1', siteKey: 'key1', runtime: rt.meta, caps: TEST_CAPABILITIES, sessionId: 's1', runId: 'r1', permission: 'write', skills: ['greet'], audit: expect.any(Function) },
    ]);
    expect(rt.inputs[0]).toEqual({
      sessionId: 's1',
      runId: 'r1',
      prompt: 'top secret prompt',
      attachments: [],
      siteTools: { tools: [tool('t')], mcp: null },
      skills,
      permission: 'write',
      settings: { model: 'x' },
      exec: {
        workspace: join(h.env.root, 'ws'),
        scratchDir: join(h.env.root, 'runs', 'r1'),
        stateDir: null,
        env: {},
        shell: 'workspace',
        network: { allow: [] },
        proxy: null,
        innerSandbox: false,
        wrap: null,
      },
    });
    expect(h.env.cleanedUp).toEqual(['r1']);
  });

  it('events map to reports per the table, with chunkIndex counting per message', async () => {
    const ext = { extensions: { native: 'x' } };
    const rt = scripted('fake', async function* () {
      yield { type: 'message.started', messageId: 'a', ...ext };
      yield { type: 'message.delta', messageId: 'a', text: 'a0' };
      yield { type: 'message.started', messageId: 'b' };
      yield { type: 'message.delta', messageId: 'b', text: 'b0', ...ext };
      yield { type: 'message.delta', messageId: 'a', text: 'a1' };
      yield { type: 'message.delta', messageId: 'b', text: 'b1' };
      yield { type: 'message.completed', messageId: 'a', text: 'a0a1', ...ext };
      yield { type: 'tool.started', toolId: 't1', name: 'Bash', kind: 'shell', title: 'ls', input: { cmd: 'ls' } };
      yield { type: 'tool.updated', toolId: 't1', output: 'partial' };
      yield { type: 'tool.updated', toolId: 't1', output: 'partial2', replace: true };
      yield { type: 'tool.completed', toolId: 't1', output: 'done', durationMs: 5, ...ext };
      yield { type: 'tool.failed', toolId: 't2', error: 'nope', declined: true };
      yield { type: 'warning', code: 'slow', message: 'careful', ...ext };
      yield { type: 'session.ref', ref: 'native-1' };
      yield { type: 'run.ended', outcome: 'completed', ...ext };
    });
    const h = await setup([rt]);
    await h.start();
    await h.ended();
    expect(h.events().slice(1).map((e) => [e.type, e.payload])).toEqual([
      ['message.started', { messageId: 'a', role: 'assistant', extensions: { native: 'x' } }],
      ['message.delta', { messageId: 'a', chunkIndex: 0, text: 'a0' }],
      ['message.started', { messageId: 'b', role: 'assistant' }],
      ['message.delta', { messageId: 'b', chunkIndex: 0, text: 'b0', extensions: { native: 'x' } }],
      ['message.delta', { messageId: 'a', chunkIndex: 1, text: 'a1' }],
      ['message.delta', { messageId: 'b', chunkIndex: 1, text: 'b1' }],
      ['message.completed', { messageId: 'a', text: 'a0a1', extensions: { native: 'x' } }],
      ['tool.started', { toolId: 't1', name: 'Bash', kind: 'shell', title: 'ls', input: { cmd: 'ls' } }],
      ['tool.updated', { toolId: 't1', output: 'partial' }],
      ['tool.updated', { toolId: 't1', output: 'partial2', replace: true }],
      ['tool.completed', { toolId: 't1', output: 'done', durationMs: 5, extensions: { native: 'x' } }],
      ['tool.failed', { toolId: 't2', error: 'nope', declined: true }],
      ['system.warning', { code: 'slow', message: 'careful', extensions: { native: 'x' } }],
      ['run.completed', { runId: 'r1', durationMs: expect.any(Number), extensions: { native: 'x' } }],
    ]);
    expect(h.state.session('s1')?.nativeRef).toBe('native-1');
  });

  it('invalid or unknown runtime events are dropped', async () => {
    const rt = scripted('fake', async function* () {
      yield raw({ type: 'vendor.thing' });
      yield raw({ type: 'run.completed', runId: 'r1' });
      yield raw({ type: 'message.delta', messageId: 'm' }); // no text
      yield raw('not an object');
      yield { type: 'warning', code: 'w', message: 'careful' };
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt]);
    await h.start();
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'system.warning', 'run.completed']);
  });

  it('a runtime that ends without run.ended fails runtime_error', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'message.started', messageId: 'm1' };
    });
    const h = await setup([rt]);
    await h.start();
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'message.started', 'run.failed']);
    expect(h.events().at(-1)?.payload).toEqual({
      runId: 'r1',
      error: { code: 'runtime_error', message: 'runtime ended without a result' },
    });
  });

  it('a runtime throw becomes run.failed runtime_error', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'message.started', messageId: 'm1' };
      throw new Error('kaboom');
    });
    const h = await setup([rt]);
    await h.start();
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'message.started', 'run.failed']);
    expect(h.events().at(-1)?.payload).toEqual({ runId: 'r1', error: { code: 'runtime_error', message: 'kaboom' } });
  });

  it('events after run.ended are dropped', async () => {
    const warns: string[] = [];
    const logger: AgentLogger = { debug: () => {}, info: () => {}, error: () => {}, warn: (m) => warns.push(m) };
    let finished = false;
    const rt = scripted('fake', async function* () {
      try {
        yield { type: 'run.ended', outcome: 'failed', error: { code: 'auth_required', message: 'log in first' } };
        yield { type: 'message.started', messageId: 'late' };
        yield { type: 'run.ended', outcome: 'completed' };
      } finally {
        finished = true;
      }
    });
    const h = await setup([rt], { logger });
    await h.start();
    await h.ended();
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(h.types()).toEqual(['run.started', 'run.failed']);
    expect(h.events().at(-1)?.payload).toEqual({ runId: 'r1', error: { code: 'auth_required', message: 'log in first' } });
    expect(warns.filter((w) => w.includes('after run.ended'))).toHaveLength(1);
  });

  it('oversized extensions are dropped with one system.warning', async () => {
    const big = { blob: 'x'.repeat(MAX_EXTENSIONS_BYTES) };
    const rt = scripted('fake', async function* () {
      yield { type: 'message.started', messageId: 'm', extensions: big };
      yield { type: 'message.completed', messageId: 'm', text: 'ok', extensions: big };
      yield { type: 'run.ended', outcome: 'completed', extensions: { small: true } };
    });
    const h = await setup([rt]);
    await h.start();
    await h.ended();
    expect(h.events().slice(1).map((e) => [e.type, e.payload])).toEqual([
      ['system.warning', { code: 'extensions_dropped', message: expect.any(String) }],
      ['message.started', { messageId: 'm', role: 'assistant' }],
      ['message.completed', { messageId: 'm', text: 'ok' }],
      ['run.completed', { runId: 'r1', durationMs: expect.any(Number), extensions: { small: true } }],
    ]);
  });

  it('native_session_lost clears the native ref', async () => {
    const rt = scripted('fake', async function* (input) {
      if (input.runId === 'r1') yield { type: 'session.ref', ref: 'n1' };
      if (input.runId === 'r2') {
        yield { type: 'run.ended', outcome: 'failed', error: { code: 'native_session_lost', message: 'gone' } };
        return;
      }
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt]);
    await h.state.setSession('s1', { runtime: 'fake' });
    await h.start({ runId: 'r1' });
    await h.ended('r1');
    expect(h.state.session('s1')).toEqual({ runtime: 'fake', nativeRef: 'n1' });
    await h.start({ runId: 'r2' });
    await h.ended('r2');
    expect(rt.inputs[1]?.nativeRef).toBe('n1');
    expect(h.events('r2').at(-1)).toMatchObject({ type: 'run.failed', payload: { error: { code: 'native_session_lost' } } });
    expect(h.state.session('s1')).toEqual({ runtime: 'fake' });
    await h.start({ runId: 'r3' });
    await h.ended('r3');
    expect(rt.inputs[2]).not.toHaveProperty('nativeRef');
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
      skills: [],
    });
    expect(r).toEqual({ ok: false, error: { code: 'runtime_unavailable', message: expect.any(String) } });
  });

  it('an environment that cannot prepare the run fails it runtime_error without calling the runtime', async () => {
    const rt = scripted('fake', async function* () {});
    const environment: RunEnvironment = {
      siteShell: () => 'workspace',
      isolation: () => 'shared',
      prepare: async () => {
        throw new Error('disk full at /secret/path');
      },
    };
    const h = await setup([rt], { environment });
    await h.start();
    await h.ended();
    expect(rt.inputs).toEqual([]);
    expect(h.events().at(-1)?.payload).toEqual({
      runId: 'r1',
      error: { code: 'runtime_error', message: 'could not prepare the run environment' },
    });
  });

  it('cancel reports run.cancelled when the runtime honours the abort', async () => {
    const rt = scripted('polite', async function* (_i, ctx) {
      yield { type: 'message.started', messageId: 'm1' };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      yield { type: 'message.delta', messageId: 'm1', text: 'after abort' };
    });
    const h = await setup([rt], { cancelGraceMs: 10_000 });
    await h.start();
    await vi.waitFor(() => expect(h.types()).toContain('message.started'));
    h.host.cancelRun('r1');
    await h.ended();
    // What the runtime still says while it winds down is reported; the terminal event is run.cancelled.
    expect(h.types()).toEqual(['run.started', 'message.started', 'message.delta', 'run.cancelled']);
    expect(h.events().at(-1)?.payload).toEqual({ runId: 'r1' });
    expect(h.env.cleanedUp).toEqual(['r1']);
  });

  it('cancel while the runtime ignores abort is cut off after cancelGraceMs', async () => {
    const late = gate();
    const rt = scripted('stubborn', async function* () {
      yield { type: 'message.started', messageId: 'm1' };
      await late.p;
      yield { type: 'message.delta', messageId: 'm1', text: 'too late' };
    });
    const GRACE = 5000;
    const h = await setup([rt], { cancelGraceMs: GRACE });
    await h.start();
    await vi.waitFor(() => expect(h.types()).toContain('message.started'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    h.host.cancelRun('r1');
    await vi.advanceTimersByTimeAsync(GRACE - 1);
    expect(h.terminal()).toEqual([]);
    expect(h.host.active()).toEqual(['r1']);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.terminal()).toEqual(['run.cancelled']);
    // The runtime is still running: cleanup waits for it, at most settleMs (STOP_WAIT_MS by default).
    expect(h.env.cleanedUp).toEqual([]);
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS - 1);
    expect(h.env.cleanedUp).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await h.ended();
    expect(h.env.cleanedUp).toEqual(['r1']);
    expect(h.types()).toEqual(['run.started', 'message.started', 'run.cancelled']);
    late.open();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.types()).toEqual(['run.started', 'message.started', 'run.cancelled']);
  });

  it('a runtime that answers a cancel with a failed run.ended or a throw is reported run.cancelled', async () => {
    const failing = scripted('failing', async function* (_i, ctx) {
      yield { type: 'message.started', messageId: 'm' };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      yield { type: 'run.ended', outcome: 'failed', error: { code: 'runtime_error', message: 'stopped by user' } };
    });
    const throwing = scripted('throwing', async function* (_i, ctx) {
      yield { type: 'message.started', messageId: 'm' };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      throw new Error('aborted');
    });
    const quiet = scripted('quiet', async function* (_i, ctx) {
      yield { type: 'message.started', messageId: 'm' };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
    });
    const h = await setup([failing, throwing, quiet], { cancelGraceMs: 10_000 });
    for (const [runtime, runId, sessionId] of [['failing', 'rf', 'sf'], ['throwing', 'rt', 'st'], ['quiet', 'rq', 'sq']] as const) {
      await h.start({ runtime, runId, sessionId });
      await vi.waitFor(() => expect(h.types(runId)).toContain('message.started'));
      h.host.cancelRun(runId);
      await h.ended(runId);
      expect(h.types(runId)).toEqual(['run.started', 'message.started', 'run.cancelled']);
    }
  });

  it('cancel then stopAll reports a single terminal event', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'message.started', messageId: 'm' };
      await new Promise(() => {}); // ignores the abort entirely
    });
    const h = await setup([rt], { cancelGraceMs: 10_000 });
    await h.start();
    await vi.waitFor(() => expect(h.types()).toContain('message.started'));
    h.host.cancelRun('r1');
    await h.host.stopAll('machine_revoked');
    await h.ended();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.terminal()).toHaveLength(1);
  });

  it('a toolCall or approval that cannot be enqueued does not leave the runtime waiting', async () => {
    const outcomes: unknown[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      outcomes.push(await ctx.callSiteTool('t', { n: 1n }));
      outcomes.push(
        await ctx.requestApproval({ kind: 'shell', title: 'x', command: 1n as unknown as string }).catch((e: Error) => `rejected:${e.message}`),
      );
      yield { type: 'run.ended', outcome: 'completed' };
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
      skills: [],
    });
    expect(r).toEqual({ ok: false, error: { code: 'invalid_request', message: expect.any(String) } });
    hold.open();
    await h.ended();
  });

  it('approval round-trip: guard, approval.requested, then decide resolves the runtime', async () => {
    const answers: string[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      answers.push(
        await ctx.requestApproval({ toolId: 't1', kind: 'edit', title: 'Edit file?', path: 'a.ts', description: 'fix', extensions: { x: 1 } }),
      );
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt]);
    await h.start();
    const approval = await h.approval();
    expect(approval).toEqual({
      id: expect.stringMatching(/^apr_[0-9a-f-]{36}$/),
      runId: 'r1',
      title: 'Edit file?',
      kind: 'edit',
      detail: { path: 'a.ts', description: 'fix' },
    });
    await h.host.decide({ approvalId: approval.id, decision: 'allow' });
    await h.ended();
    expect(answers).toEqual(['allow']);
    expect(h.types().at(-1)).toBe('run.completed');
    const audits = await h.auditEntries();
    expect(audits.map((a) => [a.action, a.decision])).toEqual([
      ['run.started', 'info'],
      ['runtime.edit', 'allow'],
      ['approval.decide', 'allow'],
    ]);
    expect(audits[0]).toMatchObject({ site: 'site1', sessionId: 's1', runId: 'r1', grantRef: null, detail: { runtime: 'fake' } });
  });

  it('the guard sees the action target and the site origin; audit and prepare get no target, prepare gets origin and skill names', async () => {
    const seen: unknown[] = [];
    const guard: GrantGuard = { check: (_site, action, ctx) => (seen.push({ action, ctx }), { allow: true, grantRef: null }) };
    const rt = scripted('fake', async function* (_i, ctx) {
      await ctx.requestApproval({ kind: 'network', title: 'Fetch?', host: 'api.example.com', url: 'https://api.example.com/x', command: 'curl-secret' });
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt], { guard, origin: 'https://shop.example' });
    await h.start({ permission: 'grant', skills: [{ name: 'greet', description: 'Greets', markdown: '# Greet' }] });
    await h.ended();
    expect(seen).toContainEqual({
      action: expect.objectContaining({
        kind: 'runtimeAction',
        category: 'network',
        target: { command: 'curl-secret', host: 'api.example.com', url: 'https://api.example.com/x' },
      }),
      ctx: { origin: 'https://shop.example' },
    });
    expect(h.env.prepared[0]).toMatchObject({ origin: 'https://shop.example', skills: ['greet'] });
    const raw = JSON.stringify(await h.auditEntries());
    for (const secret of ['curl-secret', 'api.example.com']) expect(raw).not.toContain(secret);
  });

  it('approval in grant tier is auto-allowed, audited approval.auto, nothing reported', async () => {
    const answers: string[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      answers.push(await ctx.requestApproval({ kind: 'shell', title: 'Run it?', command: 'make build' }));
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const guard: GrantGuard = { check: () => ({ allow: true, grantRef: 'g-grant' }) };
    const h = await setup([rt], { guard });
    await h.start({ permission: 'grant' });
    await h.ended();
    expect(answers).toEqual(['allow']);
    expect(h.types()).toEqual(['run.started', 'run.completed']);
    const audits = await h.auditEntries();
    expect(audits.map((a) => [a.action, a.decision])).toEqual([
      ['run.started', 'info'],
      ['runtime.shell', 'allow'],
      ['approval.auto', 'allow'],
    ]);
    expect(audits[2]).toMatchObject({ sessionId: 's1', runId: 'r1', grantRef: 'g-grant', detail: { kind: 'shell' } });
    expect(JSON.stringify(audits)).not.toContain('make build');
  });

  it('grant tier auto-allows a requiresConfirmation site tool (no approval asked), audited approval.auto', async () => {
    const outcomes: unknown[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      outcomes.push(await ctx.callSiteTool('buy', { sku: 1 }));
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt]);
    await h.start({ permission: 'grant', tools: [tool('buy', { requiresConfirmation: true })] });
    const call = await vi.waitFor(() => {
      const c = h.reports.find((r) => r.kind === 'toolCall');
      expect(c).toBeDefined();
      return c as Extract<OutgoingReport, { kind: 'toolCall' }>;
    });
    h.host.toolResult({ toolCallId: call.toolCallId, ok: true, result: 'bought' });
    await h.ended();
    expect(outcomes).toEqual([{ ok: true, result: 'bought' }]);
    expect(h.types()).not.toContain('approval.requested');
    expect((await h.auditEntries()).map((a) => [a.action, a.decision])).toEqual([
      ['run.started', 'info'],
      ['tool.buy', 'allow'],
      ['runtime.site', 'allow'],
      ['approval.auto', 'allow'],
    ]);
  });

  it('a guard-denied runtimeAction answers deny without asking the site', async () => {
    const seen: unknown[] = [];
    const guard: GrantGuard = {
      check: (_site, a) => {
        seen.push(a);
        return a.kind === 'runtimeAction'
          ? { allow: false, grantRef: 'g-3', code: 'grant_denied', message: 'no shell' }
          : { allow: true, grantRef: null };
      },
    };
    const answers: string[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      answers.push(await ctx.requestApproval({ kind: 'shell', title: 'rm?', command: 'rm -rf /' }));
      yield { type: 'run.ended', outcome: 'completed' };
    });
    for (const permission of ['write', 'grant'] as const) {
      const h = await setup([rt], { guard });
      await h.start({ permission });
      await h.ended();
      expect(h.types()).toEqual(['run.started', 'run.completed']);
      const audits = await h.auditEntries();
      expect(audits).toEqual([
        expect.objectContaining({ action: 'run.started', decision: 'info' }),
        expect.objectContaining({ action: 'runtime.shell', decision: 'deny', grantRef: 'g-3', detail: { runtime: 'fake', code: 'grant_denied' } }),
      ]);
    }
    expect(answers).toEqual(['deny', 'deny']);
    expect(seen).toContainEqual({ kind: 'runtimeAction', category: 'shell', sessionId: 's1', runId: 'r1', runtime: 'fake', target: { command: 'rm -rf /' } });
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
      answers.push(await ctx.requestApproval({ kind: 'shell', title: 'Run rm?' }));
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt], { guard });
    await h.start();
    const { id } = await h.approval();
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
        ctx.requestApproval({ kind: 'shell', title: 'x' }).catch((e: Error) => errors.push(e.name)),
        ctx.callSiteTool('t', {}).catch((e: Error) => errors.push(e.name)),
      ]);
      await ctx.requestApproval({ kind: 'shell', title: 'after' }).catch((e: Error) => errors.push(`late:${e.name}`));
    });
    const h = await setup([rt]);
    await h.start({ tools: [tool('t')] });
    await h.approval();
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
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt], { guard });
    await h.start({ tools: [tool('forbidden', { requiresConfirmation: true })] });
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

  it('a requiresConfirmation site tool asks first; deny answers tool_declined and sends no toolCall', async () => {
    const outcomes: unknown[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      outcomes.push(await ctx.callSiteTool('buy', { sku: 1 }));
      outcomes.push(await ctx.callSiteTool('buy', { sku: 2 }));
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt]);
    await h.start({ tools: [tool('buy', { description: 'Buy an item', requiresConfirmation: true })] });
    const first = await h.approval('r1', 0);
    expect(first).toMatchObject({ title: 'Buy an item', kind: 'site', detail: { command: 'buy({"sku":1})' } });
    await h.host.decide({ approvalId: first.id, decision: 'deny' });
    const second = await h.approval('r1', 1);
    expect(h.reports.filter((r) => r.kind === 'toolCall')).toEqual([]);
    await h.host.decide({ approvalId: second.id, decision: 'allow' });
    await vi.waitFor(() => expect(h.reports.filter((r) => r.kind === 'toolCall')).toHaveLength(1));
    const call = h.reports.find((r) => r.kind === 'toolCall') as Extract<OutgoingReport, { kind: 'toolCall' }>;
    expect(call).toMatchObject({ name: 'buy', input: { sku: 2 } });
    h.host.toolResult({ toolCallId: call.toolCallId, ok: true, result: 'bought' });
    await h.ended();
    expect(outcomes).toEqual([
      { ok: false, error: { code: 'tool_declined', message: expect.any(String) } },
      { ok: true, result: 'bought' },
    ]);
    const audits = await h.auditEntries();
    expect(audits.map((a) => [a.action, a.decision])).toEqual([
      ['run.started', 'info'],
      ['tool.buy', 'allow'],
      ['runtime.site', 'allow'],
      ['approval.decide', 'allow'], // the guard allowed the site's decision, which was deny
      ['tool.buy', 'allow'],
      ['runtime.site', 'allow'],
      ['approval.decide', 'allow'],
    ]);
    expect(audits.filter((a) => a.action === 'approval.decide').map((a) => a.detail?.requested)).toEqual(['deny', 'allow']);
  });

  it('decide hands the guard the request the approval answers; an allow the guard refuses answers deny', async () => {
    const seen: GrantAction[] = [];
    const guard: GrantGuard = {
      check: (_s, a) => {
        seen.push(a);
        return a.kind === 'approval' && a.request?.target?.host === 'evil.test'
          ? { allow: false, grantRef: 'g', code: 'grant_denied', message: 'no' }
          : { allow: true, grantRef: 'g' };
      },
    };
    const answers: string[] = [];
    const outcomes: unknown[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      answers.push(await ctx.requestApproval({ kind: 'network', title: 'Fetch?', host: 'evil.test' }));
      outcomes.push(await ctx.callSiteTool('buy', { sku: 1 }));
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt], { guard });
    await h.start({ tools: [tool('buy', { requiresConfirmation: true })] });
    await h.host.decide({ approvalId: (await h.approval('r1', 0)).id, decision: 'allow' });
    await h.host.decide({ approvalId: (await h.approval('r1', 1)).id, decision: 'deny' });
    await h.ended();
    expect(answers).toEqual(['deny']);
    expect(outcomes).toEqual([{ ok: false, error: { code: 'tool_declined', message: expect.any(String) } }]);
    const approvals = seen.filter((a) => a.kind === 'approval');
    expect(approvals).toEqual([
      expect.objectContaining({ decision: 'allow', request: { category: 'network', runtime: 'fake', target: { host: 'evil.test' } } }),
      expect.objectContaining({
        decision: 'deny',
        request: { category: 'site', runtime: 'fake', target: { command: 'buy({"sku":1})', tool: 'buy' } },
      }),
    ]);
    expect(seen).toContainEqual(expect.objectContaining({ kind: 'runtimeAction', category: 'site', target: { command: 'buy({"sku":1})', tool: 'buy' } }));
  });

  it('a site tool call whose input could never be reported is refused invalid_request and audited', async () => {
    const checked: string[] = [];
    const guard: GrantGuard = { check: (_s, a) => (checked.push(a.kind), { allow: true, grantRef: null }) };
    const outcomes: unknown[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      outcomes.push(await ctx.callSiteTool('t', { blob: 'b'.repeat(MAX_TOOL_INPUT_BYTES) }));
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt], { guard });
    await h.start({ tools: [tool('t')] });
    await h.ended();
    expect(outcomes).toEqual([{ ok: false, error: { code: 'invalid_request', message: 'tool input too large' } }]);
    expect(h.reports.filter((r) => r.kind === 'toolCall')).toEqual([]);
    expect(checked).not.toContain('siteTool');
    expect((await h.auditEntries()).find((a) => a.action === 'tool.t')).toMatchObject({ decision: 'deny', detail: { code: 'invalid_request' } });
  });

  it('a long run does not accumulate abandon listeners', async () => {
    // The spy is global (EventTarget.prototype), so listeners added by unrelated background work would count too.
    // Compare a long run against a short one instead of an absolute number: a per-delta leak shows as growth,
    // fixed per-run listeners and stray ones cancel out.
    const abortListenersFor = async (n: number) => {
      const rt = scripted('fake', async function* () {
        for (let i = 0; i < n; i++) yield { type: 'message.delta', messageId: 'm', text: 'x' };
        yield { type: 'run.ended', outcome: 'completed' };
      });
      const h = await setup([rt]);
      const add = vi.spyOn(EventTarget.prototype, 'addEventListener');
      try {
        await h.start();
        await h.ended('r1', 10_000);
        return { count: add.mock.calls.filter(([type]) => type === 'abort').length, h };
      } finally {
        add.mockRestore();
      }
    };
    const short = await abortListenersFor(10);
    const N = 10_000;
    const long = await abortListenersFor(N);
    expect(long.count - short.count).toBeLessThanOrEqual(2);
    const deltas = long.h.events().filter((e) => e.type === 'message.delta');
    expect(deltas).toHaveLength(N);
    expect((deltas.at(-1)?.payload as { chunkIndex: number }).chunkIndex).toBe(N - 1);
  });

  it('site tool round-trip: toolCall then toolResult resolves the runtime', async () => {
    const outcomes: unknown[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      outcomes.push(await ctx.callSiteTool('lookup', { q: 'x' }));
      outcomes.push(await ctx.callSiteTool('lookup', { q: 'y' }));
      yield { type: 'run.ended', outcome: 'completed' };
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

  it('session.ref is stored in state, not reported, and the next run resumes it', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'session.ref', ref: 'claude-session-9' };
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt]);
    await h.state.setSession('s1', { runtime: 'fake' });
    await h.start();
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'run.completed']);
    expect(h.state.session('s1')).toEqual({ runtime: 'fake', nativeRef: 'claude-session-9' });
    await h.start({ runId: 'r2' });
    await h.ended('r2');
    expect(rt.inputs[1]?.nativeRef).toBe('claude-session-9');
  });

  it('a session is free again once its run ended, even while that run\'s runtime is still ending', async () => {
    const release = gate();
    const rt = scripted('fake', async function* (input) {
      yield { type: 'run.ended', outcome: 'completed' };
      // The first run's runtime takes a while to end after run.ended.
      if (input.runId === 'r1') await release.p;
    });
    const h = await setup([rt]);
    await h.start({ runId: 'r1' });
    await vi.waitFor(() => expect(h.terminal('r1')).toEqual(['run.completed']));
    expect(h.host.active()).toContain('r1');
    // Accepted (not session_busy); it starts once r1's runtime has ended (N1, bounded wait).
    await h.start({ runId: 'r2' });
    await new Promise((r) => setTimeout(r, 50));
    expect(h.env.prepared.map((p) => p.runId)).toEqual(['r1']);
    release.open();
    await h.ended('r2');
    expect(h.terminal('r2')).toEqual(['run.completed']);
    await h.ended('r1');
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
      skills: [],
    };
    expect(h.host.startRun(args)).toEqual({ ok: false, error: { code: 'session_busy', message: expect.any(String) } });
    expect(h.host.startRun({ ...args, sessionId: 's2' }).ok).toBe(true);
    hold.open();
    await h.ended();
    expect(h.host.startRun(args).ok).toBe(true);
  });

  it('stopAll reports run.incomplete for active runs', async () => {
    const rt = scripted('fake', async function* (_i, ctx) {
      yield { type: 'message.started', messageId: 'm' };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      // Ignores the stop and finishes "normally": must not produce a second terminal event.
      yield { type: 'run.ended', outcome: 'completed' };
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
    expect(h.env.cleanedUp.sort()).toEqual(['a', 'b']);
  });

  it('stopAll resolves only after the runtime has ended, and cleanup runs after it', async () => {
    const order: string[] = [];
    const rt = scripted('fake', async function* (_i, ctx) {
      try {
        yield { type: 'message.started', messageId: 'm' };
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
        // The backend takes a while to exit after the abort.
        await new Promise((resolve) => setTimeout(resolve, 200));
      } finally {
        order.push('runtime ended');
      }
    });
    const h = await setup([rt]);
    const cleanup = h.env.prepare.bind(h.env);
    h.env.prepare = async (a) => {
      const p = await cleanup(a);
      return { ...p, cleanup: async () => (order.push('cleanup'), p.cleanup()) };
    };
    await h.start();
    await vi.waitFor(() => expect(h.types()).toContain('message.started'));
    await h.host.stopAll('agent_stopped');
    order.push('stopAll resolved');
    expect(order).toEqual(['runtime ended', 'cleanup', 'stopAll resolved']);
  });

  it('stopAll is bounded by settleMs when the runtime never ends', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'message.started', messageId: 'm' };
      await new Promise(() => {}); // ignores the abort and return() entirely
    });
    const h = await setup([rt], { settleMs: 100 });
    await h.start();
    await vi.waitFor(() => expect(h.types()).toContain('message.started'));
    // Fake timers (review B16): the bound is settleMs on the clock, whatever the machine's load.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let stopped = false;
    const stopping = h.host.stopAll('agent_stopped').then(() => (stopped = true));
    try {
      await vi.advanceTimersByTimeAsync(99);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }
    await stopping;
    expect(h.host.active()).toEqual([]);
    expect(h.env.cleanedUp).toEqual(['r1']);
  });

  it('after run.ended, a runtime that keeps going is drained for at most drainMs, then cleanup runs', async () => {
    let returned = false;
    const rt = scripted('fake', async function* () {
      try {
        yield { type: 'run.ended', outcome: 'completed' };
        for (;;) {
          await new Promise((r) => setTimeout(r, 10));
          yield { type: 'message.delta', messageId: 'm', text: 'late' };
        }
      } finally {
        returned = true;
      }
    });
    const h = await setup([rt], { drainMs: 100 });
    await h.start();
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'run.completed']);
    expect(returned).toBe(true);
    expect(h.env.cleanedUp).toEqual(['r1']);
  });

  it('a run launched after stopAll is reported run.incomplete and never reaches the runtime', async () => {
    const rt = scripted('fake', async function* () {});
    const h = await setup([rt]);
    await h.host.stopAll('agent_stopped');
    await h.start({ runId: 'late' });
    await h.ended('late');
    expect(rt.inputs).toEqual([]);
    expect(h.env.prepared).toEqual([]);
    expect(h.types('late')).toEqual(['run.incomplete']);
    expect(h.events('late')[0]?.payload).toEqual({ runId: 'late', reason: 'agent_stopped', droppedReports: 0 });
  });

  it('discardAll aborts runs without reporting or touching state', async () => {
    let aborted = false;
    const rt = scripted('fake', async function* (_i, ctx) {
      yield { type: 'message.started', messageId: 'm' };
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
      aborted = true;
      yield { type: 'message.delta', messageId: 'm', text: 'late' };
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
    const r = h.host.startRun({ commandId: 'x', sessionId: 's2', runId: 'b', prompt: 'p', permission: 'write', tools: [], runtime: 'fake', settings: {}, skills: [] });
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

  it('audit entries never contain the prompt, tool input or approval command', async () => {
    const rt = scripted('fake', async function* (_i, ctx) {
      await ctx.requestApproval({ kind: 'shell', title: 'title-secret', command: 'command-secret', path: '/path-secret', description: 'desc-secret' });
      await ctx.callSiteTool('lookup', { secret: 'tool-input-secret' });
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt]);
    await h.host.check(
      { kind: 'command', op: 'run.start', sessionId: 's1', runId: 'r1', runtime: 'fake', permission: 'write' },
      { sessionId: 's1', runId: 'r1', detail: { promptLength: 'prompt-secret'.length } },
    );
    await h.start({ prompt: 'prompt-secret', tools: [tool('lookup', { requiresConfirmation: true })] });
    await h.host.decide({ approvalId: (await h.approval('r1', 0)).id, decision: 'allow' });
    await h.host.decide({ approvalId: (await h.approval('r1', 1)).id, decision: 'allow' });
    await vi.waitFor(() => expect(h.reports.some((r) => r.kind === 'toolCall')).toBe(true));
    const call = h.reports.find((r) => r.kind === 'toolCall');
    h.host.toolResult({ toolCallId: (call as { toolCallId: string }).toolCallId, ok: true, result: null });
    await h.ended();
    const audits = await h.auditEntries();
    expect(audits.map((a) => a.action)).toEqual([
      'command.run.start',
      'run.started',
      'runtime.shell',
      'approval.decide',
      'tool.lookup',
      'runtime.site',
      'approval.decide',
    ]);
    expect(audits[0]?.detail).toMatchObject({ promptLength: 13 });
    expect(audits[4]?.detail).toMatchObject({ inputBytes: JSON.stringify({ secret: 'tool-input-secret' }).length });
    const rawAudit = JSON.stringify(audits);
    for (const secret of ['prompt-secret', 'tool-input-secret', 'command-secret', 'path-secret', 'desc-secret', 'title-secret']) {
      expect(rawAudit).not.toContain(secret);
    }
  });

  it('innerSandbox: nests is on; standalone-only only without an outer sandbox; none is off', () => {
    const caps = (innerSandbox: 'nests' | 'standalone-only' | 'none') => ({
      ...TEST_CAPABILITIES,
      enforcement: { ...TEST_CAPABILITIES.enforcement, innerSandbox },
    });
    expect(innerSandboxFor(caps('nests'), true)).toBe(true);
    expect(innerSandboxFor(caps('standalone-only'), false)).toBe(true);
    expect(innerSandboxFor(caps('standalone-only'), true)).toBe(false);
    expect(innerSandboxFor(caps('none'), false)).toBe(false);
  });

  it('shell none hides a runtime that cannot enforce it and refuses its sessions', async () => {
    const weak = scripted('weak', async function* () {}, { ...TEST_CAPABILITIES, enforcement: { ...TEST_CAPABILITIES.enforcement, shellNone: false } });
    const strong = scripted('strong', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const stub = await stubEnvironment();
    const environment: RunEnvironment = { ...stub, siteShell: () => 'none', isolation: (m) => (m.id === 'strong' ? 'isolated' : 'shared') };
    const h = await setup([weak, strong], { environment });
    const message = 'runtime "weak" cannot enforce shell: none';
    expect(h.host.describeRuntimes()).toEqual([
      expect.objectContaining({ id: 'weak', available: false, reason: message, isolation: 'shared' }),
      expect.objectContaining({ id: 'strong', available: true, isolation: 'isolated' }),
    ]);
    expect(h.host.runtimeError('weak')).toEqual({ code: 'runtime_unavailable', message });
    expect(h.host.runtimeError('strong')).toBeNull();
    const base = { commandId: 'c', sessionId: 's', runId: 'r', prompt: 'p', permission: 'read' as const, tools: [], settings: {}, skills: [] };
    expect(h.host.startRun({ ...base, runtime: 'weak' })).toEqual({ ok: false, error: { code: 'runtime_unavailable', message } });
    expect(h.host.startRun({ ...base, runtime: 'strong' }).ok).toBe(true);

    const reports: unknown[] = [];
    const sink = { enqueue: async (r: unknown) => reports.push(r) };
    const deps = { host: h.host, state: h.state, sink, guard: unrestrictedGrantGuard(), audit: undefined as never, logger: silentLogger };
    const at = new Date().toISOString();
    await processCommand({ seq: 1, id: 'cs1', op: 'createSession', args: { sessionId: 's9', runtime: 'weak' }, at }, deps);
    expect(reports).toEqual([expect.objectContaining({ kind: 'commandResult', ok: false, error: { code: 'runtime_unavailable', message } })]);
    expect(h.state.session('s9')).toBeUndefined();
    // Workspace shell: the same runtime is available.
    const h2 = await setup([weak]);
    expect(h2.host.describeRuntimes()).toEqual([expect.objectContaining({ id: 'weak', available: true, isolation: 'shared' })]);
  });

  it('a prepared shell none the runtime cannot enforce fails runtime_unavailable before the runtime runs', async () => {
    const weak = scripted('weak', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    }, { ...TEST_CAPABILITIES, enforcement: { ...TEST_CAPABILITIES.enforcement, shellNone: false } });
    const stub = await stubEnvironment();
    // The site's shell said workspace at startRun; the grant changed before prepare.
    const environment: RunEnvironment = {
      ...stub,
      siteShell: () => 'workspace',
      prepare: async (a) => ({ ...(await stub.prepare(a)), shell: 'none' }),
    };
    const h = await setup([weak], { environment });
    await h.start();
    await h.ended();
    expect(weak.inputs).toEqual([]);
    expect(h.types()).toEqual(['run.started', 'run.failed']);
    expect(h.events().at(-1)?.payload).toEqual({
      runId: 'r1',
      error: { code: 'runtime_unavailable', message: 'runtime "weak" cannot enforce shell: none' },
    });
    expect(stub.cleanedUp).toEqual(['r1']);
  });

  it('the environment can make a runtime unavailable for the site, with its hint', async () => {
    const rt = scripted('locked', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const stub = await stubEnvironment();
    const refreshed: Array<[string, string[]]> = [];
    let why: { reason: string; hint?: string } | null = { reason: 'needs a login', hint: 'claude setup-token' };
    const environment: RunEnvironment = {
      ...stub,
      sandboxKind: () => 'seatbelt',
      refresh: async (site, metas) => void refreshed.push([site, metas.map((m) => m.id)]),
      unavailable: () => why,
    };
    const h = await setup([rt], { environment });
    await h.host.refreshEnvironment();
    expect(refreshed).toEqual([['site1', ['locked']]]);
    const message = 'runtime "locked": needs a login';
    expect(h.host.describeRuntimes()).toEqual([
      expect.objectContaining({ id: 'locked', available: false, reason: message, hint: 'claude setup-token', outerSandbox: 'seatbelt', innerSandbox: false }),
    ]);
    const error = { code: 'runtime_unavailable', message, details: { hint: 'claude setup-token' } };
    expect(h.host.runtimeError('locked')).toEqual(error);
    const base = { commandId: 'c', sessionId: 's', runId: 'r', prompt: 'p', permission: 'read' as const, tools: [], settings: {}, skills: [], runtime: 'locked' };
    expect(h.host.startRun(base)).toEqual({ ok: false, error });
    why = null;
    expect(h.host.describeRuntimes()).toEqual([expect.objectContaining({ id: 'locked', available: true })]);
  });

  it('describeRuntimes reports the outer sandbox and whether the inner one nests', async () => {
    const nests = scripted('nests', async function* () {}, { ...TEST_CAPABILITIES, enforcement: { ...TEST_CAPABILITIES.enforcement, innerSandbox: 'standalone-only' } });
    const stub = await stubEnvironment();
    for (const [kind, inner] of [['seatbelt', false], ['weak', true], ['none', true]] as const) {
      const h = await setup([nests], { environment: { ...stub, sandboxKind: () => kind } });
      expect(h.host.describeRuntimes()).toEqual([expect.objectContaining({ outerSandbox: kind, innerSandbox: inner })]);
    }
    // An environment that does not say: neither field.
    const h = await setup([nests]);
    expect(h.host.describeRuntimes()[0]).not.toHaveProperty('outerSandbox');
  });

  it('a prepare that finds the runtime unavailable fails the run runtime_unavailable with the hint', async () => {
    const rt = scripted('locked', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const stub = await stubEnvironment();
    const environment: RunEnvironment = {
      ...stub,
      prepare: async () => {
        throw new RunUnavailableError('runtime "locked": the login expired', 'claude setup-token');
      },
    };
    const h = await setup([rt], { environment });
    await h.start({ runtime: 'locked' });
    await h.ended();
    expect(rt.inputs).toEqual([]);
    expect(h.events().at(-1)?.payload).toEqual({
      runId: 'r1',
      error: { code: 'runtime_unavailable', message: 'runtime "locked": the login expired', details: { hint: 'claude setup-token' } },
    });
  });

  it('a prepared proxy reaches the run env with NO_PROXY for loopback', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const stub = await stubEnvironment();
    const environment: RunEnvironment = {
      ...stub,
      prepare: async (a) => ({
        ...(await stub.prepare(a)),
        env: { PATH: '/bin', https_proxy: 'http://user:1', Http_Proxy: 'http://user:2', no_proxy: '*', ALL_PROXY: 'socks://u', all_proxy: 'socks://u' },
        proxy: { url: 'http://127.0.0.1:9' },
      }),
    };
    const h = await setup([rt], { environment });
    await h.start();
    await h.ended();
    const url = 'http://127.0.0.1:9';
    const loopback = '127.0.0.1,localhost';
    // The user's own proxy variables (any case, ALL_PROXY too) never survive: nothing goes around the agent's proxy.
    expect(rt.inputs[0]?.exec.env).toEqual({
      PATH: '/bin',
      HTTPS_PROXY: url,
      https_proxy: url,
      HTTP_PROXY: url,
      http_proxy: url,
      NO_PROXY: loopback,
      no_proxy: loopback,
    });
    expect(withProxyEnv({ A: '1' }, url)).toEqual({ A: '1', HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url, NO_PROXY: loopback, no_proxy: loopback });
  });

  describe('site MCP', () => {
    const MCP_CAPS: RuntimeCapabilities = { ...TEST_CAPABILITIES, siteTools: 'mcp-http' };

    async function mcpClient(ep: SiteMcpEndpoint) {
      const client = new Client({ name: 'backend', version: '1' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(ep.url), { requestInit: { headers: { authorization: `Bearer ${ep.token}` } } }),
      );
      return client;
    }

    it('the run gets siteTools.mcp only for mcp-http runtimes with offered tools', async () => {
      const done: Script = async function* () {
        yield { type: 'run.ended', outcome: 'completed' };
      };
      const mcp = scripted('mcp', done, MCP_CAPS);
      const inproc = scripted('inproc', done);
      const h = await setup([mcp, inproc]);
      await h.start({ runId: 'r1', runtime: 'mcp', tools: [tool('t')] });
      await h.ended('r1');
      await h.start({ runId: 'r2', sessionId: 's2', runtime: 'mcp', tools: [] });
      await h.ended('r2');
      await h.start({ runId: 'r3', sessionId: 's3', runtime: 'inproc', tools: [tool('t')] });
      await h.ended('r3');
      const ep = mcp.inputs[0]?.siteTools.mcp;
      expect(ep).toEqual({ name: 'site', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/), token: expect.any(String) });
      expect(mcp.inputs[1]?.siteTools.mcp).toBeNull();
      expect(inproc.inputs[0]?.siteTools.mcp).toBeNull();
      // Closed with the run.
      await expect(fetch(ep!.url, { method: 'POST' })).rejects.toThrow();
    });

    it('site MCP: a call goes through callSiteTool (guard, confirmation, audit)', async () => {
      const results: unknown[] = [];
      const rt = scripted(
        'mcp',
        async function* (input: RunInput) {
          const client = await mcpClient(input.siteTools.mcp!);
          results.push((await client.listTools()).tools.map((t) => t.name));
          results.push(await client.callTool({ name: 'buy', arguments: { sku: 1 } }));
          results.push(await client.callTool({ name: 'secret', arguments: {} }));
          results.push(await client.callTool({ name: 'unoffered', arguments: {} }));
          await client.close();
          yield { type: 'run.ended', outcome: 'completed' };
        },
        MCP_CAPS,
      );
      const guard: GrantGuard = {
        check: async (_site, action) =>
          action.kind === 'siteTool' && action.name === 'secret'
            ? { allow: false, grantRef: null, code: 'grant_denied', message: 'no secrets' }
            : { allow: true, grantRef: 'g1' },
      };
      const h = await setup([rt], { guard });
      await h.start({ tools: [tool('buy', { description: 'Buy', requiresConfirmation: true }), tool('secret')] });
      await h.host.decide({ approvalId: (await h.approval()).id, decision: 'allow' });
      const call = await vi.waitFor(() => {
        const c = h.reports.find((r) => r.kind === 'toolCall');
        expect(c).toBeDefined();
        return c as Extract<OutgoingReport, { kind: 'toolCall' }>;
      });
      expect(call).toMatchObject({ name: 'buy', input: { sku: 1 }, runId: 'r1' });
      h.host.toolResult({ toolCallId: call.toolCallId, ok: true, result: { order: 7 } });
      await h.ended();
      expect(results).toEqual([
        ['buy', 'secret'],
        { content: [{ type: 'text', text: '{"order":7}' }] },
        { content: [{ type: 'text', text: 'grant_denied: no secrets' }], isError: true },
        { content: [{ type: 'text', text: 'tool_not_offered: tool "unoffered" was not offered to this run' }], isError: true },
      ]);
      expect(h.types().at(-1)).toBe('run.completed');
      const audits = (await h.auditEntries()).map((e) => [e.action, e.decision]);
      expect(audits).toEqual(
        expect.arrayContaining([
          ['tool.buy', 'allow'],
          ['runtime.site', 'allow'],
          ['approval.decide', 'allow'],
          ['tool.secret', 'deny'],
          ['tool.unoffered', 'deny'],
        ]),
      );
    });

    it('a site MCP server that fails to start fails the run runtime_error without calling the runtime', async () => {
      const rt = scripted('mcp', async function* () {
        yield { type: 'run.ended', outcome: 'completed' };
      }, MCP_CAPS);
      const h = await setup([rt]);
      mcpFail.next = true;
      await h.start({ tools: [tool('t')] });
      await h.ended();
      expect(rt.inputs).toEqual([]);
      expect(h.types()).toEqual(['run.started', 'run.failed']);
      expect(h.events().at(-1)?.payload).toEqual({
        runId: 'r1',
        error: { code: 'runtime_error', message: 'could not start the site tool server' },
      });
      // The server starts before the environment is prepared (ledger X11): nothing was prepared.
      expect(h.env.prepared).toEqual([]);
      expect(h.env.cleanedUp).toEqual([]);
    });

    it('the site MCP port reaches prepare as a loopback port; a failed prepare closes the server', async () => {
      const rt = scripted('mcp', async function* () {
        yield { type: 'run.ended', outcome: 'completed' };
      }, MCP_CAPS);
      const h = await setup([rt]);
      await h.start({ tools: [tool('t')] });
      await h.ended();
      const ep = rt.inputs[0]!.siteTools.mcp!;
      expect(h.env.prepared[0]?.loopbackPorts).toEqual([Number(new URL(ep.url).port)]);

      const stub = await stubEnvironment();
      const ports: number[] = [];
      const environment: RunEnvironment = {
        ...stub,
        prepare: async (a) => {
          ports.push(...(a.loopbackPorts ?? []));
          throw new Error('boom');
        },
      };
      const h2 = await setup([rt], { environment });
      await h2.start({ tools: [tool('t')] });
      await h2.ended();
      expect(h2.types()).toEqual(['run.started', 'run.failed']);
      expect(ports).toHaveLength(1);
      await expect(fetch(`http://127.0.0.1:${ports[0]}/mcp`, { method: 'POST' })).rejects.toThrow();
    });

    it('cancel during an MCP site tool call answers an error and closes the server', async () => {
      let answer: unknown;
      let endpoint: SiteMcpEndpoint | undefined;
      const rt = scripted(
        'mcp',
        async function* (input: RunInput, ctx) {
          endpoint = input.siteTools.mcp!;
          const client = await mcpClient(endpoint);
          answer = await client.callTool({ name: 'slow', arguments: {} });
          await client.close().catch(() => {});
          if (ctx.signal.aborted) return;
          yield { type: 'run.ended', outcome: 'completed' };
        },
        MCP_CAPS,
      );
      const h = await setup([rt], { cancelGraceMs: 10_000 });
      await h.start({ tools: [tool('slow')] });
      await vi.waitFor(() => expect(h.reports.some((r) => r.kind === 'toolCall')).toBe(true));
      h.host.cancelRun('r1');
      await h.ended();
      await vi.waitFor(() => expect(answer).toEqual({ content: [{ type: 'text', text: 'run_ended: the run has ended' }], isError: true }));
      expect(h.terminal()).toEqual(['run.cancelled']);
      await expect(fetch(endpoint!.url, { method: 'POST' })).rejects.toThrow();
    });
  });
});

describe('RuntimeHost: lingering backends (phase-3 N1, N3, A13)', () => {
  it('a resumed run waits for the previous backend of the same session', async () => {
    const order: string[] = [];
    const rt = scripted('fake', async function* (input) {
      try {
        if (input.runId === 'r1') yield { type: 'session.ref', ref: 'native-1' };
        yield { type: 'run.ended', outcome: 'completed' };
      } finally {
        if (input.runId === 'r1') {
          // The backend keeps flushing its native history for 300 ms after run.ended.
          await new Promise((r) => setTimeout(r, 300));
          order.push('stream r1 ended');
        }
      }
    });
    const h = await setup([rt]);
    const prepare = h.env.prepare.bind(h.env);
    h.env.prepare = async (a) => {
      order.push(`prepare ${a.runId}`);
      return prepare(a);
    };
    await h.start();
    await vi.waitFor(() => expect(h.terminal('r1')).toEqual(['run.completed']));
    expect(h.state.session('s1')?.nativeRef).toBe('native-1');
    await h.start({ runId: 'r2' });
    await h.ended('r2');
    expect(rt.inputs[1]?.nativeRef).toBe('native-1');
    expect(order).toEqual(['prepare r1', 'stream r1 ended', 'prepare r2']);
  });

  it('a resumed run starts after STOP_WAIT_MS even if the old backend never ends', async () => {
    const rt = scripted('fake', async function* (input) {
      yield { type: 'session.ref', ref: 'native-1' };
      yield { type: 'run.ended', outcome: 'completed' };
      // r1's backend never ends: it ignores the abort and return().
      if (input.runId === 'r1') await new Promise(() => {});
    });
    const h = await setup([rt]);
    await h.start();
    await vi.waitFor(() => expect(h.terminal('r1')).toEqual(['run.completed']));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await h.start({ runId: 'r2' });
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS - 1);
    expect(h.env.prepared.map((p) => p.runId)).toEqual(['r1']);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.env.prepared.map((p) => p.runId)).toEqual(['r1', 'r2']);
    vi.useRealTimers();
    await vi.waitFor(() => expect(h.terminal('r2')).toEqual(['run.completed']));
  });

  it('cancelling a run that waits for the previous backend cancels it at once, without preparing', async () => {
    const rt = scripted('fake', async function* (input) {
      yield { type: 'run.ended', outcome: 'completed' };
      if (input.runId === 'r1') await new Promise(() => {});
    });
    const h = await setup([rt]);
    await h.start();
    await vi.waitFor(() => expect(h.terminal('r1')).toEqual(['run.completed']));
    await h.start({ runId: 'r2' });
    await vi.waitFor(() => expect(h.types('r2')).toEqual(['run.started']));
    h.host.cancelRun('r2');
    await vi.waitFor(() => expect(h.terminal('r2')).toEqual(['run.cancelled']), { timeout: 1000 });
    expect(h.env.prepared.map((p) => p.runId)).toEqual(['r1']);
  });

  it('a run in another session does not wait for a lingering backend', async () => {
    const rt = scripted('fake', async function* (input) {
      yield { type: 'run.ended', outcome: 'completed' };
      if (input.runId === 'r1') await new Promise(() => {});
    });
    const h = await setup([rt]);
    await h.start();
    await vi.waitFor(() => expect(h.terminal('r1')).toEqual(['run.completed']));
    await h.start({ runId: 'r2', sessionId: 's2' });
    await vi.waitFor(() => expect(h.terminal('r2')).toEqual(['run.completed']), { timeout: 1000 });
  });

  it('scratch dir survives until the backend stream ends', async () => {
    const backendGone = gate();
    const rt = scripted('fake', async function* () {
      try {
        yield { type: 'run.ended', outcome: 'completed' };
      } finally {
        await backendGone.p;
      }
    });
    const h = await setup([rt]);
    const prepare = h.env.prepare.bind(h.env);
    let scratch = '';
    h.env.prepare = async (a) => {
      const p = await prepare(a);
      scratch = p.scratchDir;
      await mkdir(scratch, { recursive: true });
      return p;
    };
    await h.start();
    await vi.waitFor(() => expect(h.terminal()).toEqual(['run.completed']));
    // The backend lingers past the old 5 s settle bound, still within LINGER_KILL_MS.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await vi.advanceTimersByTimeAsync(LINGER_KILL_MS - 1);
    expect(h.env.cleanedUp).toEqual([]);
    vi.useRealTimers();
    expect(existsSync(scratch)).toBe(true);
    backendGone.open();
    await h.ended();
    expect(h.env.cleanedUp).toEqual(['r1']);
    expect(existsSync(scratch)).toBe(false);
  });

  it('stopAll is bounded by STOP_WAIT_MS for a completed run whose backend lingers', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
      await new Promise(() => {});
    });
    const h = await setup([rt]);
    await h.start();
    await vi.waitFor(() => expect(h.terminal()).toEqual(['run.completed']));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let stopped = false;
    void h.host.stopAll('agent_stopped').then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS - 1);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await vi.waitFor(() => expect(stopped).toBe(true));
    expect(h.env.cleanedUp).toEqual(['r1']);
  });

  it('a run that ends by itself is not aborted: its backend may linger (ledger "Ruling (final B1)")', async () => {
    let signal: AbortSignal | undefined;
    const rt = scripted('fake', async function* (_input, ctx) {
      signal = ctx.signal;
      yield { type: 'run.ended', outcome: 'completed' };
      // The backend keeps flushing its native session after run.ended.
      await new Promise(() => {});
    });
    const h = await setup([rt]);
    await h.start();
    await vi.waitFor(() => expect(h.terminal()).toEqual(['run.completed']));
    await new Promise((r) => setTimeout(r, 50));
    expect(signal!.aborted).toBe(false);
    // stopAll hurries it: the runtime is told to stop now.
    void h.host.stopAll('agent_stopped');
    await vi.waitFor(() => expect(signal!.aborted).toBe(true));
  });

  it('the linger bound aborts a backend that does not end in time', async () => {
    let signal: AbortSignal | undefined;
    const rt = scripted('fake', async function* (_input, ctx) {
      signal = ctx.signal;
      yield { type: 'run.ended', outcome: 'completed' };
      await new Promise(() => {});
    });
    const h = await setup([rt], { lingerMs: 200 });
    await h.start();
    await vi.waitFor(() => expect(h.terminal()).toEqual(['run.completed']));
    expect(signal!.aborted).toBe(false);
    await vi.waitFor(() => expect(signal!.aborted).toBe(true), { timeout: 2000 });
    await vi.waitFor(() => expect(h.env.cleanedUp).toEqual(['r1']));
  });

  it('a failed or cancelled run is still aborted at its end', async () => {
    let signal: AbortSignal | undefined;
    const rt = scripted('fake', async function* (_input, ctx) {
      signal = ctx.signal;
      await new Promise(() => {});
    });
    const h = await setup([rt], { cancelGraceMs: 20 });
    await h.start();
    await vi.waitFor(() => expect(signal).toBeDefined());
    h.host.cancelRun('r1');
    await vi.waitFor(() => expect(h.terminal()).toEqual(['run.cancelled']));
    expect(signal!.aborted).toBe(true);
  });

  it('isolation reported comes from PreparedExec', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const stub = await stubEnvironment();
    // The forecast at hello says shared; the run's prepared environment is isolated.
    const environment: RunEnvironment = {
      ...stub,
      isolation: () => 'shared',
      prepare: async (a) => ({ ...(await stub.prepare(a)), isolation: 'isolated' }),
    };
    const h = await setup([rt], { environment });
    expect(h.host.describeRuntimes()).toEqual([expect.objectContaining({ id: 'fake', isolation: 'shared' })]);
    await h.start();
    await h.ended();
    const started = (await h.auditEntries()).filter((a) => a.action === 'run.started');
    expect(started).toEqual([
      expect.objectContaining({ sessionId: 's1', runId: 'r1', decision: 'info', detail: { runtime: 'fake', isolation: 'isolated' } }),
    ]);
    const warning = h.events().find((e) => e.type === 'system.warning');
    expect(warning?.payload).toMatchObject({ code: 'isolation_changed' });
    expect(String((warning?.payload as { message: string }).message)).toMatch(/isolated/);
    expect(h.types()).toEqual(['run.started', 'system.warning', 'run.completed']);
  });

  it('a run whose isolation matches the forecast reports no warning', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const h = await setup([rt]);
    h.host.describeRuntimes();
    await h.start();
    await h.ended();
    expect(h.types()).toEqual(['run.started', 'run.completed']);
    expect((await h.auditEntries()).find((a) => a.action === 'run.started')?.detail).toEqual({ runtime: 'fake', isolation: 'shared' });
  });
});

describe('RuntimeHost: attachments', () => {
  const body = 'attached text';
  const sha = createHash('sha256').update(body).digest('hex');
  const att = (over: Record<string, unknown> = {}) => ({ fileId: 'file_1', name: 'notes.txt', mediaType: 'text/plain', bytes: body.length, sha256: sha, ...over });
  const files = { download: async (id: string) => (id === 'file_1' ? new Response(body) : Promise.reject(new Error('missing'))) };
  const takesFiles = { ...TEST_CAPABILITIES, attachments: { images: false, files: true, maxBytes: 1024 } };

  it('an attachment reaches the runtime as a file path in the scratch dir', async () => {
    let seen: string | undefined;
    const rt = scripted('fake', async function* (input) {
      seen = await readFile(input.attachments[0]!.path, 'utf8');
      yield { type: 'run.ended', outcome: 'completed' };
    }, takesFiles);
    const h = await setup([rt], { files });
    await h.start({ attachments: [att()] });
    await h.ended();
    expect(h.terminal()).toEqual(['run.completed']);
    expect(seen).toBe(body);
    expect(rt.inputs[0]!.attachments).toEqual([
      { name: 'notes.txt', mediaType: 'text/plain', path: join(h.env.root, 'runs', 'r1', 'attachments', '1-notes.txt') },
    ]);
  });

  it('attachment with wrong sha256 fails the run', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    }, takesFiles);
    const h = await setup([rt], { files });
    await h.start({ attachments: [att({ sha256: 'a'.repeat(64) })] });
    await h.ended();
    expect(h.terminal()).toEqual(['run.failed']);
    expect(h.events().at(-1)?.payload).toEqual({ runId: 'r1', error: { code: 'invalid_request', message: expect.stringContaining('SHA-256') } });
    expect(rt.inputs).toEqual([]);
    expect(h.env.cleanedUp).toEqual(['r1']);
  });

  it('unsupported attachment type fails the run with a reason', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    }, takesFiles);
    const h = await setup([rt], { files });
    await h.start({ attachments: [att({ name: 'cat.png', mediaType: 'image/png' })] });
    await h.ended();
    expect(h.terminal()).toEqual(['run.failed']);
    expect(h.events().at(-1)?.payload).toEqual({
      runId: 'r1',
      error: { code: 'invalid_request', message: expect.stringMatching(/^attachment "cat\.png" not supported by fake/) },
    });
    expect(rt.inputs).toEqual([]);
    expect(h.env.prepared).toEqual([]);
  });

  it('reading its own attachment is allowed without asking, even outside the workspace grant', async () => {
    // Live finding (Task 11): Claude Code asks before reading a file outside its cwd; the run's
    // attachments live in its scratch dir, so the workspace-only grant denied every attached file.
    const answers: string[] = [];
    const seen: unknown[] = [];
    const rt = scripted('fake', async function* (input, ctx) {
      const own = input.attachments[0]!.path;
      answers.push(await ctx.requestApproval({ kind: 'read', title: 'Read notes', path: own }));
      // Anything else outside the workspace is still the guard's call (here: denied).
      answers.push(await ctx.requestApproval({ kind: 'read', title: 'Read other', path: join(dirname(own), '..', 'other.txt') }));
      yield { type: 'run.ended', outcome: 'completed' };
    }, takesFiles);
    const guard: GrantGuard = {
      check: (_s, action) => {
        seen.push(action);
        return action.kind === 'runtimeAction' ? { allow: false, grantRef: 'g1', code: 'grant_denied', message: 'path is outside the site workspace' } : { allow: true, grantRef: 'g1' };
      },
    };
    const h = await setup([rt], { files, guard });
    await h.start({ attachments: [att()] });
    await h.ended();
    expect(answers).toEqual(['allow', 'deny']);
    expect(h.types()).not.toContain('approval.requested');
    expect(seen.filter((a) => (a as { kind: string }).kind === 'runtimeAction')).toHaveLength(1);
    const audits = await h.auditEntries();
    expect(audits.find((a) => a.action === 'approval.auto')).toMatchObject({ runId: 'r1', decision: 'allow', detail: { kind: 'read', attachment: true } });
  });

  it('a symlink in place of an attachment is not read without the guard', async () => {
    const answers: string[] = [];
    const rt = scripted('fake', async function* (input, ctx) {
      const own = input.attachments[0]!.path;
      await rm(own);
      await symlink('/etc/hosts', own);
      answers.push(await ctx.requestApproval({ kind: 'read', title: 'Read notes', path: own }));
      yield { type: 'run.ended', outcome: 'completed' };
    }, takesFiles);
    const guard: GrantGuard = {
      check: (_s, action) => (action.kind === 'runtimeAction' ? { allow: false, grantRef: 'g1', code: 'grant_denied', message: 'outside' } : { allow: true, grantRef: 'g1' }),
    };
    const h = await setup([rt], { files, guard });
    await h.start({ attachments: [att()] });
    await h.ended();
    expect(answers).toEqual(['deny']);
  });

  // Anything that is not exactly the file downloaded for this run goes to the guard (here: denies).
  const denyOutside: GrantGuard = {
    check: (_s, action) => (action.kind === 'runtimeAction' ? { allow: false, grantRef: 'g1', code: 'grant_denied', message: 'outside' } : { allow: true, grantRef: 'g1' }),
  };
  const elsewhere = async () => {
    const d = await mkdtemp(join(tmpdir(), 'uncage-elsewhere-'));
    await writeFile(join(d, '1-notes.txt'), 'not the attachment');
    return d;
  };

  it.each<[string, (own: string) => Promise<string>]>([
    ['an aliased path (/./)', async (own) => `${dirname(own)}/./1-notes.txt`],
    ['an aliased path (/../)', async (own) => `${dirname(own)}/../attachments/1-notes.txt`],
    ['a relative path', async () => 'attachments/1-notes.txt'],
    ['a trailing slash', async (own) => `${own}/`],
    [
      'a hard link to another file in its place',
      async (own) => {
        const d = await elsewhere();
        await rm(own);
        await link(join(d, '1-notes.txt'), own);
        return own;
      },
    ],
    [
      'another file renamed over it',
      async (own) => {
        await writeFile(`${own}.new`, 'replaced');
        await rename(`${own}.new`, own);
        return own;
      },
    ],
    [
      'its directory replaced by a real directory with the same name',
      async (own) => {
        const dir = dirname(own);
        await rename(dir, `${dir}-was`);
        await mkdir(dir);
        await writeFile(own, 'replaced');
        return own;
      },
    ],
    [
      'its directory replaced by a symlink',
      async (own) => {
        const dir = dirname(own);
        await rename(dir, `${dir}-was`);
        await symlink(await elsewhere(), dir);
        return own;
      },
    ],
  ])('%s is not read without the guard', async (_name, swap) => {
    const answers: string[] = [];
    const rt = scripted('fake', async function* (input, ctx) {
      const path = await swap(input.attachments[0]!.path);
      answers.push(await ctx.requestApproval({ kind: 'read', title: 'Read notes', path }));
      yield { type: 'run.ended', outcome: 'completed' };
    }, takesFiles);
    const h = await setup([rt], { files, guard: denyOutside });
    await h.start({ attachments: [att()] });
    await h.ended();
    expect(answers).toEqual(['deny']);
    expect((await h.auditEntries()).filter((a) => a.action === 'approval.auto')).toEqual([]);
  });

  it("another run's attachment is not read without the guard", async () => {
    const answers: Record<string, string> = {};
    let firstPath: string | undefined;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const rt = scripted('fake', async function* (input, ctx) {
      if (input.runId === 'r1') {
        firstPath = input.attachments[0]!.path;
        answers.r1 = await ctx.requestApproval({ kind: 'read', title: 'Read own', path: firstPath });
        await held;
      } else {
        answers.r2 = await ctx.requestApproval({ kind: 'read', title: 'Read r1', path: firstPath! });
        release();
      }
      yield { type: 'run.ended', outcome: 'completed' };
    }, takesFiles);
    const h = await setup([rt], { files, guard: denyOutside });
    await h.start({ attachments: [att()] });
    await vi.waitFor(() => expect(answers.r1).toBe('allow'));
    await h.start({ sessionId: 's2', runId: 'r2', attachments: [att()] });
    await h.ended('r2');
    await h.ended('r1');
    expect(answers).toEqual({ r1: 'allow', r2: 'deny' });
  });

  it('unreadable startRun attachments fail the run (never run without them)', async () => {
    const rt = scripted('fake', async function* () {
      yield { type: 'run.ended', outcome: 'completed' };
    }, takesFiles);
    const h = await setup([rt], { files });
    const reports: unknown[] = [];
    const deps = { host: h.host, state: h.state, sink: { enqueue: async (r: unknown) => reports.push(r) }, guard: unrestrictedGrantGuard(), audit: undefined as never, logger: silentLogger };
    await h.state.setSession('s1', { runtime: 'fake' });
    const args = { sessionId: 's1', runId: 'r1', prompt: 'p', permission: 'write', tools: [], attachments: [{ fileId: 'file_1' }] };
    await processCommand({ seq: 1, id: 'c1', op: 'startRun', args, at: new Date().toISOString() }, deps);
    await h.ended();
    expect(h.terminal()).toEqual(['run.failed']);
    expect(h.events().at(-1)?.payload).toEqual({ runId: 'r1', error: { code: 'invalid_request', message: expect.stringContaining('attachments') } });
    expect(rt.inputs).toEqual([]);
  });
});
