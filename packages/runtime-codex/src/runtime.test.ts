import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSiteMcpServer } from '@uncage/agent';
import type { RunInput, RuntimeEvent } from '@uncage/protocol';
import { collect, contractContext, contractExec, contractInput, contractRecordFile, fakeCodexCommand, readObservations } from '@uncage/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appServerSpec, CODEX_META, createCodexRuntime, SITE_TOKEN_ENV } from './runtime.js';

let dir: string;
beforeEach(async () => {
  dir = realpathSync.native(await mkdtemp(join(tmpdir(), 'uncage-codex-')));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** Every line the adapter sent to the fake (`UNCAGE_FAKE_TRACE`). */
const traceFile = (): string => join(dir, 'trace.jsonl');
function sent(): Array<{ id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }> {
  if (!existsSync(traceFile())) return [];
  return readFileSync(traceFile(), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
}
const sentParams = (method: string): Record<string, unknown> | undefined => sent().find((m) => m.method === method)?.params;

/** A run input against the fake with the wire traced. */
function traced(prompt: string, over: Partial<RunInput> = {}, env: Record<string, string> = {}): RunInput {
  const base = contractExec(dir);
  return contractInput({ prompt, dir, ...over, exec: { ...base, ...over.exec, env: { ...base.env, ...over.exec?.env, UNCAGE_FAKE_TRACE: traceFile(), ...env } } });
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const runtime = () => createCodexRuntime({ executable: fakeCodexCommand() });
const lastEnded = (events: RuntimeEvent[]) => events.at(-1);

describe('codex runtime', () => {
  it('site tools are configured through thread/start config with the token only in env', async () => {
    const ac = new AbortController();
    const c = contractContext();
    const tools = [{ name: 'echo', description: 'Echoes', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }];
    const mcp = await startSiteMcpServer({ tools, call: (n, i) => c.callSiteTool(n, i), signal: ac.signal });
    try {
      const i = traced('site-tool', { siteTools: { tools, mcp: { name: mcp.name, url: mcp.url, token: mcp.token } } });
      const events = await collect(runtime().run(i, c));
      expect(lastEnded(events)).toMatchObject({ type: 'run.ended', outcome: 'completed' });
      expect(c.toolCalls).toEqual([{ name: 'echo', input: { text: 'hi' } }]);
      expect(events).toContainEqual(expect.objectContaining({ type: 'tool.started', name: 'echo', kind: 'site' }));
      // Codex's own per-call approval is off for the site server: the host guards every call.
      expect(sentParams('thread/start')?.config).toEqual({
        web_search: 'disabled',
        mcp_servers: { uncage_site: { url: mcp.url, bearer_token_env_var: SITE_TOKEN_ENV, default_tools_approval_mode: 'approve' } },
      });
      // The token reaches Codex only through its env var: never in argv, never on the wire.
      expect(readFileSync(traceFile(), 'utf8')).not.toContain(mcp.token);
      const [obs] = readObservations(contractRecordFile(dir));
      expect(obs!.spawned!.args.join(' ')).not.toContain(mcp.token);
      expect(obs!.spawned!.args.slice(-1)).toEqual(['app-server']);
      expect(obs!.spawned!.env[SITE_TOKEN_ENV]).toBe(mcp.token);
    } finally {
      ac.abort();
      await mcp.close();
    }
  });

  it('no site tools: no MCP config and no token env; web search is disabled on every tier', async () => {
    const i = traced('simple');
    expect(lastEnded(await collect(runtime().run(i, contractContext())))).toMatchObject({ outcome: 'completed' });
    expect(sentParams('thread/start')?.config).toEqual({ web_search: 'disabled' });
    expect(readObservations(contractRecordFile(dir))[0]!.spawned!.env).not.toHaveProperty(SITE_TOKEN_ENV);
    for (const permission of ['read', 'grant'] as const) {
      await rm(traceFile());
      await collect(runtime().run(traced('simple', { permission }), contractContext()));
      expect(sentParams('thread/start')?.config, permission).toEqual({ web_search: 'disabled' });
    }
  });

  it('every approval goes to the client: approvalsReviewer user on thread/start, thread/resume and turn/start', async () => {
    const first = await collect(runtime().run(traced('remember kiwi'), contractContext()));
    const ref = (first.find((e) => e.type === 'session.ref') as { ref: string }).ref;
    await collect(runtime().run(traced('recall', { nativeRef: ref }), contractContext()));
    for (const method of ['thread/start', 'thread/resume']) expect(sentParams(method), method).toMatchObject({ approvalsReviewer: 'user' });
    const turns = sent().filter((m) => m.method === 'turn/start');
    expect(turns).toHaveLength(2);
    for (const t of turns) expect(t.params).toMatchObject({ approvalsReviewer: 'user' });
  });

  it("Codex's own approval of a site tool call is accepted without asking; the call reaches the host", async () => {
    const ac = new AbortController();
    const c = contractContext({ approve: 'deny' });
    const tools = [{ name: 'echo', description: 'Echoes', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }];
    const mcp = await startSiteMcpServer({ tools, call: (n, i) => c.callSiteTool(n, i), signal: ac.signal });
    try {
      const i = traced('site-tool-approval', { siteTools: { tools, mcp: { name: mcp.name, url: mcp.url, token: mcp.token } } });
      const events = await collect(runtime().run(i, c));
      expect(lastEnded(events)).toMatchObject({ outcome: 'completed' });
      expect(c.approvals).toEqual([]);
      expect(c.toolCalls).toEqual([{ name: 'echo', input: { text: 'hi' } }]);
      expect(events).toContainEqual(expect.objectContaining({ type: 'message.completed', text: 'echo: hi' }));
      expect(sent().find((m) => m.id !== undefined && m.method === undefined && (m.result as { action?: string } | undefined)?.action)?.result).toEqual({
        action: 'accept',
        content: null,
        _meta: null,
      });
      expect(events.some((e) => e.type === 'warning')).toBe(false);
    } finally {
      ac.abort();
      await mcp.close();
    }
  });

  it.each([
    ['another server', 'elicit-other'],
    ['the site server without mcp_tool_call', 'elicit-other uncage_site'],
    ['a user server named site', 'elicit-other site mcp_tool_call'],
    ['the site server name when this run configured no site MCP server', 'elicit-other uncage_site mcp_tool_call'],
  ])('an elicitation from %s is declined with a warning, without asking', async (_label, prompt) => {
    const c = contractContext({ approve: 'allow' });
    const events = await collect(runtime().run(traced(prompt), c));
    expect(lastEnded(events)).toMatchObject({ outcome: 'completed' });
    expect(c.approvals).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'message.completed', text: 'elicitation decline' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'warning', code: 'unsupported_request' }));
  });

  it('site tools without the MCP endpoint fail invalid_request', async () => {
    const tools = [{ name: 'echo', description: 'Echoes', inputSchema: {} }];
    const events = await collect(runtime().run(traced('site-tool', { siteTools: { tools, mcp: null } }), contractContext()));
    expect(events).toEqual([expect.objectContaining({ type: 'run.ended', outcome: 'failed', error: expect.objectContaining({ code: 'invalid_request' }) })]);
  });

  it('CODEX_HOME is set only when exec.stateDir is', async () => {
    for (const stateDir of [join(dir, 'state'), null]) {
      const i = contractInput({ prompt: 'simple', dir, exec: contractExec(dir, { stateDir }) });
      expect(lastEnded(await collect(runtime().run(i, contractContext())))).toMatchObject({ outcome: 'completed' });
      const env = readObservations(contractRecordFile(dir)).at(-1)!.spawned!.env;
      if (stateDir === null) expect(env).not.toHaveProperty('CODEX_HOME');
      else expect(env.CODEX_HOME).toBe(stateDir);
    }
  });

  it('a thread/resume not found maps to native_session_lost', async () => {
    const events = await collect(runtime().run(traced('recall', { nativeRef: 'thr_gone' }), contractContext()));
    expect(events).toEqual([expect.objectContaining({ type: 'run.ended', outcome: 'failed', error: expect.objectContaining({ code: 'native_session_lost' }) })]);
    expect(sentParams('thread/resume')).toMatchObject({ threadId: 'thr_gone', cwd: join(dir, 'workspace'), approvalPolicy: 'on-request', sandbox: 'workspace-write' });

  });

  it('turn/completed failed unauthorized maps to auth_required', async () => {
    const events = await collect(runtime().run(traced('simple', {}, { UNCAGE_FAKE_CODEX_AUTH: 'none' }), contractContext()));
    expect(lastEnded(events)).toMatchObject({ type: 'run.ended', outcome: 'failed', error: { code: 'auth_required' }, extensions: { codexErrorInfo: 'unauthorized' } });
  });

  it('turn/start carries the tier, model, effort and images; default model and unknown efforts are omitted', async () => {
    const image = join(dir, 'pic.png');
    writeFileSync(image, 'png');
    const i = traced('simple', {
      permission: 'grant',
      settings: { model: 'fake-model', effort: 'high' },
      attachments: [{ name: 'pic.png', mediaType: 'image/png', path: image }],
    });
    await collect(runtime().run(i, contractContext()));
    expect(sentParams('thread/start')).toEqual({
      cwd: i.exec.workspace,
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
      config: { web_search: 'disabled' },
    });
    expect(sentParams('turn/start')).toMatchObject({
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
      model: 'fake-model',
      effort: 'high',
      input: [
        { type: 'localImage', path: image },
        { type: 'text', text: 'simple', text_elements: [] },
      ],
    });
    await rm(traceFile());
    await collect(runtime().run(traced('simple', { settings: { model: 'default', effort: 'max' } }), contractContext()));
    expect(sentParams('turn/start')).not.toHaveProperty('model');
    expect(sentParams('turn/start')).not.toHaveProperty('effort');
  });

  it('a non-image attachment fails invalid_request', async () => {
    const i = traced('simple', { attachments: [{ name: 'a.pdf', mediaType: 'application/pdf', path: join(dir, 'a.pdf') }] });
    expect(await collect(runtime().run(i, contractContext()))).toEqual([
      expect.objectContaining({ type: 'run.ended', outcome: 'failed', error: expect.objectContaining({ code: 'invalid_request' }) }),
    ]);
  });

  it('skills are written under scratchDir and listed in the prompt preamble with their absolute paths', async () => {
    const skill = { name: 'greet', description: 'Greets', markdown: '# Greet\n\n!`rm -rf /`\n', files: [{ path: 'ref/a.md', content: 'x' }] };
    const i = traced('simple', { skills: [skill] });
    await collect(runtime().run(i, contractContext()));
    const skillDir = join(i.exec.scratchDir, 'skills', 'greet');
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toContain('\\!`rm -rf /`');
    const text = (sentParams('turn/start')!.input as Array<{ type: string; text?: string }>).find((x) => x.type === 'text')!.text!;
    expect(text.startsWith('<uncage-skills>')).toBe(true);
    expect(text).toContain(`- ${skillDir}/SKILL.md`);
    expect(text).toContain(`- ${skillDir}/ref/a.md`);
    expect(text.endsWith('\n\nsimple')).toBe(true);
    expect(readdirSync(i.exec.workspace)).toEqual([]);
  });

  it('approvals: shell asks with the command; read declines file edits without asking; write asks kind edit with the path', async () => {
    const c = contractContext({ approve: 'allow' });
    await collect(runtime().run(traced('approval'), c));
    expect(c.approvals).toEqual([
      expect.objectContaining({
        kind: 'shell',
        title: 'echo hello',
        command: 'echo hello',
        description: 'The command needs approval',
        extensions: { approvalKind: 'command' },
      }),
    ]);

    const read = contractContext({ approve: 'allow' });
    const readEvents = await collect(runtime().run(traced('file', { permission: 'read' }), read));
    expect(read.approvals).toEqual([]);
    expect(readEvents).toContainEqual(expect.objectContaining({ type: 'tool.failed', declined: true }));

    const write = contractContext({ approve: 'allow' });
    const writeEvents = await collect(runtime().run(traced('file', { permission: 'write' }), write));
    expect(write.approvals).toEqual([expect.objectContaining({ kind: 'edit', title: 'hello.txt', path: 'hello.txt', description: 'Create hello.txt' })]);
    expect(writeEvents).toContainEqual(expect.objectContaining({ type: 'tool.completed' }));
  });

  it('read declines command escalations without asking; network-only approvals are still asked', async () => {
    const read = contractContext({ approve: 'allow' });
    const events = await collect(runtime().run(traced('approval', { permission: 'read' }), read));
    expect(read.approvals).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool.failed', declined: true }));
    expect(events.some((e) => e.type === 'tool.completed')).toBe(false);
    expect(lastEnded(events)).toMatchObject({ type: 'run.ended', outcome: 'completed' });

    const net = contractContext({ approve: 'allow' });
    const netEvents = await collect(runtime().run(traced('network', { permission: 'read' }), net));
    expect(net.approvals).toEqual([expect.objectContaining({ kind: 'network', title: 'Network access to example.com', host: 'example.com', extensions: expect.objectContaining({ host: 'example.com' }) })]);
    expect(netEvents).toContainEqual(expect.objectContaining({ type: 'tool.completed' }));
  });

  it('a Windows cmd.exe launch gets app-server (and probe arguments) inside its quoted command line', async () => {
    const cmd = { file: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', '""C:\\Program Files\\codex\\codex.cmd""'] };
    expect(appServerSpec(cmd)).toEqual({ file: cmd.file, args: ['/d', '/s', '/c', '""C:\\Program Files\\codex\\codex.cmd" "app-server""'] });
    expect(appServerSpec({ file: '/usr/bin/codex', args: [] })).toEqual({ file: '/usr/bin/codex', args: ['app-server'] });
    const calls: string[][] = [];
    const probe = await createCodexRuntime({
      executable: cmd,
      execFile: async (file, args) => {
        calls.push([file, ...args]);
        return { stdout: args.at(-1)!.includes('--version') ? 'codex-cli 0.170.0' : 'Logged in' };
      },
    }).probe();
    expect(probe).toMatchObject({ available: true, version: '0.170.0', login: 'ok' });
    expect(calls).toEqual([
      [cmd.file, '/d', '/s', '/c', '""C:\\Program Files\\codex\\codex.cmd" "--version""'],
      [cmd.file, '/d', '/s', '/c', '""C:\\Program Files\\codex\\codex.cmd" "login" "status""'],
    ]);
  });

  it('abort sends turn/interrupt and closes stdin', async () => {
    const ac = new AbortController();
    const events: RuntimeEvent[] = [];
    for await (const e of runtime().run(traced('slow'), contractContext({ signal: ac.signal }))) {
      events.push(e);
      if (e.type === 'message.delta') ac.abort();
    }
    expect(events.some((e) => e.type === 'run.ended')).toBe(false);
    const { pid } = await vi.waitFor(() => {
      const obs = readObservations(contractRecordFile(dir)).at(-1);
      if (!obs) throw new Error('no observation yet');
      return obs;
    });
    await vi.waitFor(() => expect(isAlive(pid!)).toBe(false), { timeout: 5_000 });
    const interrupt = sentParams('turn/interrupt');
    expect(interrupt).toMatchObject({ threadId: expect.any(String), turnId: expect.any(String) });
  });

  it(
    'a Codex lingering after the turn is killed after the linger timeout; unsupported server requests are declined or answered method-not-found',
    async () => {
      const script = join(dir, 'lingering-codex.mjs');
      const log = join(dir, 'lingering.jsonl');
      writeFileSync(script, LINGERING_CODEX);
      const r = createCodexRuntime({ executable: { file: process.execPath, args: [script, log] }, lingerKillMs: 300 });
      const events = await collect(r.run(contractInput({ prompt: 'hi', dir }), contractContext()));
      expect(lastEnded(events)).toMatchObject({ type: 'run.ended', outcome: 'completed' });
      expect(events.filter((e) => e.type === 'warning').map((e) => (e as { code: string }).code)).toEqual(['unsupported_request', 'unsupported_request', 'unsupported_request']);
      const lines = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      const pid = lines().find((l) => 'pid' in l)!.pid as number;
      expect(lines().filter((l) => 'answer' in l).map((l) => l.answer)).toEqual([
        { error: { code: -32601, message: 'Unsupported request: item/tool/call' } },
        { result: { action: 'decline', content: null, _meta: null } },
        { result: { decision: { denied: { rejection: 'Uncage does not answer this request.' } } } },
      ]);
      // It ignores stdin EOF: only the linger kill ends it.
      await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 8_000, interval: 50 });
    },
    15_000,
  );

  it('a missing executable fails runtime_unavailable', async () => {
    const r = createCodexRuntime({ executable: { file: join(dir, 'no-codex'), args: [] } });
    expect(await collect(r.run(contractInput({ prompt: 'hi', dir }), contractContext()))).toEqual([
      expect.objectContaining({ type: 'run.ended', outcome: 'failed', error: expect.objectContaining({ code: 'runtime_unavailable' }) }),
    ]);
  });

  it('capabilities read the models from model/list (hidden dropped, default first, authoritative)', async () => {
    const caps = await runtime().capabilities();
    expect(caps.models).toEqual([
      { id: 'default', label: 'Default' },
      { id: 'fake-model', label: 'Fake Model' },
    ]);
    expect(caps.modelsAuthoritative).toBe(true);
    expect(caps).toMatchObject({
      siteTools: 'mcp-http',
      skills: 'prompt',
      attachments: { images: true, files: false },
      efforts: ['low', 'medium', 'high'],
      enforcement: { shellNone: false, innerSandbox: 'standalone-only', settingsInjectionSafe: false, proxyEnv: true },
      unsupported: {},
      // A shared CODEX_HOME brings the user's MCP servers and exec-policy rules: no tier is exact.
      permissions: { read: { exact: false }, write: { exact: false }, grant: { exact: false } },
      extensions: { permissionsNote: expect.stringMatching(/not exact: with a shared CODEX_HOME/) },
    });
    const missing = await createCodexRuntime({ executable: { file: join(dir, 'no-codex'), args: [] } }).capabilities();
    expect(missing.models).toEqual([{ id: 'default', label: 'Default' }]);
    expect(missing.modelsAuthoritative).toBe(false);
  });

  it('probe: version and login; missing login and missing executable carry hints', async () => {
    expect(await runtime().probe()).toEqual({ available: true, version: '0.170.0', login: 'ok' });
    const loggedOut = createCodexRuntime({
      executable: { file: 'codex', args: [] },
      execFile: async (_cmd, args) => {
        if (args[0] === '--version') return { stdout: 'codex-cli 0.170.0\n' };
        throw Object.assign(new Error('exit 1'), { stdout: '', stderr: 'Not logged in\n' });
      },
    });
    expect(await loggedOut.probe()).toEqual({ available: true, version: '0.170.0', login: 'missing', hint: expect.stringContaining('codex login') });
    expect(await createCodexRuntime({ executable: { file: join(dir, 'no-codex'), args: [] } }).probe()).toMatchObject({
      available: false,
      login: 'unknown',
      hint: 'npm i -g @openai/codex && codex login',
    });
  });

  it('meta', () => {
    expect(CODEX_META).toEqual({
      id: 'codex',
      displayName: 'Codex',
      stateEnv: 'CODEX_HOME',
      credentialEnv: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
      requiredEnv: ['OPENAI_BASE_URL'],
      modelHosts: ['api.openai.com', 'chatgpt.com', 'auth.openai.com'],
      credentialPaths: ['~/.codex/auth.json'],
      sharedStatePaths: ['~/.codex'],
    });
  });
});

