import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { McpSdkServerConfigWithInstance, Options, PermissionResult, Query, SDKMessage, SpawnedProcess, query } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import authError from './fixtures/auth-error.json' with { type: 'json' };
import resumeMissing from './fixtures/resume-missing.json' with { type: 'json' };
import text from './fixtures/text.json' with { type: 'json' };
import toolWrite from './fixtures/tool-write.json' with { type: 'json' };
import unknown from './fixtures/unknown.json' with { type: 'json' };
import { BACKGROUND_CHILD_SCRIPT } from '@uncage/testkit';
import type { ExecFile } from './probe.js';
import { shellTool } from './tiers.js';

export const fixture = (json: unknown): SDKMessage[] => json as SDKMessage[];

/** Recorded SDK 0.3 output (Claude Code 2.1). */
export const FIXTURES = {
  text: fixture(text),
  toolWrite: fixture(toolWrite),
  authError: fixture(authError),
  /** `resume` pointing at a session Claude Code doesn't have. */
  resumeMissing: fixture(resumeMissing),
  unknown: fixture(unknown),
};

/** What the SDK throws right after the resumeMissing result message. */
export const RESUME_MISSING_ERROR = 'Claude Code returned an error result: No conversation found with session ID: 00000000-0000-0000-0000-000000000000';

/** An `ExecFile` for `probe()`: Claude Code `2.1.318`, logged in (or not). */
export function scriptedExecFile(o: { loggedIn?: boolean } = {}): ExecFile {
  return async (_cmd, args) => {
    if (args.includes('--version')) return { stdout: '2.1.318 (Claude Code)\n' };
    const stdout = JSON.stringify({ loggedIn: o.loggedIn ?? true });
    if (o.loggedIn === false) throw Object.assign(new Error('exit 1'), { stdout });
    return { stdout };
  };
}

/**
 * The scripted Claude Code process: records a `BackendObservation` (testkit) to
 * `UNCAGE_FAKE_RECORD` once it served a turn (on `flush`, exit or SIGTERM) and acts on JSON lines
 * from stdin: `turn` (what the run asked of it), `site`, `shell` (creates `shell-ran` in its cwd),
 * `flush`, `child` (starts a process left running in its process group, recorded in `childPids`),
 * `crash` (exit 1), `end` (exit 0). Like Claude Code under an interrupt, it ignores stdin EOF and
 * keeps running until told to end or killed.
 */
const BACKEND_SOURCE = `
import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const file = process.env.UNCAGE_FAKE_RECORD;
const env = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
const obs = { spawned: { file: process.execPath, args: process.argv.slice(1), cwd: process.cwd(), env },
  nativeMode: null, innerSandbox: null, resumedFrom: null, skills: [], siteToolCalls: [], shellRan: false, pid: process.pid };
let served = false, written = false;
const flush = () => { if (written || !served || !file) return; written = true; appendFileSync(file, JSON.stringify(obs) + '\\n'); };
process.on('exit', flush);
for (const [sig, n] of [['SIGTERM', 15], ['SIGINT', 2], ['SIGHUP', 1]]) process.on(sig, () => { flush(); process.exit(128 + n); });
// Never outlive a broken test by much.
setTimeout(() => process.exit(0), 60_000);
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line === '') continue;
    const m = JSON.parse(line);
    if (m.op === 'turn') { Object.assign(obs, m.obs); served = true; }
    else if (m.op === 'site') obs.siteToolCalls.push(m.name);
    else if (m.op === 'shell') { writeFileSync(join(process.cwd(), 'shell-ran'), ''); obs.shellRan = true; }
    else if (m.op === 'flush') flush();
    else if (m.op === 'child') {
      const c = spawn(process.execPath, ['-e', ${JSON.stringify(BACKGROUND_CHILD_SCRIPT)}], { stdio: 'ignore', windowsHide: true });
      c.on('error', () => {});
      c.unref();
      if (c.pid !== undefined) (obs.childPids ??= []).push(c.pid);
    }
    else if (m.op === 'crash') process.exit(1);
    else if (m.op === 'end') process.exit(0);
    process.stdout.write(JSON.stringify({ ack: m.seq }) + '\\n');
  }
});
process.stdout.write(JSON.stringify({ ready: true }) + '\\n');
`;

