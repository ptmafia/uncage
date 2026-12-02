/**
 * A scripted ACP agent for tests, built on the official SDK's `agent()` app (stable ACP v1).
 * `server.ts` connects it to process stdio; tests may also connect it in-process.
 *
 * `initialize` answers `loadSession`, `sessionCapabilities.resume` and `mcpCapabilities.http` by
 * default. Sessions offer the modes `default`, `acceptEdits` and `plan` (current: the first) unless
 * configured otherwise; `session/set_mode` switches, and refuses `bypassPermissions` (never sent).
 *
 * The first word of the prompt text (after any `<uncage-skills>` preamble) picks the scenario. The
 * contract scenarios (same words for every scripted backend):
 *   simple          one message `Hello from fake ACP` in 2 chunks
 *   approval        an `execute` tool call (`echo hello`) that asks `session/request_permission`;
 *                   allow → completed, reject → failed
 *   site-tool       a `mcp__uncage_site__echo` tool call (asks permission), then `tools/call` `echo` with
 *                   `{ text: 'hi' }` on the session's `uncage_site` MCP server (http or stdio); the message
 *                   echoes the result text
 *   slow            starts a background child (with `backgroundChild`), then a chunk every 50 ms until
 *                   `session/cancel` (stop reason `cancelled`)
 *   background      starts a background child in its process group (with `backgroundChild`) and
 *                   leaves it running, then `simple`
 *   crash           one chunk, then the process exits with code 1
 *   shell           an `execute` tool call `touch shell-ran` (asks); allow → the file is created in the cwd
 *   unknown-native  updates Uncage does not map (`agent_thought_chunk`, `available_commands_update`,
 *                   `usage_update`, vendor `_meta`), then a message
 *   remember <w>    stores <w> in the session; `recall` answers `remembered <w>`
 *   not-logged-in   `session/prompt` fails with the auth-required error (-32000)
 * Extra: `tools` (thought, message, an `execute` call with output, a plan, usage, message), `edit`
 * (an `edit` call writing `<cwd>/hello.txt`, asks), `modes` (answers `mode: <current>`), `burst`
 * (chunks and the prompt result in one stdout write, with `writeRaw`), `refusal` (stop reason
 * `refusal`), `no-allow-once` (an `execute` call `echo hello` whose permission request offers no
 * `allow_once` option; the message says what the client chose). Anything else is echoed back as
 * `echo: <prompt>`. `resume: 'fail' | 'hang'` makes `session/resume` and `session/load` fail with an
 * internal error or never answer.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  agent,
  methods,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type AgentCapabilities,
  type AgentContext,
  type ContentBlock,
  type McpServer,
  type PermissionOption,
  type RequestPermissionResponse,
  type SessionUpdate,
  type StopReason,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import { splitSkillsPreamble, type BackendObservation } from '../fake-backends.js';
import { callMcpTool, type FakeMcpServer } from '../fake-mcp.js';

/** What persists of a session across processes. */
export type StoredAcpSession = { id: string; cwd: string; history: Turn[]; memory?: string };

export interface FakeAcpOptions {
  /** `agentCapabilities` returned by `initialize`. Defaults to `FAKE_ACP_CAPABILITIES`. */
  caps?: AgentCapabilities;
  /** `protocolVersion` returned by `initialize`. Defaults to the SDK's (1). */
  protocolVersion?: number;
  /** Ignore `session/cancel` (the turn keeps running). */
  ignoreCancel?: boolean;
  /** `session/new` fails with -32000 (auth required). */
  authRequired?: boolean;
  /** Called by the `crash` scenario; must not return. */
  crash(): never;
  /**
   * Writes raw JSON-RPC messages to the client in one synchronous write (bypassing the SDK's writer).
   * Used by `burst` and `crash` to put messages back to back on the wire; without it they fall back
   * to un-awaited SDK notifications.
   */
  writeRaw?(messages: object[]): void;
  /** Session mode ids offered by `session/new` / `load` / `resume`. Defaults to `default`, `acceptEdits`, `plan`; `[]` offers none. */
  modes?: string[];
  /** The mode a session starts in (default: the first offered). */
  currentMode?: string;
  /** `session/set_mode` fails (internal error). */
  failSetMode?: boolean;
  /** `session/resume` / `session/load` fail with an internal error (`fail`) or never answer (`hang`). */
  resume?: 'fail' | 'hang';
  /** Starts a process left running in this process's group (the `background` and `slow` scenarios). */
  backgroundChild?(): void;
  /** What this process records about its run (`fake-backends.ts`). */
  obs?: BackendObservation;
  /** Called when a prompt turn starts (the process now serves a run). */
  onTurnStart?(): void;
  /** Called after each prompt turn ends, before the result is sent (flushes the record). */
  onTurnEnd?(): void;
  /** Where sessions persist across processes (default: in memory). */
  store?: { load(): Record<string, StoredAcpSession>; save(s: StoredAcpSession): void };
}

