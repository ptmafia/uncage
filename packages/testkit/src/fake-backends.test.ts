import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import {
  client,
  methods,
  ndJsonStream,
  type ClientConnection,
  type McpServer,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import { startSiteMcpServer } from '@uncage/agent';
import { skillsPreamble, type Runtime, type RuntimeEvent, type SiteToolOutcome } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeAcpAgent, type FakeAcpOptions } from './fake-acp/scenarios.js';
import { fakeAcpCommand, fakeCodexCommand, readObservations, splitSkillsPreamble } from './fake-backends.js';
import { FAKE_CAPABILITIES } from './fake-runtime.js';
import { collect, contractContext, contractInput, contractRecordFile, recordingTarget } from './runtime-contract.js';

const ECHO = { name: 'echo', description: 'Echoes text', inputSchema: { type: 'object' } };
const echo = async (_n: string, input: unknown): Promise<SiteToolOutcome> => ({ ok: true, result: `echo: ${(input as { text: string }).text}` });

let dir: string;
let record: string;
const children: ChildProcess[] = [];
const conns: ClientConnection[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'uncage-fakes-')));
  record = join(dir, 'record.jsonl');
});

afterEach(() => {
  for (const c of conns.splice(0)) c.close();
  for (const c of children.splice(0)) c.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const baseEnv = () => ({ PATH: process.env.PATH ?? '', HOME: dir, UNCAGE_FAKE_RECORD: record });

describe('splitSkillsPreamble', () => {
  it('reads the skill names of the preamble and returns the rest of the prompt', () => {
    const pre = skillsPreamble([
      { name: 'a-skill', description: 'A', markdown: '# A' },
      { name: 'b-skill', description: 'B', markdown: '# B' },
    ]);
    expect(splitSkillsPreamble(`${pre}\n\nsimple please`)).toEqual({ skills: ['a-skill', 'b-skill'], rest: 'simple please' });
    expect(splitSkillsPreamble('recall')).toEqual({ skills: [], rest: 'recall' });
  });
});

/** A JSONL client for the fake `codex app-server`, answering server requests with `answer`. */
function codex(env: Record<string, string>, answer: (method: string, params: Record<string, unknown>) => unknown = () => ({ decision: 'accept' })) {
  const spec = fakeCodexCommand();
  const proc = spawn(spec.file, [...spec.args, 'app-server'], { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'] });
  children.push(proc);
  const notes: Array<{ method: string; params: Record<string, unknown> }> = [];
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  const waiters: Array<() => void> = [];
  let id = 0;
  createInterface({ input: proc.stdout! }).on('line', (line) => {
    const m = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
    if (m.method !== undefined && m.id !== undefined) {
      proc.stdin!.write(`${JSON.stringify({ id: m.id, result: answer(m.method, m.params ?? {}) })}\n`);
    } else if (m.method !== undefined) {
      notes.push({ method: m.method, params: m.params ?? {} });
      for (const w of waiters.splice(0)) w();
    } else {
      const p = pending.get(m.id as number);
      pending.delete(m.id as number);
      if (m.error) p?.reject(new Error(m.error.message));
      else p?.resolve(m.result);
    }
  });
  const request = (method: string, params: object = {}): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      pending.set(++id, { resolve: resolve as (v: unknown) => void, reject });
      proc.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  const turnCompleted = async (): Promise<Record<string, unknown>> => {
    for (;;) {
      const done = notes.find((n) => n.method === 'turn/completed');
      if (done) return done.params;
      await new Promise<void>((r) => waiters.push(r));
    }
  };
  const turn = async (threadId: string, text: string, over: object = {}) => {
    await request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }], ...over });
    return turnCompleted();
  };
  const message = () =>
    notes
      .filter((n) => n.method === 'item/completed' && (n.params.item as { type: string }).type === 'agentMessage')
      .map((n) => (n.params.item as { text: string }).text)
      .join('\n');
  const exited = new Promise<number | null>((r) => proc.once('exit', (code) => r(code)));
  return { proc, notes, request, turn, message, exited, init: () => request('initialize', { clientInfo: { name: 'test', version: '0' }, capabilities: null }) };
}

