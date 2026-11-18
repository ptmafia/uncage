/**
 * Scripted turns for the fake `codex app-server` (shapes: ./protocol.ts, generated from codex-cli
 * 0.170.0). The first word of the turn text (after any `<uncage-skills>` preamble) picks the
 * scenario; `UNCAGE_FAKE_CODEX_SCENARIO` forces one. The contract scenarios (same words for every
 * scripted backend):
 *   simple          one agent message `Hello from fake Codex` in 3 deltas
 *   approval        a `commandExecution` (`echo hello`) that asks `item/commandExecution/requestApproval`
 *                   (unless approvalPolicy is `never`); accept → completed, else declined
 *   site-tool       an `mcpToolCall` of site tool `echo` with `{ text: 'hi' }` through the MCP server
 *                   configured in `thread/start` `config.mcp_servers.uncage_site`; the message echoes the result
 *   slow            starts a background child (`obs.childPids`), then streams deltas every 50 ms until `turn/interrupt`
 *   background      starts a background child in its process group and leaves it running, then `simple`
 *   crash           one delta, then the process exits with code 1
 *   shell           a `commandExecution` `touch shell-ran` (asks unless approvalPolicy is `never`);
 *                   accepted → the file is created in the thread cwd
 *   unknown-native  an unknown notification, a `reasoning` item and an item of an unknown type, then a message
 *   remember <w>    stores <w> in the thread; `recall` answers `remembered <w>`
 *   not-logged-in   the turn fails with `codexErrorInfo: 'unauthorized'`
 * Extra: `network` (a `commandExecution` `curl https://example.com` whose approval carries
 * `networkApprovalContext` host `example.com`), `file` (a `fileChange` of `hello.txt` asking `item/fileChange/requestApproval`);
 * `site-tool-approval` (`site-tool`, but first Codex's own MCP tool approval: an
 * `mcpServer/elicitation/request` from `uncage_site` with `_meta.codex_approval_kind: 'mcp_tool_call'`;
 * anything but accept fails the call); `elicit-other [server] [kind]` (an elicitation from `server`,
 * default `github`, with `_meta.codex_approval_kind: kind` when given; the message says
 * `elicitation <action>`). Unknown words
 * fall back to `simple`.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnBackgroundChild, type BackendObservation } from '../fake-backends.js';
import { callMcpTool, type FakeMcpServer } from '../fake-mcp.js';
import type {
  AskForApproval,
  CommandExecutionRequestApprovalParams,
  FileChangeRequestApprovalParams,
  ItemCompletedNotification,
  ItemStartedNotification,
  ThreadItem,
  TurnError,
} from './protocol.js';

export interface TurnApi {
  readonly threadId: string;
  readonly turnId: string;
  readonly cwd: string;
  /** The turn's text without the skills preamble. */
  readonly prompt: string;
  readonly approvalPolicy: AskForApproval;
  /** The site MCP server from `thread/start` / `thread/resume` config, if any. */
  readonly mcp: FakeMcpServer | null;
  /** What this process records about its run. */
  readonly obs: BackendObservation;
  /** The thread's remembered word (persists across processes). */
  memory: string | undefined;
  notify(method: string, params: object): void;
  /** Sends a server → client request and resolves with its result. */
  request(method: string, params: object): Promise<unknown>;
  /** Resolves when the client sends `turn/interrupt` for this turn. */
  readonly interrupted: Promise<void>;
  isInterrupted(): boolean;
  /** Ends the process abruptly (the `crash` scenario). */
  crash(): never;
}

export type TurnOutcome = { status: 'completed' } | { status: 'interrupted' } | { status: 'failed'; error: TurnError };
export type Scenario = (t: TurnApi) => Promise<TurnOutcome>;

/** The MCP server name of the site tools (`config.mcp_servers` key Uncage uses). */
const SITE_SERVER = 'uncage_site';

let itemSeq = 0;
const itemId = (): string => `item_${++itemSeq}`;
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
const ids = (t: TurnApi) => ({ threadId: t.threadId, turnId: t.turnId });

function itemStarted(t: TurnApi, item: ThreadItem): void {
  t.notify('item/started', { ...ids(t), item, startedAtMs: Date.now() } satisfies ItemStartedNotification);
}
function itemCompleted(t: TurnApi, item: ThreadItem): void {
  t.notify('item/completed', { ...ids(t), item, completedAtMs: Date.now() } satisfies ItemCompletedNotification);
}

const agentMessageItem = (id: string, text: string): ThreadItem => ({
  type: 'agentMessage',
  id,
  text,
  moderation: null,
  phase: null,
  memoryCitation: null,
  delivery: null,
  questions: null,
});

/** Streams an agent message in the given chunks. */
async function agentMessage(t: TurnApi, chunks: string[]): Promise<void> {
  const id = itemId();
  itemStarted(t, agentMessageItem(id, ''));
  for (const delta of chunks) {
    await tick();
    t.notify('item/agentMessage/delta', { ...ids(t), itemId: id, delta });
  }
  itemCompleted(t, agentMessageItem(id, chunks.join('')));
}