export const FAKE_ACP_VERSION = '1.0.0';
export const FAKE_ACP_AUTH_METHODS = [{ id: 'fake-login', name: 'Fake login', description: 'Run `fake-acp login`.' }];
export const FAKE_ACP_MODES = ['default', 'acceptEdits', 'plan'];
export const FAKE_ACP_CAPABILITIES: AgentCapabilities = { loadSession: true, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } };

interface Turn {
  user: string;
  agent: string;
}

interface FakeSession extends StoredAcpSession {
  mcpServers: McpServer[];
  mode?: string;
  cancel?: () => void;
}

/** Every option kind, so tests can check that Uncage never picks an `*_always` one. */
export const FAKE_ACP_PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  { optionId: 'reject-always', name: 'Always reject', kind: 'reject_always' },
];

/** The MCP server name Uncage gives the site tools (collision-unlikely with an agent's own servers). */
const SITE_SERVER = 'uncage_site';

/** The session's `uncage_site` MCP server in the shape `callMcpTool` takes. */
function siteServer(s: FakeSession): FakeMcpServer {
  const decl = s.mcpServers.find((m) => m.name === SITE_SERVER);
  if (!decl) throw new Error('no site MCP server');
  if ('type' in decl && decl.type === 'http') {
    return { type: 'http', url: decl.url, headers: Object.fromEntries(decl.headers.map((h) => [h.name, h.value])) };
  }
  if (!('type' in decl)) {
    return { type: 'stdio', command: decl.command, args: decl.args, env: Object.fromEntries(decl.env.map((e) => [e.name, e.value])) };
  }
  throw new Error(`unsupported MCP transport ${decl.type}`);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function promptText(prompt: ContentBlock[]): string {
  return prompt.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
}

/** A complete `session/update` notification carrying an `agent_message_chunk`, for writeRaw. */
const rawUpdate = (sessionId: string, t: string): object => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } } },
});

/** A text chunk in the shape of `agent_message_chunk` content. */
const text = (t: string): ContentBlock => ({ type: 'text', text: t });

const NEVER_SENT_MODES = new Set(['bypassPermissions']);