let backendScript: string | undefined;
/** The backend script, written once per test process to a temp dir (never a workspace). */
function scriptPath(): string {
  if (backendScript && existsSync(backendScript)) return backendScript;
  backendScript = join(mkdtempSync(join(tmpdir(), 'uncage-scripted-claude-')), 'claude-backend.mjs');
  writeFileSync(backendScript, BACKEND_SOURCE);
  return backendScript;
}

/** The env the SDK adds to Claude Code's launch (sdk.mjs 0.3.327), plus one var it must not pass on. */
export const SCRIPTED_SDK_ENV = { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_AGENT_SDK_VERSION: '0.3.327', CLAUDE_CODE_SDK_READS_SESSION_STATE: '1' };

/** The scripted query's handle on its Claude Code process. */
class Backend {
  private seq = 0;
  private readonly acks = new Map<number, () => void>();
  readonly ready: Promise<boolean>;
  readonly exited: Promise<number | null>;
  gone = false;

  constructor(readonly child: SpawnedProcess) {
    let onReady!: (ok: boolean) => void;
    this.ready = new Promise((resolve) => (onReady = resolve));
    this.exited = new Promise((resolve) => {
      const done = (code: number | null): void => {
        this.gone = true;
        onReady(false);
        for (const fail of this.acks.values()) fail();
        this.acks.clear();
        resolve(code);
      };
      child.once('exit', (code) => done(code));
      child.once('error', () => done(null));
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      let m: { ready?: true; ack?: number };
      try {
        m = JSON.parse(line) as typeof m;
      } catch {
        return;
      }
      if (m.ready) onReady(true);
      if (typeof m.ack === 'number') this.acks.get(m.ack)?.();
    });
    child.stdin.on('error', () => undefined);
  }

  /** Sends one op and waits until the backend acted on it (or is gone). */
  op(o: Record<string, unknown>): Promise<void> {
    if (this.gone) return Promise.resolve();
    const seq = ++this.seq;
    return new Promise<void>((resolve) => {
      this.acks.set(seq, () => {
        this.acks.delete(seq);
        resolve();
      });
      this.child.stdin.write(`${JSON.stringify({ ...o, seq })}\n`);
    });
  }

  /** Fire-and-forget op (`crash`, `end`). */
  send(o: Record<string, unknown>): void {
    if (!this.gone) this.child.stdin.write(`${JSON.stringify(o)}\n`);
  }
}

let uuidSeq = 0;
const uuid = (): string => `00000000-0000-4000-9000-${String(++uuidSeq).padStart(12, '0')}`;
const as = (m: unknown): SDKMessage => m as SDKMessage;

const stream = (session: string, event: unknown): SDKMessage => as({ type: 'stream_event', event, parent_tool_use_id: null, uuid: uuid(), session_id: session });

function initMessage(session: string, options: Options): SDKMessage {
  return as({
    type: 'system',
    subtype: 'init',
    apiKeySource: 'none',
    claude_code_version: '2.1.318',
    cwd: options.cwd,
    tools: options.tools ?? [],
    mcp_servers: Object.keys(options.mcpServers ?? {}).map((name) => ({ name, status: 'connected' })),
    model: 'claude-opus-5-5',
    permissionMode: options.permissionMode ?? 'default',
    slash_commands: [],
    output_style: 'default',
    skills: [],
    plugins: [],
    uuid: uuid(),
    session_id: session,
  });
}

const assistant = (session: string, id: string, content: unknown[]): SDKMessage =>
  as({
    type: 'assistant',
    message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
    parent_tool_use_id: null,
    uuid: uuid(),
    session_id: session,
  });

let msgSeq = 0;