type CommandItem = Extract<ThreadItem, { type: 'commandExecution' }>;
const commandItem = (t: TurnApi, command: string): CommandItem => ({
  type: 'commandExecution',
  id: itemId(),
  pluginId: null,
  scriptPath: null,
  command,
  cwd: t.cwd,
  processId: null,
  source: 'agent',
  status: 'inProgress',
  commandActions: [],
  aggregatedOutput: null,
  exitCode: null,
  durationMs: null,
});

const decisionOf = (result: unknown): unknown => (result as { decision?: unknown } | undefined)?.decision;
const accepted = (result: unknown): boolean => decisionOf(result) === 'accept' || decisionOf(result) === 'acceptForSession';

/**
 * Runs `command` as Codex would: asks first unless the approval policy is `never`. Returns what
 * happened; `run` performs the command's effect.
 */
async function command(t: TurnApi, cmd: string, run: () => string, networkHost?: string): Promise<'ran' | 'declined' | 'interrupted'> {
  const item = commandItem(t, cmd);
  itemStarted(t, item);
  if (t.approvalPolicy !== 'never') {
    const result = await Promise.race([
      t.request('item/commandExecution/requestApproval', {
        kind: 'command',
        ...ids(t),
        itemId: item.id,
        startedAtMs: Date.now(),
        environmentId: null,
        command: cmd,
        cwd: t.cwd,
        reason: 'The command needs approval',
        ...(networkHost !== undefined && { networkApprovalContext: { host: networkHost, protocol: 'https' } }),
      } satisfies CommandExecutionRequestApprovalParams),
      t.interrupted.then(() => undefined),
    ]);
    if (t.isInterrupted()) return 'interrupted';
    if (!accepted(result)) {
      itemCompleted(t, { ...item, status: 'declined' });
      return decisionOf(result) === 'cancel' ? 'interrupted' : 'declined';
    }
  }
  const output = run();
  t.notify('item/commandExecution/outputDelta', { ...ids(t), itemId: item.id, delta: output });
  await tick();
  itemCompleted(t, { ...item, status: 'completed', aggregatedOutput: output, exitCode: 0, durationMs: 3 });
  return 'ran';
}

const simple: Scenario = async (t) => {
  await agentMessage(t, ['Hello', ' from', ' fake Codex']);
  return { status: 'completed' };
};

const approval: Scenario = async (t) => {
  const r = await command(t, 'echo hello', () => 'hello\n');
  if (r === 'interrupted') return { status: 'interrupted' };
  await agentMessage(t, [r === 'ran' ? 'Ran it.' : 'Okay, I did not run it.']);
  return { status: 'completed' };
};

const shell: Scenario = async (t) => {
  const r = await command(t, 'touch shell-ran', () => {
    writeFileSync(join(t.cwd, 'shell-ran'), '');
    t.obs.shellRan = true;
    return '';
  });
  if (r === 'interrupted') return { status: 'interrupted' };
  await agentMessage(t, [r === 'ran' ? 'Touched it.' : 'Okay, I did not run it.']);
  return { status: 'completed' };
};

/**
 * Codex's own approval of an MCP tool call, as 0.170.0 sends it: an `mcpServer/elicitation/request`
 * from the tool's server with `_meta.codex_approval_kind: 'mcp_tool_call'`. Resolves with the action.
 */
async function elicit(t: TurnApi, serverName: string, meta: Record<string, string> | null, message: string): Promise<unknown> {
  const result = await t.request('mcpServer/elicitation/request', {
    ...ids(t),
    serverName,
    mode: 'form',
    _meta: meta,
    message,
    requestedSchema: { type: 'object', properties: {} },
  });
  return (result as { action?: unknown } | undefined)?.action;
}

const siteTool = (approval: boolean): Scenario => async (t) => {
  type McpItem = Extract<ThreadItem, { type: 'mcpToolCall' }>;
  const item: McpItem = {
    type: 'mcpToolCall',
    id: itemId(),
    server: SITE_SERVER,
    tool: 'echo',
    status: 'inProgress',
    arguments: { text: 'hi' },
    appContext: null,
    mcpAppUi: null,
    pluginId: null,
    readOnlyHint: null,
    result: null,
    error: null,
    durationMs: null,
  };
  itemStarted(t, item);
  if (!t.mcp) {
    itemCompleted(t, { ...item, status: 'failed', error: { message: 'no site MCP server is configured' } });
    await agentMessage(t, ['No site tools.']);
    return { status: 'completed' };
  }
  if (approval) {
    const action = await elicit(t, SITE_SERVER, { codex_approval_kind: 'mcp_tool_call' }, 'Approve app tool call?');
    if (action !== 'accept') {
      itemCompleted(t, { ...item, status: 'failed', error: { message: 'user rejected MCP tool call' } });
      await agentMessage(t, ['Rejected.']);
      return { status: 'completed' };
    }
  }
  t.obs.siteToolCalls.push('echo');
  const r = await callMcpTool(t.mcp, 'echo', { text: 'hi' });
  itemCompleted(t, {
    ...item,
    status: r.isError ? 'failed' : 'completed',
    result: r.isError ? null : { content: [{ type: 'text', text: r.text }], structuredContent: null, _meta: null },
    error: r.isError ? { message: r.text } : null,
    durationMs: 2,
  });
  await agentMessage(t, [r.text]);
  return { status: 'completed' };
};