describe('fake codex (built)', () => {
  it('answers --version and login status', () => {
    const spec = fakeCodexCommand();
    expect(execFileSync(spec.file, [...spec.args, '--version'], { encoding: 'utf8' })).toBe('codex-cli 0.170.0\n');
    expect(execFileSync(spec.file, [...spec.args, 'login', 'status'], { encoding: 'utf8' })).toMatch(/Logged in/);
  });

  it('site-tool calls the configured MCP server with the token from env and records the run', async () => {
    const ac = new AbortController();
    const mcp = await startSiteMcpServer({ tools: [ECHO], call: echo, signal: ac.signal });
    try {
      const c = codex({ ...baseEnv(), UNCAGE_SITE_MCP_TOKEN: mcp.token });
      await c.init();
      const started = await c.request('thread/start', {
        cwd: dir,
        approvalPolicy: 'on-request',
        sandbox: 'workspace-write',
        config: { mcp_servers: { uncage_site: { url: mcp.url, bearer_token_env_var: 'UNCAGE_SITE_MCP_TOKEN' } } },
      });
      const threadId = (started.thread as { id: string }).id;
      const pre = skillsPreamble([{ name: 'my-skill', description: 'd', markdown: '# s' }]);
      const done = await c.turn(threadId, `${pre}\n\nsite-tool`, {
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: [dir], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      });
      expect((done.turn as { status: string }).status).toBe('completed');
      expect(c.message()).toBe('echo: hi');
      const [obs] = readObservations(record);
      expect(obs).toMatchObject({
        nativeMode: 'workspace-write/on-request',
        innerSandbox: true,
        skills: ['my-skill'],
        siteToolCalls: ['echo'],
        resumedFrom: null,
        pid: c.proc.pid,
      });
      expect(obs!.spawned!.env.UNCAGE_SITE_MCP_TOKEN).toBe(mcp.token);
      expect(obs!.spawned!.cwd).toBe(dir);
    } finally {
      ac.abort();
      await mcp.close();
    }
  });

  it('approval and shell ask item/commandExecution/requestApproval; a declined command does not run', async () => {
    const asked: string[] = [];
    const c = codex(baseEnv(), (method, params) => {
      asked.push(`${method} ${String(params.command)}`);
      return { decision: 'decline' };
    });
    await c.init();
    const threadId = ((await c.request('thread/start', { cwd: dir, approvalPolicy: 'on-request', sandbox: 'read-only' })).thread as { id: string }).id;
    await c.turn(threadId, 'shell');
    expect(asked).toEqual(['item/commandExecution/requestApproval touch shell-ran']);
    expect(existsSync(join(dir, 'shell-ran'))).toBe(false);
    expect(readObservations(record)[0]).toMatchObject({ nativeMode: 'read-only/on-request', shellRan: false });
  });

  it('remember / thread/resume / recall across processes; unknown threads are not found', async () => {
    const a = codex(baseEnv());
    await a.init();
    const threadId = ((await a.request('thread/start', { cwd: dir })).thread as { id: string }).id;
    await a.turn(threadId, 'remember banana');
    a.proc.stdin!.end();
    expect(await a.exited).toBe(0);

    const b = codex(baseEnv());
    await b.init();
    await expect(b.request('thread/resume', { threadId: 'thr_missing' })).rejects.toThrow(/thread not found/);
    await b.request('thread/resume', { threadId, cwd: dir, approvalPolicy: 'never', sandbox: 'workspace-write' });
    await b.turn(threadId, 'recall');
    expect(b.message()).toBe('remembered banana');
    expect(readObservations(record)[1]).toMatchObject({ resumedFrom: threadId, nativeMode: 'workspace-write/never' });
  });

  it('not-logged-in fails the turn unauthorized; danger-full-access is refused', async () => {
    const c = codex(baseEnv());
    await c.init();
    await expect(c.request('thread/start', { cwd: dir, sandbox: 'danger-full-access' })).rejects.toThrow(/never sent/);
    const threadId = ((await c.request('thread/start', { cwd: dir })).thread as { id: string }).id;
    const done = await c.turn(threadId, 'not-logged-in');
    expect(done.turn).toMatchObject({ status: 'failed', error: { codexErrorInfo: 'unauthorized' } });
  });

  it('crash exits with code 1 mid-turn and still records', async () => {
    const c = codex(baseEnv());
    await c.init();
    const threadId = ((await c.request('thread/start', { cwd: dir })).thread as { id: string }).id;
    await c.request('turn/start', { threadId, input: [{ type: 'text', text: 'crash', text_elements: [] }] });
    expect(await c.exited).toBe(1);
    expect(readObservations(record)[0]!.pid).toBe(c.proc.pid);
  });
});

