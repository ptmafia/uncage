#!/usr/bin/env node
/**
 * A scripted `codex` for tests. `app-server` (or no argument) serves the Codex 0.170.0 app-server
 * protocol (./protocol.ts) as JSONL over stdio, without the "jsonrpc" field; `--version` prints
 * `codex-cli 0.170.0`; `login status` prints the login state. Scenarios: ./scenarios.ts.
 *
 * Every app-server process records one `BackendObservation` (../fake-backends.ts) to
 * `UNCAGE_FAKE_RECORD`, at its first turn's end (or when it exits). Threads persist in
 * `$CODEX_HOME/fake-codex-threads.json`, else next to the record file, else in memory, so a later
 * process can `thread/resume` them; an unknown thread id fails with "thread not found".
 *
 * Never-sent values are refused with a JSON-RPC error: sandbox `danger-full-access`, sandbox policy
 * `dangerFullAccess`.
 *
 * Env knobs:
 *   UNCAGE_FAKE_CODEX_SCENARIO  force a scenario
 *   UNCAGE_FAKE_CODEX_AUTH=none `account/read` reports no account, `login status` says
 *                               `Not logged in` (exit 1) and every turn fails `unauthorized`
 *   UNCAGE_FAKE_TRACE           append every received line to this file (the client's wire output)
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fakeStateFile, splitSkillsPreamble, startRecording } from '../fake-backends.js';
import type { FakeMcpServer } from '../fake-mcp.js';
import type {
  AskForApproval,
  GetAccountResponse,
  InitializeResponse,
  JsonValue,
  ModelListResponse,
  SandboxMode,
  SandboxPolicy,
  Thread,
  ThreadResumeParams,
  ThreadResumeResponse,
  ThreadStartParams,
  ThreadStartResponse,
  Turn,
  TurnError,
  TurnInterruptParams,
  TurnStartParams,
} from './protocol.js';
import { pickScenario, type TurnApi, type TurnOutcome } from './scenarios.js';

const VERSION = '0.170.0';
const env = process.env;
const loggedOut = env.UNCAGE_FAKE_CODEX_AUTH === 'none';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write(`codex-cli ${VERSION}\n`);
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  process.stdout.write(loggedOut ? 'Not logged in\n' : 'Logged in using ChatGPT\n');
  process.exit(loggedOut ? 1 : 0);
}
if (argv.length > 0 && argv[0] !== 'app-server') {
  process.stderr.write(`fake codex: unsupported arguments: ${argv.join(' ')}\n`);
  process.exit(2);
}

const recorder = startRecording();

type Id = number | string;
type Message = { id?: Id; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

/** What persists of a thread across processes. */
type StoredThread = { id: string; cwd: string; memory?: string };

/** A thread loaded in this process. */
interface LiveThread extends StoredThread {
  sandbox: SandboxMode | null;
  approvalPolicy: AskForApproval | null;
  mcp: FakeMcpServer | null;
  interrupt?: (turnId: string) => boolean;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const send = (m: Message): void => void process.stdout.write(`${JSON.stringify(m)}\n`);
const notify = (method: string, params: object): void => send({ method, params: params as Record<string, unknown> });

const stateFile = env.CODEX_HOME ? join(env.CODEX_HOME, 'fake-codex-threads.json') : fakeStateFile('fake-codex-threads.json');
const memoryStore = new Map<string, StoredThread>();
function loadStore(): Record<string, StoredThread> {
  if (!stateFile) return Object.fromEntries(memoryStore);
  return existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, StoredThread>) : {};
}
function saveThread(t: StoredThread): void {
  const stored: StoredThread = { id: t.id, cwd: t.cwd, ...(t.memory !== undefined && { memory: t.memory }) };
  if (!stateFile) {
    memoryStore.set(t.id, stored);
    return;
  }
  const all = loadStore();
  all[t.id] = stored;
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(all));
}

const threads = new Map<string, LiveThread>();
const waiting = new Map<Id, (result: unknown) => void>();
let initialized = false;
let seq = 0;
let serverRequestSeq = 0;
const rand = (): string => Math.random().toString(36).slice(2, 10);

function request(method: string, params: object): Promise<unknown> {
  const id = `srv_${++serverRequestSeq}`;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    send({ id, method, params: params as Record<string, unknown> });
  });
}

const now = (): number => Math.floor(Date.now() / 1000);

const threadJson = (t: LiveThread): Thread => ({
  id: t.id,
  sessionId: t.id,
  forkedFromId: null,
  parentThreadId: null,
  preview: '',
  ephemeral: false,
  section: null,
  sectionEnteredAt: null,
  projectId: null,
  historyMode: 'paginated',
  modelProvider: 'fake',
  model: 'fake-model',
  reasoningEffort: null,
  createdAt: now(),
  updatedAt: now(),
  recencyAt: null,
  status: { type: 'idle' },
  path: null,
  cwd: t.cwd,
  cliVersion: VERSION,
  originator: 'codex_app_server',
  source: 'appServer',
  threadSource: null,
  agentNickname: null,
  agentRole: null,
  gitInfo: null,
  name: null,
  turns: [],
});