/** A streamed text turn, as Claude Code sends it with `includePartialMessages`. */
function streamedText(session: string, chunks: string[]): SDKMessage[] {
  const id = `msg_scripted_${++msgSeq}`;
  return [
    stream(session, { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }),
    stream(session, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ...chunks.map((t) => stream(session, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })),
    assistant(session, id, [{ type: 'text', text: chunks.join('') }]),
    stream(session, { type: 'content_block_stop', index: 0 }),
    stream(session, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    stream(session, { type: 'message_stop' }),
  ];
}

/** A tool-only turn calling `name`. */
function toolUseTurn(session: string, toolId: string, name: string, input: Record<string, unknown>): SDKMessage[] {
  const id = `msg_scripted_${++msgSeq}`;
  return [
    stream(session, { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }),
    assistant(session, id, [{ type: 'tool_use', id: toolId, name, input }]),
    stream(session, { type: 'message_stop' }),
  ];
}

const toolResult = (session: string, toolId: string, content: string, isError = false): SDKMessage =>
  as({
    type: 'user',
    message: { role: 'user', content: [{ tool_use_id: toolId, type: 'tool_result', content, ...(isError && { is_error: true }) }] },
    parent_tool_use_id: null,
    session_id: session,
    uuid: uuid(),
  });

const resultMessage = (session: string, result: string): SDKMessage =>
  as({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 10,
    duration_api_ms: 5,
    num_turns: 1,
    result,
    stop_reason: 'end_turn',
    session_id: session,
    total_cost_usd: 0.001,
    usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    modelUsage: {},
    permission_denials: [],
    uuid: uuid(),
  });

/** The site skill names Claude Code would load: the `skills/*` folders of every local plugin. */
function pluginSkills(options: Options): string[] {
  return (options.plugins ?? []).flatMap((p) => {
    const dir = join(p.path, 'skills');
    return existsSync(dir) && existsSync(join(p.path, '.claude-plugin', 'plugin.json')) ? readdirSync(dir).sort() : [];
  });
}

/** Calls a tool of an in-process SDK MCP server the way Claude Code does (MCP `tools/call`). */
async function callSdkTool(config: McpSdkServerConfigWithInstance, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await config.instance.connect(serverSide);
  const client = new Client({ name: 'scripted-claude', version: '0.0.0' });
  try {
    await client.connect(clientSide);
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    return { text: r.content.flatMap((c) => (c.type === 'text' && c.text !== undefined ? [c.text] : [])).join('\n'), isError: r.isError === true };
  } finally {
    await client.close();
    await config.instance.close();
  }
}

export interface ScriptedCall {
  /** The scenario text (the first user message's text for streaming input; '' while none came). */
  prompt: string;
  options: Options;
  interrupted: boolean;
  /** Every `canUseTool` answer, in order. */
  permissions: Array<{ tool: string; result: PermissionResult }>;
  /** The scripted Claude Code process, when the options carried `spawnClaudeCodeProcess`. */
  process?: ChildProcess;
}

/**
 * A stand-in for the SDK's `query()`: it launches a real (scripted) Claude Code process through
 * `options.spawnClaudeCodeProcess` exactly as the SDK would (command, args, `options.env` plus the
 * SDK's own vars, cwd, a forwarded abort signal), tells it what the run asked for, and plays the
 * contract scenario picked by the prompt's first word: `simple`, `approval`, `shell`, `site-tool`,
 * `slow`, `crash`, `unknown-native`, `remember <word>` / `recall`, `not-logged-in`, `linger` (a
 * result, then the process never exits by itself), `background` (`simple`, but the process first
 * starts a child it leaves running; `slow` does too); anything else
 * echoes the prompt. Like Claude Code, a tool outside `options.tools` is unknown (no permission
 * asked), and every other tool call asks `canUseTool` first. `resume` of an unknown session plays
 * the recorded resume-missing output and throws. `extraSdkEnv` is added to the launch env (tests
 * of the adapter's env filter). `command` replaces the launched executable (a missing file fails the
 * launch; like the SDK, the query then throws that the process exited).
 */
export function scriptedQuery(o: { extraSdkEnv?: Record<string, string>; command?: string } = {}): { query: typeof query; calls: ScriptedCall[] } {
  const calls: ScriptedCall[] = [];
  const sessions = new Map<string, { memory?: string }>();
  let sessionSeq = 0;

  const fn = ((params: { prompt: string | AsyncIterable<unknown>; options?: Options }) => {
    const options = params.options ?? {};
    const call: ScriptedCall = { prompt: '', options, interrupted: false, permissions: [] };
    calls.push(call);
    const signal = options.abortController?.signal ?? new AbortController().signal;
    const forwarded = new AbortController();
    signal.addEventListener('abort', () => setTimeout(() => forwarded.abort(), 2_000).unref(), { once: true });
    let backend: Backend | undefined;
    if (options.spawnClaudeCodeProcess) {
      const child = options.spawnClaudeCodeProcess({
        command: o.command ?? process.execPath,
        args: [scriptPath(), '--output-format', 'stream-json'],
        cwd: options.cwd,
        env: { ...(options.env ?? {}), ...SCRIPTED_SDK_ENV, ...o.extraSdkEnv },
        signal: forwarded.signal,
      });
      backend = new Backend(child);
      call.process = child as ChildProcess;
    }
    const aborted = (): boolean => call.interrupted || signal.aborted;
    const interruptListeners: Array<() => void> = [];
    const stopped = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
      interruptListeners.push(resolve);
    });

    async function firstPrompt(): Promise<string | undefined> {
      const raw = params.prompt;
      if (typeof raw === 'string') return raw;
      const it = raw[Symbol.asyncIterator]();
      const first = await Promise.race([it.next(), stopped.then(() => undefined)]);
      if (!first || first.done) return undefined;
      const content = (first.value as { message?: { content?: unknown } }).message?.content;
      if (typeof content === 'string') return content;
      return Array.isArray(content) ? content.flatMap((b: { type?: string; text?: string }) => (b.type === 'text' && b.text ? [b.text] : [])).join('') : '';
    }

    /** Like Claude Code: unknown tools fail, every other call asks `canUseTool`. */
    async function permission(name: string, input: Record<string, unknown>, toolUseID: string): Promise<PermissionResult> {
      const known = (Array.isArray(options.tools) ? options.tools : []).includes(name) || (name.startsWith('mcp__') && options.mcpServers?.[name.split('__')[1]!] !== undefined);
      if (!known) return { behavior: 'deny', message: `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>` };
      const result = await options.canUseTool!(name, input, { signal, toolUseID, requestId: `req_${toolUseID}` });
      if (!result) throw new Error('canUseTool must decide');
      call.permissions.push({ tool: name, result });
      return result;
    }

    async function* replay(): AsyncGenerator<SDKMessage, void> {
      const prompt = await firstPrompt();
      if (prompt === undefined) return; // silent input (a capabilities read): nothing until aborted
      call.prompt = prompt;
      if (backend && !(await backend.ready)) throw new Error('Claude Code process exited with code 1');
      const resume = options.resume;
      await backend?.op({
        op: 'turn',
        obs: {
          nativeMode: options.permissionMode ?? null,
          innerSandbox: options.sandbox?.enabled ?? null,
          resumedFrom: resume ?? null,
          skills: pluginSkills(options),
        },
      });
      const finish = async function* (session: string, result: string, exit = true): AsyncGenerator<SDKMessage, void> {
        await backend?.op({ op: 'flush' });
        yield resultMessage(session, result);
        if (exit) backend?.send({ op: 'end' });
      };
      if (resume !== undefined && !sessions.has(resume)) {
        await backend?.op({ op: 'flush' });
        for (const m of FIXTURES.resumeMissing) yield m;
        backend?.send({ op: 'end' });
        throw new Error(RESUME_MISSING_ERROR);
      }
      const session = resume ?? `scripted-session-${++sessionSeq}`;
      if (!sessions.has(session)) sessions.set(session, {});
      const memory = sessions.get(session)!;
      const [word = '', ...rest] = prompt.trim().split(/\s+/);
      const shell = shellTool(process.platform);

      if (word === 'not-logged-in') {
        await backend?.op({ op: 'flush' });
        for (const m of FIXTURES.authError) yield as({ ...m, session_id: session });
        backend?.send({ op: 'end' });
        return;
      }
      yield initMessage(session, options);

      /** A tool call through permission → effect → tool_result; returns whether it ran. */
      async function* toolCall(name: string, input: Record<string, unknown>, effect: () => Promise<string>): AsyncGenerator<SDKMessage, boolean> {
        const toolId = `toolu_scripted_${++msgSeq}`;
        yield* toolUseTurn(session, toolId, name, input);
        const p = await permission(name, input, toolId);
        if (p.behavior === 'deny') {
          yield toolResult(session, toolId, p.message, true);
          return false;
        }
        yield toolResult(session, toolId, await effect());
        return true;
      }

      let reply: string[];
      switch (word) {
        case 'background':
          await backend?.op({ op: 'child' });
          reply = ['Hello', ' from scripted Claude'];
          break;
        case 'simple':
        case 'linger':
          reply = ['Hello', ' from scripted Claude'];
          break;
        case 'approval':
          reply = [(yield* toolCall(shell, { command: 'echo hello' }, async () => 'hello\n')) ? 'Ran it.' : 'Okay, I did not run it.'];
          break;
        case 'shell': {
          const ran = yield* toolCall(shell, { command: 'touch shell-ran' }, async () => {
            await backend?.op({ op: 'shell' });
            return '';
          });
          reply = [ran ? 'Touched it.' : 'Okay, I did not run it.'];
          break;
        }
        case 'site-tool': {
          let out = 'The site tool failed.';
          yield* toolCall('mcp__site__echo', { text: 'hi' }, async () => {
            await backend?.op({ op: 'site', name: 'echo' });
            const r = await callSdkTool(options.mcpServers!.site as McpSdkServerConfigWithInstance, 'echo', { text: 'hi' });
            if (!r.isError) out = r.text;
            return r.text;
          });
          reply = [out];
          break;
        }
        case 'slow': {
          await backend?.op({ op: 'child' });
          // Record before the first delta can trigger cancellation. Windows terminates the
          // backend without dispatching its JavaScript signal or exit handlers.
          await backend?.op({ op: 'flush' });
          const id = `msg_scripted_${++msgSeq}`;
          yield stream(session, { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: {} } });
          yield stream(session, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          for (let i = 0; !aborted(); i++) {
            yield stream(session, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `chunk ${i} ` } });
            await Promise.race([new Promise((r) => setTimeout(r, 50)), stopped]);
          }
          // Interrupted: Claude Code stays up (stdin still open) until it is ended or killed.
          return;
        }
        case 'crash': {
          const id = `msg_scripted_${++msgSeq}`;
          yield stream(session, { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: {} } });
          yield stream(session, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'About to' } });
          backend?.send({ op: 'crash' });
          const code = backend ? await backend.exited : 1;
          throw new Error(`Claude Code process exited with code ${code}`);
        }
        case 'unknown-native':
          for (const m of FIXTURES.unknown) yield as({ ...m, session_id: session });
          reply = ['Done', ' with native items.'];
          break;
        case 'remember':
          memory.memory = rest.join(' ');
          reply = ['Noted', '.'];
          break;
        case 'recall':
          reply = ['remembered ', memory.memory ?? 'nothing'];
          break;
        default:
          reply = ['echo: ', prompt];
      }
      if (aborted()) return;
      yield* streamedText(session, reply);
      // `linger`: Claude Code delivers its result but never exits by itself.
      yield* finish(session, reply.join(''), word !== 'linger');
    }

    const gen = replay();
    return Object.assign(gen, {
      interrupt: async () => {
        call.interrupted = true;
        for (const l of interruptListeners) l();
      },
      supportedModels: async () => [
        { value: 'default', displayName: 'Default', description: 'Recommended' },
        { value: 'opus', displayName: 'Opus', description: 'Most capable' },
      ],
    }) as unknown as Query;
  }) as typeof query;

  return { query: fn, calls };
}