const updates: SessionNotification[] = [];
const texts = (sessionId: string) =>
  updates.flatMap((u) => (u.sessionId === sessionId && u.update.sessionUpdate === 'agent_message_chunk' && u.update.content.type === 'text' ? [u.update.content.text] : []));
const allow = (): RequestPermissionResponse => ({ outcome: { outcome: 'selected', optionId: 'allow-once' } });

function acpInProcess(o: Partial<FakeAcpOptions> = {}, permission: (r: RequestPermissionRequest) => RequestPermissionResponse = allow): ClientConnection {
  const app = createFakeAcpAgent({
    crash: () => {
      throw new Error('crash');
    },
    ...o,
  });
  const conn = client({ name: 'test' })
    .onNotification(methods.client.session.update, ({ params }) => void updates.push(params))
    .onRequest(methods.client.session.requestPermission, ({ params }) => permission(params))
    .connect(app);
  conns.push(conn);
  return conn;
}

function acpBuilt(env: Record<string, string>, permission: (r: RequestPermissionRequest) => RequestPermissionResponse = allow): { conn: ClientConnection; proc: ChildProcess } {
  const spec = fakeAcpCommand();
  const proc = spawn(spec.file, spec.args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'] });
  children.push(proc);
  const conn = client({ name: 'test' })
    .onNotification(methods.client.session.update, ({ params }) => void updates.push(params))
    .onRequest(methods.client.session.requestPermission, ({ params }) => permission(params))
    .connect(ndJsonStream(Writable.toWeb(proc.stdin!), Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>));
  conns.push(conn);
  return { conn, proc };
}

const init = (conn: ClientConnection) =>
  conn.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
const prompt = (conn: ClientConnection, sessionId: string, text: string) =>
  conn.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] });

