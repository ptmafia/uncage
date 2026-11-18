import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  skillsPreamble,
  type ApprovalRequest,
  type RunContext,
  type RunInput,
  type Runtime,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimeMeta,
  type SiteMcpEndpoint,
  type SpawnSpec,
} from '@uncage/protocol';
import { KILL_GRACE_MS, LINGER_KILL_MS, STOP_WAIT_MS, killTree, killTreeAfter, materializeSkills, resolveCommand, spawnRun, waitExit, withArgs } from '@uncage/protocol/node';
import pkg from '../package.json' with { type: 'json' };
import { CODEX_EFFORTS, codexCapabilities, DEFAULT_MODEL, toModelOptions } from './capabilities.js';
import { JsonRpcError, JsonRpcPeer, METHOD_NOT_FOUND } from './jsonrpc.js';
import { createMapper, isResumeNotFound, runFailed, SITE_SERVER } from './map.js';
import { isNotFound, probeCodex, type ExecFile } from './probe.js';
import {
  CLIENT,
  SERVER_REQUEST,
  type CommandExecutionRequestApprovalParams,
  type FileChangeRequestApprovalParams,
  type GrantedPermissionProfile,
  type InitializeParams,
  type JsonValue,
  type LegacyApprovalResponse,
  type McpServerElicitationRequestParams,
  type McpServerElicitationRequestResponse,
  type Model,
  type ModelListParams,
  type ModelListResponse,
  type PermissionsRequestApprovalParams,
  type PermissionsRequestApprovalResponse,
  type ThreadResumeParams,
  type ThreadStartParams,
  type ThreadStartResponse,
  type TurnInterruptParams,
  type TurnStartParams,
  type TurnStartResponse,
  type UserInput,
} from './protocol.js';
import { codexTier } from './tiers.js';

/** The shared process-tree timings (`@uncage/protocol/node`). */
export { KILL_GRACE_MS, LINGER_KILL_MS };

/**
 * Codex's facts. For the OS sandbox (`~` = the user's home): its login file `~/.codex/auth.json`
 * (read-only, shared state only: an isolated run logs in with `CODEX_API_KEY`/`OPENAI_API_KEY`,
 * ledger C1) and its default state dir `~/.codex` (read-write, shared state only, i.e. without an
 * OS sandbox). No `installPaths`: Codex installs through npm (the agent's Node prefix, or a PATH dir)
 * or Homebrew (a system dir). Not yet run under an OS sandbox (Task 12 live).
 */
export const CODEX_META: RuntimeMeta = {
  id: 'codex',
  displayName: 'Codex',
  stateEnv: 'CODEX_HOME',
  credentialEnv: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  requiredEnv: ['OPENAI_BASE_URL'],
  modelHosts: ['api.openai.com', 'chatgpt.com', 'auth.openai.com'],
  credentialPaths: ['~/.codex/auth.json'],
  sharedStatePaths: ['~/.codex'],
};

/** The env var that carries the site MCP server's bearer token (named in the MCP config, never in argv). */
export const SITE_TOKEN_ENV = 'UNCAGE_SITE_MCP_TOKEN';
/** Default timeout of each JSON-RPC request to the app-server. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** How long a `model/list` answer is reused. */
const MODELS_TTL_MS = 10 * 60_000;
/** After a failed model-list read, don't try again for this long. */
const MODELS_RETRY_MS = 60_000;
/** Each request of the model-list read gives up after this long (keeps the previous list). */
const MODELS_TIMEOUT_MS = 15_000;
/** `model/list` is followed for at most this many pages of `MODEL_LIST_LIMIT`. */
const MODEL_LIST_MAX_PAGES = 10;
const MODEL_LIST_LIMIT = 100;

export const DECLINED_REJECTION = 'Uncage does not answer this request.';

export type CodexRuntimeOptions = {
  /** How to start `codex` (`app-server`, `--version`, `login status` are appended); default `codex` on PATH. */
  executable?: SpawnSpec;
  /** Runs `--version` / `login status` for `probe()` (tests). */
  execFile?: ExecFile;
  /** Timeout of each JSON-RPC request to the app-server; default `REQUEST_TIMEOUT_MS`. */
  requestTimeoutMs?: number;
  /** How long Codex may linger after the turn ended before it is killed; default `LINGER_KILL_MS` (tests). */
  lingerKillMs?: number;
};