const elicitOther: Scenario = async (t) => {
  const [, server = 'github', kind] = t.prompt.trim().split(/\s+/);
  const action = await elicit(t, server, kind ? { codex_approval_kind: kind } : null, 'Pick a repository');
  await agentMessage(t, [`elicitation ${String(action)}`]);
  return { status: 'completed' };
};

const file: Scenario = async (t) => {
  const base = { type: 'fileChange' as const, id: itemId(), changes: [{ path: 'hello.txt', kind: { type: 'add' as const }, diff: 'hi\n' }] };
  itemStarted(t, { ...base, status: 'inProgress' });
  const result = await t.request('item/fileChange/requestApproval', {
    ...ids(t),
    itemId: base.id,
    startedAtMs: Date.now(),
    reason: 'Create hello.txt',
  } satisfies FileChangeRequestApprovalParams);
  itemCompleted(t, { ...base, status: accepted(result) ? 'completed' : 'declined' });
  if (decisionOf(result) === 'cancel') return { status: 'interrupted' };
  return { status: 'completed' };
};

const slow: Scenario = async (t) => {
  spawnBackgroundChild(t.obs);
  const id = itemId();
  itemStarted(t, agentMessageItem(id, ''));
  for (let i = 0; !t.isInterrupted(); i++) {
    t.notify('item/agentMessage/delta', { ...ids(t), itemId: id, delta: `chunk ${i} ` });
    await Promise.race([tick(50), t.interrupted]);
  }
  return { status: 'interrupted' };
};

const crash: Scenario = async (t) => {
  const id = itemId();
  itemStarted(t, agentMessageItem(id, ''));
  t.notify('item/agentMessage/delta', { ...ids(t), itemId: id, delta: 'About to' });
  await tick();
  return t.crash();
};

const unknownNative: Scenario = async (t) => {
  t.notify('thread/fakeNative/updated', { ...ids(t), payload: { flavour: 'unmapped' } });
  const reasoning: ThreadItem = { type: 'reasoning', id: itemId(), summary: ['Thinking about it'], content: [] };
  itemStarted(t, reasoning);
  itemCompleted(t, reasoning);
  const unknown = { type: 'fakeNativeItem', id: itemId(), payload: { flavour: 'unmapped' } } as unknown as ThreadItem;
  itemStarted(t, unknown);
  itemCompleted(t, unknown);
  await agentMessage(t, ['Done', ' with native items.']);
  return { status: 'completed' };
};

const remember: Scenario = async (t) => {
  t.memory = t.prompt.trim().split(/\s+/).slice(1).join(' ');
  await agentMessage(t, ['Noted', '.']);
  return { status: 'completed' };
};

const recall: Scenario = async (t) => {
  await agentMessage(t, ['remembered ', t.memory ?? 'nothing']);
  return { status: 'completed' };
};

const notLoggedIn: Scenario = async () => ({
  status: 'failed',
  error: { message: 'Not logged in. Run `codex login`.', codexErrorInfo: 'unauthorized', additionalDetails: null, misalignment: null },
});

const network: Scenario = async (t) => {
  const r = await command(t, 'curl https://example.com', () => '<html>', 'example.com');
  if (r === 'interrupted') return { status: 'interrupted' };
  await agentMessage(t, [r === 'ran' ? 'Fetched it.' : 'Okay, I did not fetch it.']);
  return { status: 'completed' };
};

const background: Scenario = async (t) => {
  spawnBackgroundChild(t.obs);
  return simple(t);
};

export const SCENARIOS: Record<string, Scenario> = {
  simple,
  background,
  network,
  approval,
  'site-tool': siteTool(false),
  'site-tool-approval': siteTool(true),
  'elicit-other': elicitOther,
  slow,
  crash,
  shell,
  'unknown-native': unknownNative,
  remember,
  recall,
  'not-logged-in': notLoggedIn,
  file,
};

/** `UNCAGE_FAKE_CODEX_SCENARIO`, else the first word of the prompt; unknown names fall back to `simple`. */
export function pickScenario(prompt: string, env: NodeJS.ProcessEnv = process.env): Scenario {
  const name = env.UNCAGE_FAKE_CODEX_SCENARIO || prompt.trim().split(/\s+/)[0] || 'simple';
  return SCENARIOS[name] ?? simple;
}