describe('fake ACP agent', () => {
  afterEach(() => {
    updates.length = 0;
  });

  it('initialize offers loadSession, session resume and http MCP; sessions offer default/acceptEdits/plan', async () => {
    const conn = acpInProcess();
    expect(await init(conn)).toMatchObject({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } },
      agentInfo: { name: 'fake-acp', version: '1.0.0' },
    });
    const r = await conn.agent.request(methods.agent.session.new, { cwd: dir, mcpServers: [] });
    expect(r.modes?.currentModeId).toBe('default');
    expect(r.modes?.availableModes.map((m) => m.id)).toEqual(['default', 'acceptEdits', 'plan']);
    await conn.agent.request(methods.agent.session.setMode, { sessionId: r.sessionId, modeId: 'plan' });
    await expect(conn.agent.request(methods.agent.session.setMode, { sessionId: r.sessionId, modeId: 'bypassPermissions' })).rejects.toThrow(/never sent/);
    await prompt(conn, r.sessionId, 'modes');
    expect(texts(r.sessionId).join('')).toBe('mode: plan');
  });

  it('approval asks for an execute tool (echo hello) with every option kind; reject fails it', async () => {
    const asked: RequestPermissionRequest[] = [];
    const conn = acpInProcess({}, (r) => {
      asked.push(r);
      return { outcome: { outcome: 'selected', optionId: 'reject-once' } };
    });
    await init(conn);
    const { sessionId } = await conn.agent.request(methods.agent.session.new, { cwd: dir, mcpServers: [] });
    expect((await prompt(conn, sessionId, 'approval')).stopReason).toBe('end_turn');
    expect(asked[0]?.toolCall).toMatchObject({ kind: 'execute', rawInput: { command: 'echo hello' } });
    expect(asked[0]?.options.map((x) => x.kind)).toEqual(['allow_once', 'allow_always', 'reject_once', 'reject_always']);
    expect(updates.map((u) => u.update)).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call_update', status: 'failed' }));
  });

  it('slow streams until session/cancel; not-logged-in fails the prompt with -32000', async () => {
    const conn = acpInProcess();
    await init(conn);
    const { sessionId } = await conn.agent.request(methods.agent.session.new, { cwd: dir, mcpServers: [] });
    const slow = prompt(conn, sessionId, 'slow');
    await new Promise((r) => setTimeout(r, 150));
    await conn.agent.notify(methods.agent.session.cancel, { sessionId });
    expect((await slow).stopReason).toBe('cancelled');
    expect(texts(sessionId).length).toBeGreaterThanOrEqual(2);
    await expect(prompt(conn, sessionId, 'not-logged-in')).rejects.toMatchObject({ code: -32000 });
  });

  it('built: records the run, calls the site tool over http MCP, and resumes across processes', async () => {
    const ac = new AbortController();
    const mcp = await startSiteMcpServer({ tools: [ECHO], call: echo, signal: ac.signal });
    try {
      const a = acpBuilt(baseEnv());
      await init(a.conn);
      const site: McpServer = { type: 'http', name: 'uncage_site', url: mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }] };
      const { sessionId } = await a.conn.agent.request(methods.agent.session.new, { cwd: dir, mcpServers: [site] });
      await a.conn.agent.request(methods.agent.session.setMode, { sessionId, modeId: 'acceptEdits' });
      const pre = skillsPreamble([{ name: 'my-skill', description: 'd', markdown: '# s' }]);
      await a.conn.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [
          { type: 'text', text: pre },
          { type: 'text', text: 'site-tool' },
        ],
      });
      expect(texts(sessionId).join('')).toBe('echo: hi');
      expect(readObservations(record)[0]).toMatchObject({ nativeMode: 'acceptEdits', skills: ['my-skill'], siteToolCalls: ['echo'], pid: a.proc.pid });
      await prompt(a.conn, sessionId, 'remember kiwi');
      a.proc.kill('SIGTERM');

      const b = acpBuilt(baseEnv());
      await init(b.conn);
      await b.conn.agent.request(methods.agent.session.resume, { sessionId, cwd: dir, mcpServers: [] });
      await prompt(b.conn, sessionId, 'recall');
      expect(texts(sessionId).at(-1)).toBe('remembered kiwi');
      expect(readObservations(record)[1]).toMatchObject({ resumedFrom: sessionId, pid: b.proc.pid });
      await expect(b.conn.agent.request(methods.agent.session.load, { sessionId: 'sess_missing', cwd: dir, mcpServers: [] })).rejects.toMatchObject({ code: -32002 });
    } finally {
      ac.abort();
      await mcp.close();
    }
  });
});

describe('recordingTarget', () => {
  afterEach(() => {
    updates.length = 0;
  });

  it('a probe-only backend process that exits after the run started records nothing; observed() returns the run process', async () => {
    let runPid: number | undefined;
    const rt: Runtime = {
      meta: { id: 'probe-race', displayName: 'Probe race', stateEnv: null, credentialEnv: [], requiredEnv: [], modelHosts: [] },
      probe: async () => ({ available: true, login: 'unknown' }),
      capabilities: async () => FAKE_CAPABILITIES,
      run: (input) =>
        (async function* (): AsyncGenerator<RuntimeEvent> {
          // Probe/capabilities handshakes (initialize, then kill) that end while the run is under way.
          const p1 = codex(input.exec.env);
          await p1.init();
          p1.proc.kill('SIGTERM');
          await p1.exited;
          const p2 = acpBuilt(input.exec.env);
          await init(p2.conn);
          const p2exit = new Promise((r) => p2.proc.once('exit', r));
          p2.proc.kill('SIGTERM');
          await p2exit;
          const c = codex(input.exec.env);
          await c.init();
          const threadId = ((await c.request('thread/start', { cwd: dir, sandbox: 'read-only', approvalPolicy: 'on-request' })).thread as { id: string }).id;
          await c.turn(threadId, 'simple');
          runPid = c.proc.pid;
          c.proc.stdin!.end();
          await c.exited;
          yield { type: 'run.ended', outcome: 'completed' };
        })(),
    };
    const target = recordingTarget(rt);
    const input = contractInput({ prompt: 'simple', dir });
    await collect(target.runtime.run(input, contractContext()));
    expect(readObservations(contractRecordFile(dir)).map((o) => o.pid)).toEqual([runPid]);
    expect((await target.observed(input.runId)).pid).toBe(runPid);
  });
});