const ABORTED = Symbol('aborted');

/** Resolves with the promise's value, or ABORTED as soon as the signal fires. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.resolve(ABORTED);
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** A single-consumer async queue. */
function createQueue<T>() {
  const items: T[] = [];
  let wake: (() => void) | undefined;
  return {
    push(item: T): void {
      items.push(item);
      wake?.();
      wake = undefined;
    },
    drain(): T[] {
      return items.splice(0);
    },
    async next(): Promise<T> {
      while (items.length === 0) await new Promise<void>((r) => (wake = r));
      return items.shift()!;
    },
  };
}

type Incoming =
  | { kind: 'notification'; method: string; params: unknown }
  | { kind: 'request'; method: string; params: unknown; respond(result: Promise<unknown>): void }
  | { kind: 'exit' }
  | { kind: 'wake' };

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/**
 * What the model-list read inherits from the agent's env (it runs outside any run, as the user):
 * the OS basics, proxy and CA settings, the user's `CODEX_HOME` and Codex's own credential and
 * provider vars. Nothing else.
 */
const MODEL_PROBE_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
  ...CODEX_META.credentialEnv,
  ...CODEX_META.requiredEnv,
];

/** The entries of `env` named in `MODEL_PROBE_ENV` (case-insensitively on Windows). */
export function modelProbeEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const fold = (k: string): string => (platform === 'win32' ? k.toUpperCase() : k);
  const wanted = new Set(MODEL_PROBE_ENV.map(fold));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && wanted.has(fold(k))) out[k] = v;
  return out;
}

/**
 * How to start `codex app-server` from `exe`. On Windows a `.cmd` install runs through
 * `cmd.exe /d /s /c "<line>"`: `app-server` goes inside that quoted line (`withArgs`).
 */
export function appServerSpec(exe: SpawnSpec): SpawnSpec {
  return withArgs(exe, ['app-server']);
}

/** `codex` on PATH, startable without a shell; null when it is not found (or cannot be started safely). */
async function findCodex(): Promise<SpawnSpec | null> {
  const r = await resolveCommand('codex').catch(() => null);
  return r && { file: r.file, args: r.args };
}


/** What a granted `item/permissions/requestApproval` answers: exactly what was requested. */
function granted(p: PermissionsRequestApprovalParams['permissions']): GrantedPermissionProfile {
  return { ...(p.network && { network: p.network }), ...(p.fileSystem && { fileSystem: p.fileSystem }) };
}

/**
 * Every approval goes to the client (the host), never to Codex's reviewer subagent, whatever the
 * user's `approvals_reviewer` says (I4).
 */
export const APPROVALS_REVIEWER = 'user' as const;

/**
 * The per-thread config overrides. `web_search: 'disabled'`: Codex's native web search runs on the
 * model side without asking and outside the sandbox's network flag and the proxy; the site's
 * network path is approved shell and site tools. The site MCP server, when tools are offered, with
 * its bearer token named by env var (never in argv or on the wire) and Codex's own per-call
 * approval off (`approve`): the host's callSiteTool guards, confirms and audits every call.
 */
export function codexConfig(mcp: SiteMcpEndpoint | null): { [key: string]: JsonValue } {
  return {
    web_search: 'disabled',
    ...(mcp && { mcp_servers: { [SITE_SERVER]: { url: mcp.url, bearer_token_env_var: SITE_TOKEN_ENV, default_tools_approval_mode: 'approve' } } }),
  };
}

/**
 * An MCP elicitation that is Codex asking to approve a call to the site server's tool. False when
 * the run configured no site server (`siteConfigured`): the name could then be a user's own server.
 */
export function isSiteToolApproval(params: unknown, siteConfigured: boolean): boolean {
  if (!siteConfigured) return false;
  const p = params as Partial<McpServerElicitationRequestParams> | null;
  const meta = p?._meta as { codex_approval_kind?: unknown } | null | undefined;
  return p?.serverName === SITE_SERVER && meta?.codex_approval_kind === 'mcp_tool_call';
}