/** The sandbox policy a `thread/start` sandbox mode implies (what Codex reports back). */
function policyOf(mode: SandboxMode | null, cwd: string): SandboxPolicy {
  if (mode === 'read-only') return { type: 'readOnly', networkAccess: false };
  return { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

const threadResult = (t: LiveThread): ThreadStartResponse => ({
  thread: threadJson(t),
  model: 'fake-model',
  modelProvider: 'fake',
  serviceTier: null,
  disabledPluginIds: [],
  cwd: t.cwd,
  instructionSources: [],
  approvalPolicy: t.approvalPolicy ?? 'on-request',
  approvalsReviewer: 'user',
  sandbox: policyOf(t.sandbox, t.cwd),
  reasoningEffort: null,
});

const turnJson = (id: string, status: Turn['status'], error: TurnError | null = null): Turn => ({
  id,
  rootTurnId: id,
  items: [],
  itemsView: 'notLoaded',
  status,
  error,
  startedAt: now(),
  completedAt: status === 'inProgress' ? null : now(),
  durationMs: null,
});

const isObject = (v: unknown): v is Record<string, JsonValue> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The `config.mcp_servers` key Uncage gives its site MCP server (collision-unlikely with a user's own servers). */
export const SITE_SERVER_KEY = 'uncage_site';

/** `config.mcp_servers.uncage_site` → how to reach it (the bearer token comes from the named env var). */
function siteMcpOf(config: ThreadStartParams['config']): FakeMcpServer | null {
  const servers = config?.mcp_servers;
  const site = isObject(servers) ? servers[SITE_SERVER_KEY] : undefined;
  if (!isObject(site) || typeof site.url !== 'string') return null;
  const headers: Record<string, string> = {};
  if (isObject(site.http_headers)) for (const [k, v] of Object.entries(site.http_headers)) if (typeof v === 'string') headers[k] = v;
  const tokenVar = site.bearer_token_env_var;
  if (typeof tokenVar === 'string' && env[tokenVar]) headers.Authorization = `Bearer ${env[tokenVar]}`;
  return { type: 'http', url: site.url, headers };
}

function refuseNeverSent(sandbox: unknown): void {
  if (sandbox === 'danger-full-access') throw new RpcError(-32600, 'fake codex: sandbox danger-full-access is never sent by Uncage');
}

function getThread(id: unknown): LiveThread {
  const thread = threads.get(String(id));
  if (!thread) throw new RpcError(-32600, `thread not found: ${String(id)}`);
  return thread;
}

const approvalName = (p: AskForApproval | null): string => (p === null ? 'unset' : typeof p === 'string' ? p : 'granular');

function startTurn(thread: LiveThread, params: TurnStartParams): { turn: Turn } {
  if (params.sandboxPolicy?.type === 'dangerFullAccess') throw new RpcError(-32600, 'fake codex: sandbox policy dangerFullAccess is never sent by Uncage');
  if (typeof params.cwd === 'string') thread.cwd = params.cwd;
  if (params.approvalPolicy) thread.approvalPolicy = params.approvalPolicy;
  const text = params.input.flatMap((i) => (i.type === 'text' ? [i.text] : [])).join('\n');
  const { skills, rest } = splitSkillsPreamble(text);
  recorder.turnStarted();
  const obs = recorder.obs;
  if (skills.length) obs.skills = skills;
  obs.nativeMode = `${thread.sandbox ?? 'unset'}/${approvalName(thread.approvalPolicy)}`;
  if (params.sandboxPolicy) obs.innerSandbox = params.sandboxPolicy.type !== 'externalSandbox';

  const turnId = `turn_${++seq}`;
  let interrupted = false;
  let onInterrupt!: () => void;
  const interruptedPromise = new Promise<void>((r) => (onInterrupt = r));
  thread.interrupt = (id) => {
    if (id !== turnId || interrupted) return false;
    interrupted = true;
    onInterrupt();
    return true;
  };
  const api: TurnApi = {
    threadId: thread.id,
    turnId,
    cwd: thread.cwd,
    prompt: rest,
    approvalPolicy: thread.approvalPolicy ?? 'on-request',
    mcp: thread.mcp,
    obs,
    get memory() {
      return thread.memory;
    },
    set memory(v) {
      thread.memory = v;
    },
    notify,
    request,
    interrupted: interruptedPromise,
    isInterrupted: () => interrupted,
    crash: () => process.exit(1),
  };
  const scenario = loggedOut ? pickScenario('not-logged-in', {}) : pickScenario(rest);
  setImmediate(() => {
    notify('turn/started', { threadId: thread.id, turn: turnJson(turnId, 'inProgress') });
    void scenario(api)
      .catch(
        (err: unknown): TurnOutcome => ({
          status: 'failed',
          error: { message: String(err), codexErrorInfo: null, additionalDetails: null, misalignment: null },
        }),
      )
      .then((outcome) => {
        thread.interrupt = undefined;
        saveThread(thread);
        recorder.flush();
        const status = interrupted ? 'interrupted' : outcome.status;
        notify('turn/completed', { threadId: thread.id, turn: turnJson(turnId, status, outcome.status === 'failed' ? outcome.error : null) });
      });
  });
  return { turn: turnJson(turnId, 'inProgress') };
}

function openThread(stored: StoredThread, p: ThreadStartParams | ThreadResumeParams): LiveThread {
  refuseNeverSent(p.sandbox);
  const thread: LiveThread = {
    ...stored,
    cwd: typeof p.cwd === 'string' ? p.cwd : stored.cwd,
    sandbox: p.sandbox ?? null,
    approvalPolicy: p.approvalPolicy ?? null,
    mcp: siteMcpOf(p.config),
  };
  threads.set(thread.id, thread);
  saveThread(thread);
  return thread;
}

function handle(method: string, params: Record<string, unknown>): unknown {
  if (method === 'initialize') {
    initialized = true;
    return {
      userAgent: `fake-codex/${VERSION}`,
      codexHome: env.CODEX_HOME ?? '/tmp/fake-codex',
      platformFamily: process.platform === 'win32' ? 'windows' : 'unix',
      platformOs: process.platform === 'darwin' ? 'macos' : process.platform,
    } satisfies InitializeResponse;
  }
  if (!initialized) throw new RpcError(-32600, 'Not initialized');
  switch (method) {
    case 'account/read':
      return (
        loggedOut
          ? { account: null, userId: null, requiresOpenaiAuth: true }
          : { account: { type: 'chatgpt', email: 'fake@example.com', planType: 'plus', workspaceName: null }, userId: 'user_fake', requiresOpenaiAuth: true }
      ) satisfies GetAccountResponse;
    case 'thread/start': {
      const p = params as ThreadStartParams;
      const thread = openThread({ id: `thr_${Date.now().toString(36)}_${rand()}`, cwd: p.cwd ?? process.cwd() }, p);
      notify('thread/started', { thread: threadJson(thread) });
      return threadResult(thread);
    }
    case 'thread/resume': {
      const p = params as ThreadResumeParams;
      const stored = threads.get(p.threadId) ?? loadStore()[p.threadId];
      if (!stored) throw new RpcError(-32600, `thread not found: ${p.threadId}`);
      const thread = openThread(stored, p);
      recorder.obs.resumedFrom = thread.id;
      return { ...threadResult(thread), collaborationMode: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null } satisfies ThreadResumeResponse;
    }
    case 'model/list':
      return {
        data: [
          { id: 'fake-model', displayName: 'Fake Model', description: 'The fake default', hidden: false, isDefault: true },
          { id: 'fake-hidden', displayName: 'Hidden', description: '', hidden: true, isDefault: false },
        ].map((m) => ({
          ...m,
          model: m.id,
          upgrade: null,
          upgradeInfo: null,
          availabilityNux: null,
          modelSpecialty: null,
          supportedReasoningEfforts: [],
          defaultReasoningEffort: 'medium',
          inputModalities: [],
          supportsPersonality: false,
          multiAgentVersion: null,
          additionalSpeedTiers: [],
          serviceTiers: [],
          defaultServiceTier: null,
          availableAccessPrograms: null,
        })),
        nextCursor: null,
      } satisfies ModelListResponse;
    case 'turn/start': {
      const p = params as TurnStartParams;
      return startTurn(getThread(p.threadId), p);
    }
    case 'turn/interrupt': {
      const p = params as TurnInterruptParams;
      getThread(p.threadId).interrupt?.(String(p.turnId));
      return {};
    }
    default:
      throw new RpcError(-32601, `method not found: ${method}`);
  }
}

function dispatch(m: Message): void {
  if (m.method === undefined) {
    // A response to one of our requests.
    const resolve = m.id === undefined ? undefined : waiting.get(m.id);
    if (resolve && m.id !== undefined) {
      waiting.delete(m.id);
      resolve(m.result);
    }
    return;
  }
  if (m.id === undefined) return; // Notifications (`initialized`) need no answer.
  try {
    send({ id: m.id, result: handle(m.method, m.params ?? {}) });
  } catch (err) {
    const code = err instanceof RpcError ? err.code : -32603;
    send({ id: m.id, error: { code, message: err instanceof Error ? err.message : String(err) } });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nl: number;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line === '') continue;
    if (env.UNCAGE_FAKE_TRACE) appendFileSync(env.UNCAGE_FAKE_TRACE, `${line}\n`);
    dispatch(JSON.parse(line) as Message);
  }
});
process.stdin.on('end', () => process.exit(0));