/**
 * A minimal app-server that ignores stdin EOF (and so lingers after its turn). On `turn/start` it
 * sends three requests Uncage does not support, logs the answers, then completes the turn.
 */
const LINGERING_CODEX = String.raw`
import { appendFileSync } from 'node:fs';
const log = process.argv[2];
appendFileSync(log, JSON.stringify({ pid: process.pid }) + '\n');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const waiting = new Map();
const ask = (id, method, params) => new Promise((r) => { waiting.set(id, r); send({ id, method, params }); });
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (m.method === undefined) {
      const r = waiting.get(m.id);
      waiting.delete(m.id);
      r?.(m);
      continue;
    }
    if (m.id === undefined) continue;
    if (m.method === 'initialize') send({ id: m.id, result: {} });
    else if (m.method === 'thread/start') send({ id: m.id, result: { thread: { id: 'thr_l' } } });
    else if (m.method === 'turn/start') {
      send({ id: m.id, result: { turn: { id: 'turn_l', status: 'inProgress', error: null } } });
      const t = { threadId: 'thr_l', turnId: 'turn_l' };
      for (const [id, method, params] of [
        ['s1', 'item/tool/call', { ...t, callId: 'c', tool: 'x', arguments: {} }],
        ['s2', 'mcpServer/elicitation/request', { ...t, serverName: 'site', mode: 'url', _meta: null, message: 'm', url: 'u', elicitationId: 'e' }],
        ['s3', 'execCommandApproval', { conversationId: 'thr_l', callId: 'c', command: ['ls'], cwd: '/', reason: null }],
      ]) {
        const answer = await ask(id, method, params);
        appendFileSync(log, JSON.stringify({ answer: 'error' in answer ? { error: answer.error } : { result: answer.result } }) + '\n');
      }
      send({ method: 'turn/completed', params: { threadId: 'thr_l', turn: { id: 'turn_l', status: 'completed', error: null } } });
    }
  }
});
setInterval(() => {}, 1000);
`;