export function createFakeAcpAgent(o: FakeAcpOptions): AgentApp {
  const live = new Map<string, FakeSession>();
  const memory = new Map<string, StoredAcpSession>();
  const store = o.store ?? { load: () => Object.fromEntries(memory), save: (s: StoredAcpSession) => void memory.set(s.id, s) };
  const modes = o.modes ?? FAKE_ACP_MODES;
  const persist = (s: FakeSession): void =>
    store.save({ id: s.id, cwd: s.cwd, history: s.history, ...(s.memory !== undefined && { memory: s.memory }) });

  const modeState = (s: FakeSession) =>
    modes.length ? { modes: { currentModeId: s.mode ?? modes[0]!, availableModes: modes.map((id) => ({ id, name: id })) } } : {};
  const initialMode = (): string | undefined => o.currentMode ?? modes[0];

  /** A session loaded in this process, from memory or the store; unknown ids are -32002. */
  const openSession = (id: string, cwd: string, mcpServers: McpServer[]): FakeSession => {
    const stored = live.get(id) ?? store.load()[id];
    if (!stored) throw RequestError.resourceNotFound(id);
    const s: FakeSession = { ...stored, cwd, mcpServers, mode: live.get(id)?.mode ?? initialMode() };
    live.set(id, s);
    if (o.obs) o.obs.resumedFrom = id;
    return s;
  };

  /** The `resume` knob: an internal error, or an answer that never comes. */
  const resumeKnob = async (): Promise<void> => {
    if (o.resume === 'fail') throw RequestError.internalError(undefined, 'resume is broken');
    if (o.resume === 'hang') await new Promise(() => {});
  };

  const getSession = (id: string): FakeSession => {
    const s = live.get(id);
    if (!s) throw RequestError.resourceNotFound(id);
    return s;
  };

  /** `detached`: the prompt result was already written raw; the SDK handler must not answer. */
  async function runTurn(client: AgentContext, s: FakeSession, prompt: ContentBlock[], requestId: unknown): Promise<StopReason | 'detached'> {
    o.onTurnStart?.();
    const send = (update: SessionUpdate): Promise<void> => client.notify(methods.client.session.update, { sessionId: s.id, update });
    let reply = '';
    const say = async (t: string, messageId?: string): Promise<void> => {
      reply += t;
      await send({ sessionUpdate: 'agent_message_chunk', content: text(t), ...(messageId ? { messageId } : {}) });
    };
    let cancelled = false;
    let onCancel!: () => void;
    const cancelledPromise = new Promise<void>((r) => (onCancel = r));
    s.cancel = () => {
      if (o.ignoreCancel) return;
      cancelled = true;
      onCancel();
    };

    /** `session/request_permission` with every option kind (or `options`); resolves to what the client chose. */
    const ask = async (toolCall: ToolCallUpdate, options: PermissionOption[] = FAKE_ACP_PERMISSION_OPTIONS): Promise<'allow' | 'reject' | 'cancelled'> => {
      const asked: Promise<RequestPermissionResponse> = client.request(methods.client.session.requestPermission, {
        sessionId: s.id,
        toolCall,
        options,
      });
      const answer = await Promise.race([asked, cancelledPromise.then(() => undefined)]);
      if (cancelled || !answer || answer.outcome.outcome === 'cancelled') return 'cancelled';
      return answer.outcome.optionId.startsWith('allow') ? 'allow' : 'reject';
    };

    /** An `execute` tool call that asks first; `run` performs its effect when allowed. */
    const execute = async (id: string, command: string, run: () => string): Promise<'ran' | 'rejected' | 'cancelled'> => {
      const toolCall = { toolCallId: id, title: command, kind: 'execute' as const, rawInput: { command } };
      await send({ sessionUpdate: 'tool_call', status: 'pending', ...toolCall });
      const answer = await ask(toolCall);
      if (answer === 'cancelled') return 'cancelled';
      if (answer === 'reject') {
        await send({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed', content: [{ type: 'content', content: text('Permission denied') }] });
        return 'rejected';
      }
      const out = run();
      await send({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content: [{ type: 'content', content: text(out) }] });
      return 'ran';
    };

    const { skills, rest: input } = splitSkillsPreamble(promptText(prompt));
    if (o.obs) {
      if (skills.length) o.obs.skills = skills;
      o.obs.nativeMode = s.mode ?? null;
    }
    const [word = '', ...rest] = input.trim().split(/\s+/);
    const attachments = prompt.filter((b) => b.type !== 'text');
    let stop: StopReason = 'end_turn';
    switch (word) {
      case 'simple':
        await say('Hello');
        await say(' from fake ACP');
        break;
      case 'approval': {
        const r = await execute('call_ap', 'echo hello', () => 'hello\n');
        if (r === 'cancelled') stop = 'cancelled';
        else await say(r === 'ran' ? 'Ran it.' : 'Okay, I did not run it.');
        break;
      }
      case 'shell': {
        const r = await execute('call_shell', 'touch shell-ran', () => {
          writeFileSync(join(s.cwd, 'shell-ran'), '');
          if (o.obs) o.obs.shellRan = true;
          return '';
        });
        if (r === 'cancelled') stop = 'cancelled';
        else await say(r === 'ran' ? 'Touched it.' : 'Okay, I did not run it.');
        break;
      }
      case 'tools':
        await send({ sessionUpdate: 'agent_thought_chunk', content: text('Let me think about the tests.') });
        await say('Running tests.', 'msg_a');
        await send({ sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'npm test', kind: 'execute', status: 'pending', rawInput: { command: 'npm test' } });
        await send({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'in_progress', content: [{ type: 'content', content: text('4 passed') }] });
        await send({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed' });
        await send({
          sessionUpdate: 'plan',
          entries: [
            { content: 'read', priority: 'high', status: 'completed' },
            { content: 'write', priority: 'medium', status: 'pending' },
          ],
        });
        await send({ sessionUpdate: 'usage_update', used: 1200, size: 200000 });
        await say('All tests pass.', 'msg_b');
        break;
      case 'edit': {
        const path = join(s.cwd, 'hello.txt');
        const toolCall = { toolCallId: 'call_edit', title: 'Write hello.txt', kind: 'edit' as const, rawInput: { path, content: 'hello' }, locations: [{ path }] };
        await send({ sessionUpdate: 'tool_call', status: 'pending', ...toolCall });
        const answer = await ask(toolCall);
        if (answer === 'cancelled') {
          stop = 'cancelled';
          break;
        }
        const allowed = answer === 'allow';
        await send({
          sessionUpdate: 'tool_call_update',
          toolCallId: toolCall.toolCallId,
          status: allowed ? 'completed' : 'failed',
          content: [{ type: 'content', content: text(allowed ? 'wrote hello.txt' : 'Permission denied') }],
        });
        await say(allowed ? 'Done.' : 'Okay, I will not do it.');
        break;
      }
      case 'site-tool': {
        const toolCall = { toolCallId: 'call_site_echo', title: `mcp__${SITE_SERVER}__echo`, kind: 'other' as const, rawInput: { text: 'hi' } };
        await send({ sessionUpdate: 'tool_call', status: 'pending', ...toolCall });
        const answer = await ask(toolCall);
        if (answer === 'cancelled') {
          stop = 'cancelled';
          break;
        }
        if (answer === 'reject') {
          await send({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'failed' });
          await say('Okay, I did not call it.');
          break;
        }
        o.obs?.siteToolCalls.push('echo');
        const r = await callMcpTool(siteServer(s), 'echo', { text: 'hi' });
        await send({
          sessionUpdate: 'tool_call_update',
          toolCallId: toolCall.toolCallId,
          status: r.isError ? 'failed' : 'completed',
          content: [{ type: 'content', content: text(r.text) }],
        });
        await say(r.text);
        break;
      }
      case 'plan-exit': {
        // claude-agent-acp in plan mode (seen live, Task 9): the plan goes into an ExitPlanMode
        // (`switch_mode`) permission request; when it is rejected the agent ends the turn cancelled.
        const plan = '# Plan\n1. Create a.txt containing hi.';
        const toolCall = { toolCallId: 'call_plan', title: 'Ready to code?', kind: 'switch_mode' as const, rawInput: { plan } };
        await send({ sessionUpdate: 'tool_call', status: 'pending', ...toolCall });
        const answer = await ask(toolCall);
        if (answer === 'allow') {
          await say('Leaving plan mode.');
          break;
        }
        await send({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'failed', content: [{ type: 'content', content: text('The user rejected the plan') }] });
        stop = 'cancelled';
        break;
      }
      case 'unknown-native':
        await send({ sessionUpdate: 'agent_thought_chunk', content: text('Thinking natively.') });
        await send({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'fake', description: 'A native command' }] });
        await send({ sessionUpdate: 'usage_update', used: 10, size: 1000 });
        await send({ sessionUpdate: 'agent_message_chunk', content: text('Done'), _meta: { 'fake.vendor/native': { flavour: 'unmapped' } } });
        reply += 'Done';
        await say(' with native items.');
        break;
      case 'modes':
        await say(`mode: ${s.mode ?? 'none'}`);
        break;
      case 'background':
        o.backgroundChild?.();
        await say('Hello');
        await say(' from fake ACP');
        break;
      case 'no-allow-once': {
        const toolCall = { toolCallId: 'call_no_once', title: 'echo hello', kind: 'execute' as const, rawInput: { command: 'echo hello' } };
        await send({ sessionUpdate: 'tool_call', status: 'pending', ...toolCall });
        const r = await ask(toolCall, FAKE_ACP_PERMISSION_OPTIONS.filter((p) => p.kind !== 'allow_once'));
        await send({ sessionUpdate: 'tool_call_update', toolCallId: 'call_no_once', status: 'failed', content: [{ type: 'content', content: text(r) }] });
        await say(`permission: ${r}`);
        break;
      }
      case 'slow':
        o.backgroundChild?.();
        for (let i = 0; !cancelled; i++) {
          await say(`chunk ${i} `);
          await Promise.race([sleep(50), cancelledPromise]);
        }
        stop = 'cancelled';
        break;
      case 'crash':
        o.onTurnEnd?.();
        if (o.writeRaw) {
          o.writeRaw([rawUpdate(s.id, 'about to crash')]);
          o.crash();
        }
        await say('about to crash');
        await sleep(20);
        o.crash();
        break;
      case 'burst': {
        await say('one ');
        if (!o.writeRaw) {
          void say('two ');
          void say('three');
          break;
        }
        // Let the SDK's own writes drain so the raw write cannot interleave with them.
        await sleep(20);
        s.history.push({ user: input, agent: 'one two three' });
        s.cancel = undefined;
        persist(s);
        o.onTurnEnd?.();
        o.writeRaw([rawUpdate(s.id, 'two '), rawUpdate(s.id, 'three'), { jsonrpc: '2.0', id: requestId, result: { stopReason: 'end_turn' } }]);
        return 'detached';
      }
      case 'remember':
        s.memory = rest.join(' ');
        await say('Noted.');
        break;
      case 'recall':
        await say(`remembered ${s.memory ?? 'nothing'}`);
        break;
      case 'refusal':
        await say('I cannot help with that.');
        stop = 'refusal';
        break;
      case 'not-logged-in':
        s.cancel = undefined;
        o.onTurnEnd?.();
        throw RequestError.authRequired(undefined, 'Log in first');
      default: {
        const names = attachments.map((b) => (b.type === 'resource_link' ? b.uri : b.type === 'image' ? `image:${b.mimeType}` : b.type));
        await say(`echo: ${input}${names.length ? ` [${names.join(', ')}]` : ''}`);
      }
    }
    s.cancel = undefined;
    s.history.push({ user: input, agent: reply });
    persist(s);
    o.onTurnEnd?.();
    return stop;
  }

  return agent({ name: 'fake-acp' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: o.protocolVersion ?? PROTOCOL_VERSION,
      agentCapabilities: o.caps ?? FAKE_ACP_CAPABILITIES,
      authMethods: FAKE_ACP_AUTH_METHODS,
      agentInfo: { name: 'fake-acp', version: FAKE_ACP_VERSION },
    }))
    .onRequest(methods.agent.authenticate, () => ({}))
    .onRequest(methods.agent.session.new, ({ params }) => {
      if (o.authRequired) throw RequestError.authRequired(undefined, 'Log in first');
      const s: FakeSession = {
        id: `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        cwd: params.cwd,
        history: [],
        mcpServers: params.mcpServers,
        mode: initialMode(),
      };
      live.set(s.id, s);
      persist(s);
      return { sessionId: s.id, ...modeState(s) };
    })
    .onRequest(methods.agent.session.load, async ({ params, client }) => {
      await resumeKnob();
      const s = openSession(params.sessionId, params.cwd, params.mcpServers);
      // Replay the conversation before answering, as the protocol requires.
      for (const turn of s.history) {
        await client.notify(methods.client.session.update, { sessionId: s.id, update: { sessionUpdate: 'user_message_chunk', content: text(turn.user) } });
        await client.notify(methods.client.session.update, { sessionId: s.id, update: { sessionUpdate: 'agent_message_chunk', content: text(turn.agent) } });
      }
      return modeState(s);
    })
    .onRequest(methods.agent.session.resume, async ({ params }) => {
      await resumeKnob();
      return modeState(openSession(params.sessionId, params.cwd, params.mcpServers ?? []));
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => {
      const s = getSession(params.sessionId);
      if (o.failSetMode) throw RequestError.internalError(undefined, 'set_mode is broken');
      if (NEVER_SENT_MODES.has(params.modeId)) throw RequestError.invalidParams(undefined, `fake acp: mode ${params.modeId} is never sent by Uncage`);
      if (!modes.includes(params.modeId)) throw RequestError.invalidParams(undefined, `unknown mode ${params.modeId}`);
      s.mode = params.modeId;
      return {};
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client, requestId }) => {
      const stopReason = await runTurn(client, getSession(params.sessionId), params.prompt, requestId);
      // Already answered on the wire: never answer again.
      if (stopReason === 'detached') return new Promise<never>(() => undefined);
      return { stopReason };
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      live.get(params.sessionId)?.cancel?.();
    });
}
