import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSiteMcpServer } from '@uncage/agent';
import type { RunInput, RunPermission, RuntimeEvent } from '@uncage/protocol';
import { collect, contractContext, contractExec, contractInput, contractRecordFile, fakeAcpCommand, readObservations, recordingTarget, runtimeContract } from '@uncage/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bridgePath, SITE_TOKEN_ENV } from './bridge.js';
import { CLAUDE_ACP_SESSION_META } from './presets.js';
import { acpRuntimeFromPreset, createAcpRuntime, isSessionNotFound, type AcpRuntimeOptions } from './runtime.js';

// The scripted ACP agent (testkit's fake, on the official SDK) plays the contract scenarios, one
// real process per run. The custom env is declared as env additions (ledger X6).
runtimeContract('acp (scripted agent)', async () =>
  recordingTarget(createAcpRuntime({ id: 'acp-fake', displayName: 'Fake ACP', command: fakeAcpCommand(), env: { FAKE_ACP_EXTRA: '1' } }), {
    envAdditions: ['FAKE_ACP_EXTRA'],
    unavailable: () => createAcpRuntime({ id: 'acp-fake', displayName: 'Fake ACP', command: { file: '/nonexistent/uncage-acp', args: [] } }),
  }),
);

let dir: string;
beforeEach(async () => {
  dir = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-acp-')));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** Every message the adapter sent to the fake (`UNCAGE_FAKE_TRACE`). */
const traceFile = (): string => join(dir, 'trace.jsonl');
type Sent = { id?: unknown; method?: string; params?: Record<string, unknown> };
function sent(): Sent[] {
  if (!existsSync(traceFile())) return [];
  return readFileSync(traceFile(), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Sent);
}
const sentParams = (method: string): Array<Record<string, unknown>> => sent().flatMap((m) => (m.method === method && m.params ? [m.params] : []));

/** A run input against the fake, with the wire traced and the fake's env knobs in `exec.env`. */
function traced(prompt: string, over: Partial<RunInput> = {}, knobs: Record<string, string> = {}): RunInput {
  const base = contractExec(dir);
  return contractInput({ prompt, dir, ...over, exec: { ...base, ...over.exec, env: { ...base.env, ...over.exec?.env, UNCAGE_FAKE_TRACE: traceFile(), ...knobs } } });
}

const runtime = (over: Partial<AcpRuntimeOptions> = {}) => createAcpRuntime({ id: 'acp-fake', displayName: 'Fake ACP', command: fakeAcpCommand(), ...over });
const last = (events: RuntimeEvent[]) => events.at(-1);
const observations = () => readObservations(contractRecordFile(dir));

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const ECHO_TOOL = { name: 'echo', description: 'Echoes', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } };

describe('acp runtime', () => {
  it('tier table against agents with and without plan/acceptEdits modes', async () => {
    const cases: Array<{ modes: string | undefined; expected: Record<RunPermission, string | null>; exact: Record<RunPermission, boolean> }> = [
      // A custom agent's own rules are not pinned: never exact (the claude preset test covers exact).
      { modes: undefined, expected: { read: 'plan', write: 'acceptEdits', grant: 'acceptEdits' }, exact: { read: false, write: false, grant: false } },
      { modes: 'default', expected: { read: 'default', write: 'default', grant: 'default' }, exact: { read: false, write: false, grant: false } },
      { modes: '', expected: { read: null, write: null, grant: null }, exact: { read: false, write: false, grant: false } },
    ];
    for (const c of cases) {
      const r = runtime();
      // Before any session the agent's modes are unknown: the preferred modes, not exact.
      expect((await r.capabilities()).permissions).toEqual({
        read: { native: 'plan', exact: false },
        write: { native: 'acceptEdits', exact: false },
        grant: { native: 'acceptEdits', exact: false },
      });
      for (const permission of ['read', 'write', 'grant'] as const) {
        const before = observations().length;
        const events = await collect(r.run(traced('simple', { permission }, c.modes === undefined ? {} : { UNCAGE_FAKE_ACP_MODES: c.modes }), contractContext()));
        expect(last(events)).toMatchObject({ type: 'run.ended', outcome: 'completed' });
        await vi.waitFor(() => expect(observations().length).toBe(before + 1));
        expect(observations().at(-1)!.nativeMode, `${c.modes ?? 'all'} / ${permission}`).toBe(c.expected[permission]);
      }
      // After a session the capabilities report the modes the agent offered.
      const perms = (await r.capabilities()).permissions;
      for (const p of ['read', 'write', 'grant'] as const) expect(perms[p]).toEqual({ native: c.expected[p] ?? 'default', exact: c.exact[p] });
    }

    // read refuses edits and commands without asking; write allows edits without asking and asks for commands.
    const read = contractContext();
    const denied = await collect(runtime().run(traced('approval', { permission: 'read' }), read));
    expect(read.approvals).toEqual([]);
    expect(denied).toContainEqual(expect.objectContaining({ type: 'tool.failed', toolId: 'call_ap', declined: true }));
    expect(last(denied)).toMatchObject({ outcome: 'completed' });
    const readEdit = contractContext();
    await collect(runtime().run(traced('edit', { permission: 'read' }), readEdit));
    expect(readEdit.approvals).toEqual([]);
    expect(existsSync(join(dir, 'workspace', 'hello.txt'))).toBe(false);

    // In acceptEdits an edit request is one the agent escalated itself: the host is asked.
    const escalated = contractContext();
    await collect(runtime().run(traced('edit', { permission: 'write' }), escalated));
    expect(escalated.approvals).toEqual([expect.objectContaining({ toolId: 'call_edit', kind: 'edit', path: join(dir, 'workspace', 'hello.txt') })]);
    // In `default` (no acceptEdits offered) an in-workspace edit is allowed without asking.
    const write = contractContext();
    const edited = await collect(runtime().run(traced('edit', { permission: 'write' }, { UNCAGE_FAKE_ACP_MODES: 'default,plan' }), write));
    expect(write.approvals).toEqual([]);
    expect(edited).toContainEqual(expect.objectContaining({ type: 'tool.started', toolId: 'call_edit', kind: 'edit' }));
    expect(edited).toContainEqual(expect.objectContaining({ type: 'tool.completed', toolId: 'call_edit' }));
    const writeShell = contractContext();
    await collect(runtime().run(traced('approval', { permission: 'grant' }), writeShell));
    expect(writeShell.approvals).toEqual([expect.objectContaining({ toolId: 'call_ap', kind: 'shell', title: 'echo hello', command: 'echo hello' })]);
    // Only "once" options are ever selected.
    const answers = sent().filter((m) => m.method === undefined && (m as { result?: { outcome?: { optionId?: string } } }).result?.outcome?.optionId);
    for (const a of answers) expect((a as { result: { outcome: { optionId: string } } }).result.outcome.optionId).toMatch(/-once$/);
    expect(answers.length).toBeGreaterThan(0);
  });

  it('a looser mode that cannot be switched fails policy_denied', async () => {
    // set_mode fails while the session sits in bypassPermissions.
    const failed = await collect(
      runtime().run(
        traced('simple', {}, { UNCAGE_FAKE_ACP_MODES: 'default,acceptEdits,bypassPermissions', UNCAGE_FAKE_ACP_CURRENT_MODE: 'bypassPermissions', UNCAGE_FAKE_ACP_SET_MODE: 'fail' }),
        contractContext(),
      ),
    );
    expect(last(failed)).toMatchObject({ type: 'run.ended', outcome: 'failed', error: { code: 'policy_denied' } });
    // No mode to switch to at all.
    const stuck = await collect(runtime().run(traced('simple', {}, { UNCAGE_FAKE_ACP_MODES: 'bypassPermissions' }), contractContext()));
    expect(last(stuck)).toMatchObject({ type: 'run.ended', outcome: 'failed', error: { code: 'policy_denied' } });
    // A stricter current mode that cannot be switched only warns.
    const stricter = await collect(
      runtime().run(traced('simple', {}, { UNCAGE_FAKE_ACP_MODES: 'plan,acceptEdits', UNCAGE_FAKE_ACP_SET_MODE: 'fail' }), contractContext()),
    );
    expect(stricter).toContainEqual(expect.objectContaining({ type: 'warning', code: 'acp_set_mode_failed' }));
    expect(last(stricter)).toMatchObject({ outcome: 'completed' });
    // bypassPermissions is never requested.
    expect(sentParams('session/set_mode').map((p) => p.modeId)).not.toContain('bypassPermissions');
  });

  it('an agent without http MCP gets the site endpoint through the stdio bridge', async () => {
    const ac = new AbortController();
    const c = contractContext();
    const mcp = await startSiteMcpServer({ tools: [ECHO_TOOL], call: (n, i) => c.callSiteTool(n, i), signal: ac.signal });
    try {
      const i = traced('site-tool', { siteTools: { tools: [ECHO_TOOL], mcp: { name: mcp.name, url: mcp.url, token: mcp.token } } }, { UNCAGE_FAKE_ACP_CAPS: '{"loadSession":true}' });
      const events = await collect(runtime().run(i, c));
      expect(last(events)).toMatchObject({ type: 'run.ended', outcome: 'completed' });
      expect(c.toolCalls).toEqual([{ name: 'echo', input: { text: 'hi' } }]);
      // The agent's own permission request for the site tool is allowed without asking: the host guards the call.
      expect(c.approvals).toEqual([]);
      expect(events).toContainEqual(expect.objectContaining({ type: 'tool.started', name: 'echo', kind: 'site' }));
      const [session] = sentParams('session/new');
      // The token travels in the bridge's env, never in argv.
      expect(session!.mcpServers).toEqual([{ name: 'uncage_site', command: process.execPath, args: [bridgePath, mcp.url], env: [{ name: SITE_TOKEN_ENV, value: mcp.token }] }]);
      const [obs] = observations();
      expect(obs!.spawned!.args.join(' ')).not.toContain(mcp.token);
      expect(obs!.spawned!.env[SITE_TOKEN_ENV]).toBeUndefined();
      expect(obs!.siteToolCalls).toEqual(['echo']);

      // An agent with http MCP gets the endpoint directly, the token in a header.
      await collect(runtime().run(traced('site-tool', { siteTools: { tools: [ECHO_TOOL], mcp: { name: mcp.name, url: mcp.url, token: mcp.token } } }), contractContext()));
      expect(sentParams('session/new')[1]!.mcpServers).toEqual([
        { type: 'http', name: 'uncage_site', url: mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }] },
      ]);
    } finally {
      ac.abort();
      await mcp.close();
    }
  });

  it('a resume error maps to native_session_lost', async () => {
    for (const caps of ['{"sessionCapabilities":{"resume":{}}}', '{"loadSession":true}']) {
      const events = await collect(runtime().run(traced('recall', { nativeRef: 'sess_missing' }, { UNCAGE_FAKE_ACP_CAPS: caps }), contractContext()));
      expect(events).toEqual([expect.objectContaining({ type: 'run.ended', outcome: 'failed', error: expect.objectContaining({ code: 'native_session_lost' }) })]);
    }
    const unsupported = await collect(runtime().run(traced('recall', { nativeRef: 'sess_x' }, { UNCAGE_FAKE_ACP_CAPS: '{}' }), contractContext()));
    expect(last(unsupported)).toMatchObject({ outcome: 'failed', error: { code: 'native_session_lost' } });
    expect(sent().map((m) => m.method)).toEqual(expect.arrayContaining(['session/resume', 'session/load']));

    // session/load replays the conversation: the replay is not reported as this run's message.
    const first = await collect(runtime().run(traced('remember banana', {}, { UNCAGE_FAKE_ACP_CAPS: '{"loadSession":true}' }), contractContext()));
    const ref = (first.find((e) => e.type === 'session.ref') as { ref: string }).ref;
    const second = await collect(runtime().run(traced('recall', { nativeRef: ref }, { UNCAGE_FAKE_ACP_CAPS: '{"loadSession":true}' }), contractContext()));
    expect(second.filter((e) => e.type === 'message.completed').map((e) => (e as { text: string }).text)).toEqual(['remembered banana']);
  });

  it('a resume or load that fails for another reason, or times out, is runtime_error (the ref is kept)', async () => {
    for (const caps of ['{"sessionCapabilities":{"resume":{}}}', '{"loadSession":true}']) {
      const events = await collect(runtime().run(traced('recall', { nativeRef: 'sess_x' }, { UNCAGE_FAKE_ACP_CAPS: caps, UNCAGE_FAKE_ACP_RESUME: 'fail' }), contractContext()));
      expect(last(events)).toMatchObject({ type: 'run.ended', outcome: 'failed', error: { code: 'runtime_error', message: expect.stringMatching(/resume is broken/) } });
    }
    const started = Date.now();
    const hung = await collect(
      runtime({ requestTimeoutMs: 300 }).run(traced('recall', { nativeRef: 'sess_x' }, { UNCAGE_FAKE_ACP_CAPS: '{"sessionCapabilities":{"resume":{}}}', UNCAGE_FAKE_ACP_RESUME: 'hang' }), contractContext()),
    );
    expect(last(hung)).toMatchObject({ type: 'run.ended', outcome: 'failed', error: { code: 'runtime_error', message: expect.stringMatching(/timed out/) } });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('isSessionNotFound: the resource-not-found code or a not-found message only', () => {
    expect(isSessionNotFound(Object.assign(new Error('Resource not found'), { code: -32002 }))).toBe(true);
    expect(isSessionNotFound(new Error('Session sess_1 not found'))).toBe(true);
    expect(isSessionNotFound(new Error('No such session: sess_1'))).toBe(true);
    expect(isSessionNotFound(new Error('session/resume timed out after 30000 ms'))).toBe(false);
    expect(isSessionNotFound(Object.assign(new Error('Internal error'), { code: -32603 }))).toBe(false);
    expect(isSessionNotFound(Object.assign(new Error('Invalid params'), { code: -32602 }))).toBe(false);
  });

  it('a permission request without an allow_once option is answered cancelled, with one acp_no_allow_once warning', async () => {
    const c = contractContext({ approve: 'allow' });
    const events = await collect(runtime().run(traced('no-allow-once'), c));
    expect(last(events)).toMatchObject({ type: 'run.ended', outcome: 'completed' });
    expect(events.filter((e) => e.type === 'warning')).toEqual([expect.objectContaining({ type: 'warning', code: 'acp_no_allow_once' })]);
    // Never asked: Uncage cannot answer it with a one-time allow.
    expect(c.approvals).toEqual([]);
    const answer = sent().find((m) => m.id !== undefined && m.method === undefined && JSON.stringify(m).includes('outcome'));
    expect(answer).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
    expect(events.flatMap((e) => (e.type === 'message.completed' ? [e.text] : []))).toContain('permission: cancelled');
  });

  it('read tier: a declined plan-mode exit ends completed with the plan as the answer (seen live with claude-agent-acp)', async () => {
    const c = contractContext({ approve: 'allow' });
    const events = await collect(runtime().run(traced('plan-exit', { permission: 'read' }, { UNCAGE_FAKE_ACP_MODES: 'default,plan,acceptEdits' }), c));
    expect(c.approvals).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool.failed', toolId: 'call_plan', declined: true }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'warning', code: 'acp_plan_exit_declined' }));
    const texts = events.flatMap((e) => (e.type === 'message.completed' ? [e.text] : []));
    expect(texts.at(-1)).toBe('# Plan\n1. Create a.txt containing hi.');
    expect(last(events)).toMatchObject({ type: 'run.ended', outcome: 'completed' });
    // Outside the read tier a cancelled turn is still the agent giving up.
    const w = await collect(runtime().run(traced('plan-exit', { permission: 'write' }, { UNCAGE_FAKE_ACP_MODES: 'default,plan,acceptEdits' }), contractContext({ approve: 'deny' })));
    expect(last(w)).toMatchObject({ type: 'run.ended', outcome: 'failed', error: { code: 'runtime_error' } });
  });

  it('the claude preset pins Claude Code\'s own rules through session _meta; only then are its tiers exact', async () => {
    const r = acpRuntimeFromPreset('claude', { command: fakeAcpCommand() });
    expect(await collect(r.run(traced('simple', { permission: 'read' }), contractContext()))).toContainEqual({ type: 'run.ended', outcome: 'completed' });
    expect(sentParams('session/new')[0]!._meta).toEqual(CLAUDE_ACP_SESSION_META);
    expect(CLAUDE_ACP_SESSION_META.claudeCode.options).toMatchObject({
      settingSources: [],
      // Seen live (Task 9): without these the user's claude.ai connectors and Claude Code's bundled skills reach the run.
      skills: [],
      settings: { disableClaudeAiConnectors: true, permissions: { ask: expect.arrayContaining(['Bash', 'Monitor', 'WebFetch', 'WebSearch']) } },
      allowDangerouslySkipPermissions: false,
      mcpServersDelivery: 'initialize',
    });
    const caps = await r.capabilities();
    expect(caps.permissions.read).toEqual({ native: 'plan', exact: true });
    expect(caps.extensions).toBeUndefined();
    // Resumes carry it too (the agent builds the session from them again).
    const ref = (await collect(r.run(traced('remember x'), contractContext()))).find((e) => e.type === 'session.ref') as { ref: string };
    await collect(r.run(traced('recall', { nativeRef: ref.ref }), contractContext()));
    expect(sentParams('session/resume')[0]!._meta).toEqual(CLAUDE_ACP_SESSION_META);
    // A custom agent gets no _meta and reports why it is not exact.
    const custom = runtime();
    await collect(custom.run(traced('simple'), contractContext()));
    expect(sentParams('session/new').at(-1)!._meta).toBeUndefined();
    expect((await custom.capabilities()).extensions).toMatchObject({ permissionsNote: expect.stringMatching(/not exact/) });
  });

  it('acp preset env cannot override proxy vars', async () => {
    // Operator / preset env (`o.env`) is applied on top of exec.env, except for what the run's
    // environment owns: PATH, HOME, the CA bundle and every case variant of every proxy variable.
    const hostile: Record<string, string> = { PATH: '/evil/bin', HOME: '/evil/home', NODE_EXTRA_CA_CERTS: '/evil/ca.pem', FAKE_OPERATOR_OK: '1' };
    for (const k of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']) hostile[k] = 'http://evil.invalid:1';
    const r = runtime({ env: hostile });
    const base = contractExec(dir);
    const env = { ...base.env, https_proxy: 'http://127.0.0.1:4000', HTTPS_PROXY: 'http://127.0.0.1:4000', NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem') };
    const before = observations().length;
    expect(last(await collect(r.run(contractInput({ prompt: 'simple', dir, exec: { ...base, env } }), contractContext())))).toMatchObject({ outcome: 'completed' });
    await vi.waitFor(() => expect(observations().length).toBe(before + 1));
    const seen = observations().at(-1)!.spawned!.env;
    expect(seen.PATH).toBe(base.env.PATH);
    expect(seen.HOME).toBe(dir);
    expect(seen.NODE_EXTRA_CA_CERTS).toBe(join(dir, 'ca.pem'));
    if (process.platform !== 'win32') expect(seen.https_proxy).toBe('http://127.0.0.1:4000');
    expect(seen.HTTPS_PROXY).toBe('http://127.0.0.1:4000');
    // A variant the run's environment does not set never comes from the operator either.
    for (const k of ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']) expect(seen[k], k).toBeUndefined();
    // Anything else the operator adds still arrives.
    expect(seen.FAKE_OPERATOR_OK).toBe('1');
  });

  it('a workspace that cannot be resolved fails the run instead of throwing', async () => {
    const exec = contractExec(dir, { workspace: join(dir, 'gone') });
    await rm(exec.workspace, { recursive: true });
    const events = await collect(runtime().run(contractInput({ prompt: 'simple', dir, exec }), contractContext()));
    expect(last(events)).toMatchObject({ type: 'run.ended', outcome: 'failed', error: { code: 'runtime_error', message: expect.stringMatching(/workspace/i) } });
  });

  it('the claude preset sets CLAUDE_CONFIG_DIR only when exec.stateDir is', async () => {
    const r = acpRuntimeFromPreset('claude', { command: fakeAcpCommand() });
    expect(r.meta).toMatchObject({ id: 'acp-claude', displayName: 'Claude Code (ACP)', stateEnv: 'CLAUDE_CONFIG_DIR' });
    for (const stateDir of [join(dir, 'state'), null]) {
      const before = observations().length;
      const events = await collect(r.run(contractInput({ prompt: 'simple', dir, exec: contractExec(dir, { stateDir }) }), contractContext()));
      expect(last(events)).toMatchObject({ outcome: 'completed' });
      await vi.waitFor(() => expect(observations().length).toBe(before + 1));
      expect(observations().at(-1)!.spawned!.env.CLAUDE_CONFIG_DIR).toBe(stateDir ?? undefined);
    }
    // A custom agent relocates nothing.
    const custom = runtime();
    expect(custom.meta).toMatchObject({ stateEnv: null, credentialEnv: [], modelHosts: [] });
    await collect(custom.run(contractInput({ prompt: 'simple', dir }), contractContext()));
    expect(observations().at(-1)!.spawned!.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it('an agent moving itself to a looser mode mid-run fails policy_denied; read refuses mode switches without asking', async () => {
    const script = join(dir, 'moody-agent.mjs');
    writeFileSync(script, MOODY_AGENT.replace('SDK_URL', JSON.stringify(import.meta.resolve('@agentclientprotocol/sdk'))));
    const r = runtime({ command: { file: process.execPath, args: [script] } });
    const loose = await collect(r.run(contractInput({ prompt: 'bypassPermissions', dir }), contractContext()));
    expect(last(loose)).toMatchObject({ type: 'run.ended', outcome: 'failed', error: { code: 'policy_denied' } });
    // A stricter mode (or the tier's own) is fine.
    const strict = await collect(r.run(contractInput({ prompt: 'plan', dir }), contractContext()));
    expect(last(strict)).toMatchObject({ outcome: 'completed' });

    const c = contractContext();
    const read = await collect(r.run(contractInput({ prompt: 'switch', dir, permission: 'read' }), c));
    expect(c.approvals).toEqual([]);
    expect(read).toContainEqual(expect.objectContaining({ type: 'message.completed', text: 'reject-once' }));
  });

  it('auth required on session/new fails auth_required naming the auth methods', async () => {
    const events = await collect(runtime().run(traced('simple', {}, { UNCAGE_FAKE_ACP_AUTH: 'required' }), contractContext()));
    expect(events).toEqual([
      expect.objectContaining({ type: 'run.ended', outcome: 'failed', error: expect.objectContaining({ code: 'auth_required', message: expect.stringContaining('Fake login') }) }),
    ]);
  });

  it('abort sends session/cancel; usage, refusal and plan map as documented', async () => {
    const ac = new AbortController();
    for await (const e of runtime().run(traced('slow'), contractContext({ signal: ac.signal }))) if (e.type === 'message.delta') ac.abort();
    await vi.waitFor(() => expect(sent().map((m) => m.method)).toContain('session/cancel'));

    const refused = await collect(runtime().run(traced('refusal'), contractContext()));
    expect(refused.slice(-2)).toEqual([expect.objectContaining({ type: 'warning', code: 'acp_refusal' }), { type: 'run.ended', outcome: 'completed' }]);

    const tools = await collect(runtime().run(traced('tools'), contractContext()));
    expect(last(tools)).toEqual({ type: 'run.ended', outcome: 'completed', extensions: { usage: { used: 1200, size: 200000 } } });
    expect(tools).toContainEqual(expect.objectContaining({ type: 'tool.started', name: 'Plan', kind: 'other' }));
    expect(tools).toContainEqual(expect.objectContaining({ type: 'tool.completed', output: '- [x] read\n- [ ] write' }));
    expect(tools).toContainEqual(expect.objectContaining({ type: 'tool.started', toolId: 'call_1', name: 'npm test', kind: 'shell' }));
  });

  it('attachments the agent does not accept fail invalid_request; accepted ones reach the prompt', async () => {
    const png = join(dir, 'a.png');
    writeFileSync(png, 'png');
    const attachments = [{ name: 'a.png', mediaType: 'image/png', path: png }];
    const refused = await collect(runtime().run(traced('look', { attachments }), contractContext()));
    expect(refused).toEqual([expect.objectContaining({ type: 'run.ended', outcome: 'failed', error: expect.objectContaining({ code: 'invalid_request' }) })]);
    const ok = await collect(runtime().run(traced('look', { attachments }, { UNCAGE_FAKE_ACP_CAPS: '{"promptCapabilities":{"image":true}}' }), contractContext()));
    expect(ok.filter((e) => e.type === 'message.completed').map((e) => (e as { text: string }).text)).toEqual(['echo: look [image:image/png]']);
  });

  it('an agent lingering after the turn is killed after the linger timeout', async () => {
    // The fake, but it ignores stdin EOF and SIGTERM: only the linger kill (then SIGKILL) ends it.
    const script = join(dir, 'lingering-acp.mjs');
    const backend = pathToFileURL(fakeAcpCommand().args[0]!).href;
    writeFileSync(script, `process.exit = () => {};\nsetInterval(() => {}, 1000);\nawait import(${JSON.stringify(backend)});\n`);
    const r = runtime({ command: { file: process.execPath, args: [script] }, lingerKillMs: 300 });
    const events = await collect(r.run(contractInput({ prompt: 'simple', dir }), contractContext()));
    expect(last(events)).toMatchObject({ outcome: 'completed' });
    await vi.waitFor(() => expect(observations()).toHaveLength(1));
    const pid = observations()[0]!.pid!;
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 8_000, interval: 50 });
  }, 15_000);

  it.skipIf(process.platform === 'win32')('what the agent left running in its process group is reaped after it exits', async () => {
    const script = join(dir, 'agent.sh');
    const fake = fakeAcpCommand();
    writeFileSync(script, `#!/bin/sh\nsleep 60 &\necho $! > "${dir}/child.pid"\nexec "${fake.file}" "${fake.args[0]}"\n`);
    chmodSync(script, 0o755);
    const events = await collect(runtime({ command: { file: script, args: [] } }).run(contractInput({ prompt: 'simple', dir }), contractContext()));
    expect(last(events)).toMatchObject({ outcome: 'completed' });
    const child = Number(readFileSync(join(dir, 'child.pid'), 'utf8'));
    await vi.waitFor(() => expect(isAlive(child)).toBe(false), { timeout: 8_000, interval: 50 });
  }, 15_000);

  it('probe and capabilities come from the handshake; a missing command is unavailable', async () => {
    const r = runtime();
    expect(await r.probe()).toEqual({ available: true, version: '1.0.0', login: 'unknown' });
    expect(await r.capabilities()).toMatchObject({
      siteTools: 'mcp-http',
      approvals: true,
      resume: true,
      cancel: true,
      skills: 'prompt',
      attachments: { images: false, files: false },
      models: [],
      modelsAuthoritative: false,
      efforts: [],
      enforcement: { shellNone: false, innerSandbox: 'none', settingsInjectionSafe: false, proxyEnv: false },
      unsupported: {},
    });
    const off = await runtime({ mcp: 'off' }).capabilities();
    expect(off).toMatchObject({ siteTools: 'none', unsupported: { siteTools: expect.stringMatching(/off/) } });

    const missing = createAcpRuntime({ id: 'acp-missing', displayName: 'Missing', command: ['uncage-no-such-agent'], preset: 'gemini' });
    expect(await missing.probe()).toMatchObject({ available: false, login: 'unknown', hint: 'npm i -g @google/gemini-cli' });
    expect(await missing.capabilities()).toMatchObject({ resume: false, unsupported: { resume: expect.any(String) } });
    expect(await collect(missing.run(contractInput({ prompt: 'simple', dir }), contractContext()))).toEqual([
      expect.objectContaining({ type: 'run.ended', outcome: 'failed', error: expect.objectContaining({ code: 'runtime_unavailable' }) }),
    ]);
    expect(() => createAcpRuntime({ id: 'bad', displayName: 'x', command: ['x'] })).toThrow(/acp-/);
  });
});

/**
 * A minimal ACP agent (official SDK). Prompt `<mode>`: reports `current_mode_update` to that mode,
 * then says hi. Prompt `switch`: asks permission for a `switch_mode` tool and says the option it got.
 */
const MOODY_AGENT = String.raw`
import { Readable, Writable } from 'node:stream';
const { agent, methods, ndJsonStream, PROTOCOL_VERSION } = await import(SDK_URL);
const modes = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
let mode = 'default';
const app = agent({ name: 'moody' })
  .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
  .onRequest(methods.agent.session.new, () => ({ sessionId: 's1', modes: { currentModeId: mode, availableModes: modes.map((id) => ({ id, name: id })) } }))
  .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const word = params.prompt.find((b) => b.type === 'text').text.trim();
    const send = (update) => client.notify(methods.client.session.update, { sessionId: 's1', update });
    let text = 'hi';
    if (word === 'switch') {
      const options = [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }];
      const r = await client.request(methods.client.session.requestPermission, { sessionId: 's1', toolCall: { toolCallId: 'm1', title: 'Exit plan mode', kind: 'switch_mode' }, options });
      text = r.outcome.outcome === 'selected' ? r.outcome.optionId : 'cancelled';
    } else {
      await send({ sessionUpdate: 'current_mode_update', currentModeId: word });
    }
    await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    return { stopReason: 'end_turn' };
  });
const conn = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
void conn.closed.then(() => process.exit(0));
`;