/** The answer to a server request nobody will handle any more (the run ended): never leave Codex blocked. */
function unanswered(method: string): Promise<unknown> {
  switch (method) {
    case SERVER_REQUEST.commandApproval:
    case SERVER_REQUEST.fileChangeApproval:
      return Promise.resolve({ decision: 'cancel' });
    case SERVER_REQUEST.permissionsApproval:
      return Promise.resolve({ permissions: {}, scope: 'turn' } satisfies PermissionsRequestApprovalResponse);
    case SERVER_REQUEST.legacyExecCommandApproval:
    case SERVER_REQUEST.legacyApplyPatchApproval:
      return Promise.resolve({ decision: { denied: { rejection: DECLINED_REJECTION } } } satisfies LegacyApprovalResponse);
    case SERVER_REQUEST.mcpElicitation:
      return Promise.resolve({ action: 'decline', content: null, _meta: null } satisfies McpServerElicitationRequestResponse);
    default:
      return Promise.reject(new JsonRpcError(method, METHOD_NOT_FOUND, `Unsupported request: ${method}`));
  }
}

/** The Codex runtime (`codex app-server`, one process per run) on the 1.0 contract. */
export function createCodexRuntime(o: CodexRuntimeOptions = {}): Runtime {
  const requestTimeoutMs = o.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const lingerKillMs = o.lingerKillMs ?? LINGER_KILL_MS;
  const clientInfo: InitializeParams['clientInfo'] = { name: 'uncage', title: 'Uncage', version: pkg.version };
  const executable = async (): Promise<SpawnSpec | null> => o.executable ?? (await findCodex());

  let models = [DEFAULT_MODEL];
  /** True once `models` came from a successful `model/list`. */
  let modelsAuthoritative = false;
  /** When the model list may be read again (cache expiry, or back-off after a failure). */
  let modelsStaleAt = -Infinity;
  let modelsInflight: Promise<void> | undefined;

  /** Reads `model/list` (paged, hidden models dropped) from a short-lived app-server; keeps the current list on any error. */
  async function loadModels(): Promise<void> {
    const exe = await executable();
    if (exe === null) {
      modelsStaleAt = Date.now() + MODELS_RETRY_MS;
      return;
    }
    let spec: SpawnSpec;
    try {
      spec = appServerSpec(exe);
    } catch {
      modelsStaleAt = Date.now() + MODELS_RETRY_MS;
      return;
    }
    // B12: the probe runs outside any run. It only sends `initialize` and `model/list` (no thread),
    // so the user's `mcp_servers` are not started; Codex has no config override that clears them, and
    // the probe keeps the user's CODEX_HOME so `model/list` can see their login. Not checked against a
    // live CLI (none installed here).
    const child = spawnRun(spec, { cwd: tmpdir(), env: modelProbeEnv(process.env), wrap: null });
    const peer = new JsonRpcPeer(child, { requestTimeoutMs: MODELS_TIMEOUT_MS });
    try {
      await peer.request(CLIENT.initialize, { clientInfo, capabilities: null } satisfies InitializeParams);
      peer.notify(CLIENT.initialized, {});
      const data: Model[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MODEL_LIST_MAX_PAGES; page++) {
        const params: ModelListParams = { limit: MODEL_LIST_LIMIT, ...(cursor !== null && { cursor }) };
        const res: ModelListResponse = await peer.request<ModelListResponse>(CLIENT.modelList, params);
        data.push(...res.data);
        cursor = res.nextCursor;
        if (!cursor) break;
      }
      models = toModelOptions(data);
      modelsAuthoritative = true;
      modelsStaleAt = Date.now() + MODELS_TTL_MS;
    } catch {
      modelsStaleAt = Date.now() + MODELS_RETRY_MS;
    } finally {
      peer.end();
      void killTree(child, KILL_GRACE_MS);
    }
  }

  async function capabilities(): Promise<RuntimeCapabilities> {
    if (Date.now() >= modelsStaleAt) {
      modelsInflight ??= loadModels().finally(() => {
        modelsInflight = undefined;
      });
      await modelsInflight;
    }
    return codexCapabilities({ models, modelsAuthoritative });
  }

  async function* run(input: RunInput, ctx: RunContext): AsyncGenerator<RuntimeEvent> {
    if (ctx.signal.aborted) return;
    const { exec, settings } = input;
    const exe = await executable();
    if (exe === null) return yield runFailed('runtime_unavailable', 'Codex was not found');

    const notImage = input.attachments.find((a) => !a.mediaType.startsWith('image/'));
    if (notImage) return yield runFailed('invalid_request', `Codex accepts only image attachments (${notImage.mediaType})`);
    const mcp = input.siteTools.tools.length > 0 ? input.siteTools.mcp : null;
    if (input.siteTools.tools.length > 0 && mcp === null) return yield runFailed('invalid_request', 'Codex needs the site MCP server to offer site tools');
    // The scratch dir is per run, so every run (resumed or not) gets its skills and their paths afresh.
    let preamble = '';
    try {
      if (input.skills.length > 0) preamble = skillsPreamble(input.skills, await materializeSkills(join(exec.scratchDir, 'skills'), input.skills));
    } catch (err) {
      return yield runFailed('invalid_request', `Could not write the site skills: ${errMessage(err)}`);
    }
    if (ctx.signal.aborted) return;

    const tier = codexTier(input.permission, exec);
    const resuming = input.nativeRef !== undefined;
    const env: Record<string, string> = {
      ...exec.env,
      ...(exec.stateDir !== null && { CODEX_HOME: exec.stateDir }),
      ...(mcp && { [SITE_TOKEN_ENV]: mcp.token }),
    };
    let spec: SpawnSpec;
    try {
      spec = appServerSpec(exe);
    } catch (err) {
      return yield runFailed('runtime_unavailable', `Codex could not be started: ${errMessage(err)}`);
    }
    const child = spawnRun(spec, { cwd: exec.workspace, env, wrap: exec.wrap });
    const peer = new JsonRpcPeer(child, { requestTimeoutMs });
    const queue = createQueue<Incoming>();
    /** Fires once the run is over (terminal event, abort or early stop): pending approvals answer `cancel`. */
    const done = new AbortController();
    const settled = AbortSignal.any([ctx.signal, done.signal]);
    const map = createMapper({ cancelled: () => ctx.signal.aborted, siteServer: mcp ? SITE_SERVER : null });
    peer.onNotification((method, params) => queue.push({ kind: 'notification', method, params }));
    // Queued with the notifications so a request is handled after the item/started before it.
    peer.onRequest((method, params) => (settled.aborted ? unanswered(method) : new Promise((respond) => queue.push({ kind: 'request', method, params, respond }))));
    peer.onExit(() => queue.push({ kind: 'exit' }));

    let threadId: string | undefined;
    let turnId: string | undefined;
    /** Answers every request still queued and stops accepting new ones. */
    const settle = (): void => {
      done.abort();
      for (const item of queue.drain()) if (item.kind === 'request') item.respond(unanswered(item.method));
    };
    /** After the turn ended: close stdin so Codex exits, and kill it if it lingers. */
    const finish = (): void => {
      settle();
      peer.end();
      killTreeAfter(child, lingerKillMs);
    };
    let stopped = false;
    /** On abort (or an early stop): interrupt the turn, close stdin, kill after `KILL_GRACE_MS`. */
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      settle();
      if (threadId !== undefined && turnId !== undefined && !peer.closed) {
        peer.request(CLIENT.turnInterrupt, { threadId, turnId } satisfies TurnInterruptParams).catch(() => undefined);
      }
      peer.end();
      killTreeAfter(child, KILL_GRACE_MS);
    };
    const onAbort = (): void => {
      stop();
      queue.push({ kind: 'wake' });
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    /** The terminal event for a failed setup request. */
    const failure = (err: unknown, step: 'initialize' | 'thread' | 'turn'): RuntimeEvent => {
      if (peer.spawnError) {
        return isNotFound(peer.spawnError)
          ? runFailed('runtime_unavailable', 'Codex was not found')
          : runFailed('runtime_unavailable', `Codex could not be started: ${errMessage(peer.spawnError)}`);
      }
      const message = errMessage(err);
      if (step === 'thread' && resuming && err instanceof JsonRpcError && isResumeNotFound(message)) return runFailed('native_session_lost', message);
      if (peer.closed) return runFailed('runtime_disconnected', `Codex exited during ${step}: ${message}`);
      return runFailed('runtime_error', message);
    };

    /** Asks the host; `cancel` once the run is over. */
    const ask = async (req: ApprovalRequest): Promise<'accept' | 'decline' | 'cancel'> => {
      const answer = await untilAborted(ctx.requestApproval(req), settled).catch(() => 'deny' as const);
      return answer === ABORTED ? 'cancel' : answer === 'allow' ? 'accept' : 'decline';
    };
    const unsupported = (method: string, what: string): RuntimeEvent => ({ type: 'warning', code: 'unsupported_request', message: `Codex sent ${method}; ${what}` });

    /** Answers one server request; returns the events it adds (warnings). */
    const handle = (item: Extract<Incoming, { kind: 'request' }>): RuntimeEvent[] => {
      switch (item.method) {
        case SERVER_REQUEST.commandApproval: {
          const p = item.params as CommandExecutionRequestApprovalParams;
          const command = str(p.command);
          const host = p.networkApprovalContext?.host;
          // `read` runs Codex read-only: a command escalation asks to run outside that sandbox
          // (where it could write anything), so it is refused without asking. Network-only
          // approvals are still asked, like Claude's web tools under `read`.
          if (input.permission === 'read' && p.networkApprovalContext == null) {
            item.respond(Promise.resolve({ decision: 'decline' }));
            return [];
          }
          const description = str(p.reason);
          const approvalId = str(p.approvalId);
          const title =
            host !== undefined
              ? `Network access to ${host}`
              : p.kind === 'writeStdin'
                ? 'Send input to a running command'
                : (command ?? map.tool(p.itemId)?.title ?? 'Run a command');
          const extensions = {
            ...(host !== undefined && { host }),
            ...(p.kind !== undefined && { approvalKind: p.kind }),
            ...(approvalId !== undefined && { approvalId }),
          };
          item.respond(
            ask({
              toolId: p.itemId,
              kind: host !== undefined ? 'network' : 'shell',
              title,
              ...(host !== undefined && { host }),
              ...(command !== undefined && { command }),
              ...(description !== undefined && { description }),
              ...(Object.keys(extensions).length > 0 && { extensions }),
            }).then((decision) => ({ decision })),
          );
          return [];
        }
        case SERVER_REQUEST.fileChangeApproval: {
          const p = item.params as FileChangeRequestApprovalParams;
          // `read` never edits: refused without asking.
          if (input.permission === 'read') {
            item.respond(Promise.resolve({ decision: 'decline' }));
            return [];
          }
          const tool = map.tool(p.itemId);
          const path = (tool?.input as { paths?: string[] } | undefined)?.paths?.[0];
          const description = str(p.reason);
          item.respond(
            ask({
              toolId: p.itemId,
              kind: 'edit',
              title: tool?.title ?? 'Edit files',
              ...(path !== undefined && { path }),
              ...(description !== undefined && { description }),
            }).then((decision) => ({ decision })),
          );
          return [];
        }
        case SERVER_REQUEST.permissionsApproval: {
          const p = item.params as PermissionsRequestApprovalParams;
          const deny: PermissionsRequestApprovalResponse = { permissions: {}, scope: 'turn' };
          // `read` never gains write access: refused without asking.
          if (input.permission === 'read' && (p.permissions.fileSystem?.write?.length ?? 0) > 0) {
            item.respond(Promise.resolve(deny));
            return [];
          }
          const description = str(p.reason);
          const requested = JSON.stringify(p.permissions);
          item.respond(
            ask({
              toolId: p.itemId,
              kind: 'other',
              title: 'Additional sandbox permissions',
              ...(description !== undefined && { description }),
              ...(requested.length <= 4096 && { extensions: { permissions: JSON.parse(requested) as JsonValue } }),
            }).then((decision): PermissionsRequestApprovalResponse => (decision === 'accept' ? { permissions: granted(p.permissions), scope: 'turn' } : deny)),
          );
          return [];
        }
        case SERVER_REQUEST.mcpElicitation:
          // Codex's own approval of a site tool call (a fallback: `default_tools_approval_mode`
          // already turns it off). Accepted without asking: the host's callSiteTool guards,
          // confirms and audits the call itself, so asking here would ask twice.
          if (isSiteToolApproval(item.params, mcp !== null)) {
            item.respond(Promise.resolve({ action: 'accept', content: null, _meta: null } satisfies McpServerElicitationRequestResponse));
            return [];
          }
          item.respond(unanswered(item.method));
          return [unsupported(item.method, 'declined')];
        case SERVER_REQUEST.legacyExecCommandApproval:
        case SERVER_REQUEST.legacyApplyPatchApproval:
          item.respond(unanswered(item.method));
          return [unsupported(item.method, 'declined')];
        default:
          // item/tool/requestUserInput, item/tool/call (dynamic tools), auth refresh, attestation, …
          item.respond(unanswered(item.method));
          return [unsupported(item.method, 'answered method-not-found')];
      }
    };

    let ended = false;
    try {
      const call = <T>(p: Promise<T>): Promise<T | typeof ABORTED> => untilAborted(p, ctx.signal);

      try {
        if ((await call(peer.request(CLIENT.initialize, { clientInfo, capabilities: null } satisfies InitializeParams))) === ABORTED) return;
        peer.notify(CLIENT.initialized, {});
      } catch (err) {
        ended = true;
        finish();
        return yield failure(err, 'initialize');
      }

      const policy = {
        cwd: exec.workspace,
        approvalPolicy: tier.approvalPolicy,
        approvalsReviewer: APPROVALS_REVIEWER,
        sandbox: tier.sandbox,
        config: codexConfig(mcp),
      };
      let thread: ThreadStartResponse | typeof ABORTED;
      try {
        thread = await call(
          resuming
            ? peer.request<ThreadStartResponse>(CLIENT.threadResume, { threadId: input.nativeRef!, ...policy } satisfies ThreadResumeParams)
            : peer.request<ThreadStartResponse>(CLIENT.threadStart, policy satisfies ThreadStartParams),
        );
      } catch (err) {
        ended = true;
        finish();
        return yield failure(err, 'thread');
      }
      if (thread === ABORTED) return;
      threadId = thread.thread.id;
      map.threadId = threadId;
      yield { type: 'session.ref', ref: threadId };

      const text = preamble === '' ? input.prompt : `${preamble}\n\n${input.prompt}`;
      const model = typeof settings.model === 'string' && settings.model !== '' && settings.model !== DEFAULT_MODEL.id ? settings.model : undefined;
      const effort = typeof settings.effort === 'string' && CODEX_EFFORTS.includes(settings.effort) ? settings.effort : undefined;
      const turnParams: TurnStartParams = {
        threadId,
        input: [
          ...input.attachments.map((a): UserInput => ({ type: 'localImage', path: a.path })),
          { type: 'text', text, text_elements: [] },
        ],
        approvalPolicy: tier.approvalPolicy,
        approvalsReviewer: APPROVALS_REVIEWER,
        sandboxPolicy: tier.sandboxPolicy,
        ...(model !== undefined && { model }),
        ...(effort !== undefined && { effort }),
      };
      let turn: TurnStartResponse | typeof ABORTED;
      try {
        turn = await call(peer.request<TurnStartResponse>(CLIENT.turnStart, turnParams));
      } catch (err) {
        ended = true;
        finish();
        return yield failure(err, 'turn');
      }
      if (turn === ABORTED) return;
      turnId = turn.turn.id;
      map.turnId = turnId;

      for (;;) {
        const item = await queue.next();
        if (ctx.signal.aborted) return;
        if (item.kind === 'wake') continue;
        if (item.kind === 'request') {
          for (const e of handle(item)) yield e;
          continue;
        }
        if (item.kind === 'exit') {
          ended = true;
          finish();
          for (const e of map.flush()) yield e;
          return yield runFailed('runtime_disconnected', 'Codex exited before the turn finished');
        }
        for (const event of map.notification(item.method, item.params)) {
          if (event.type === 'run.ended') {
            ended = true;
            finish();
            return yield event;
          }
          yield event;
        }
        // An interrupted turn after our cancel maps to nothing: the abort path has already stopped Codex.
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      if (!ended) {
        // Aborted, or the consumer stopped early: stop Codex and wait for it to exit (SIGTERM after
        // `KILL_GRACE_MS`, SIGKILL after another), so the run ends only once its backend is gone.
        stop();
        await waitExit(child, STOP_WAIT_MS);
      } else {
        // Ended: stdin is closed and Codex exits by itself; the run ends once it did (killed after
        // lingering `lingerKillMs`).
        await waitExit(child, lingerKillMs + KILL_GRACE_MS + 1000);
      }
    }
  }

  return {
    meta: CODEX_META,
    probe: async () => probeCodex(await executable(), o.execFile),
    capabilities,
    run,
  };
}
