import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  methods,
  RequestError,
  type InitializeResponse,
  type McpServer,
  type NewSessionResponse,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionModeState,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';
import type {
  ApprovalRequest,
  RunContext,
  RunInput,
  Runtime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeMeta,
  RuntimeProbe,
  SpawnSpec,
} from '@uncage/protocol';
import { KILL_GRACE_MS, LINGER_KILL_MS, STOP_WAIT_MS, killTreeAfter, resolveCommand, waitExit } from '@uncage/protocol/node';
import { CANCELLED, NO_ALLOW_ONCE_WARNING, permissionDecision, toPermissionResponse } from './approvals.js';
import { siteMcpServer } from './bridge.js';
import { createAcpMapper, runFailed, withExtensions } from './map.js';
import { ACP_PRESETS, acpPreset, CUSTOM_META, type AcpPreset } from './presets.js';
import { AcpExitError, AcpProtocolError, initializeAgent, startAcpAgent, type AcpAgentProcess } from './process.js';
import { toPromptBlocks, unsupportedAttachment } from './prompt.js';
import { runSkillsPreamble } from './skills.js';
import { acpPermissions, acpTier, isKnownMode, looseness, TIER_MODES } from './tiers.js';

/** The shared process-tree timings (`@uncage/protocol/node`). */
export { KILL_GRACE_MS, LINGER_KILL_MS };

/** Spawn + `initialize` must finish within this long. */
export const HANDSHAKE_TIMEOUT_MS = 15_000;
/** Timeout of `session/new`, `session/resume` and `session/set_mode`. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** `session/load` replays the whole conversation first: it gets longer. */
export const LOAD_TIMEOUT_MS = 300_000;
/** Largest attachment a run accepts. */
export const ACP_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** ACP's "authentication required" JSON-RPC error code. */
export const AUTH_REQUIRED_CODE = -32000;

/** After a failed handshake for `capabilities()`, don't try again for this long. */
const HANDSHAKE_RETRY_MS = 60_000;

export const ACP_ID_PATTERN = /^acp-[a-z][a-z0-9-]{0,31}$/;

export type AcpRuntimeOptions = {
  /** Runtime id, `acp-<name>`. */
  id: string;
  displayName: string;
  /** How to start the agent: a `SpawnSpec`, or an argv whose first entry is found on PATH (without a shell). */
  command: SpawnSpec | string[];
  /** Added to the agent's env (declared as env additions; `exec.env` stays the base and wins for `PATH`, `HOME`, `NODE_EXTRA_CA_CERTS` and every proxy variable, in any case). */
  env?: Record<string, string>;
  /** The preset whose `meta` facts (state env, credentials, hosts) apply; none: a custom agent. */
  preset?: AcpPreset['id'];
  /**
   * How site tools reach the agent: `auto` declares the run's site MCP server as `http` when the
   * agent supports it, else through the bundled stdio bridge; `off` offers no site tools. Default `auto`.
   */
  mcp?: 'auto' | 'http' | 'stdio' | 'off';
  /** Spawn + `initialize` timeout; default `HANDSHAKE_TIMEOUT_MS`. */
  handshakeTimeoutMs?: number;
  /** Timeout of the session setup requests; default `REQUEST_TIMEOUT_MS` (tests). */
  requestTimeoutMs?: number;
  /** How long the agent may linger after the turn ended before it is killed; default `LINGER_KILL_MS` (tests). */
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

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Lets every message already read from the agent reach its handler (SDK dispatch is microtask-based). */
const settleIo = (): Promise<void> => new Promise((r) => setImmediate(r));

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
  | { kind: 'update'; update: SessionUpdate }
  | { kind: 'permission'; req: RequestPermissionRequest; signal: AbortSignal; respond(r: RequestPermissionResponse): void }
  | { kind: 'stop'; response: PromptResponse }
  | { kind: 'error'; err: unknown }
  | { kind: 'exit' }
  | { kind: 'wake' };

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** The JSON-RPC error code of a failed request (`RequestError`, or any error with a numeric `code`). */
const rpcCode = (e: unknown): number | undefined => {
  if (e instanceof RequestError) return e.code;
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : undefined;
};
/** ACP's (JSON-RPC) "resource not found" error code. */
export const RESOURCE_NOT_FOUND_CODE = -32002;
/** Whether a failed `session/resume` / `session/load` says the session does not exist. */
export function isSessionNotFound(e: unknown): boolean {
  if (rpcCode(e) === RESOURCE_NOT_FOUND_CODE) return true;
  const text = `${errMessage(e)} ${JSON.stringify((e as { data?: unknown } | null)?.data ?? '')}`;
  return /\b(session|conversation)\b.*\b(not found|does not exist|no longer exists)\b|\b(no such|unknown) (session|conversation)\b/i.test(text);
}
const isNotFound = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || (process.platform === 'win32' && code === 'EINVAL');
};
const exitedOf = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

/**
 * What the handshake behind `probe()` / `capabilities()` inherits from the agent's env (it runs
 * outside any run, as the user): the OS basics, proxy and CA settings, and the runtime's own state,
 * credential and provider vars. Nothing else.
 */
const PROBE_ENV = [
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
];

/** What a run's environment owns: the operator's / preset's `env` never sets or overrides these (B9). */
const RUN_OWNED_ENV = new Set(['PATH', 'HOME', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);

/** `env` without `RUN_OWNED_ENV` (any case: Windows ignores case, and tools read both proxy spellings). */
export function withoutRunOwnedEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !RUN_OWNED_ENV.has(k.toUpperCase())));
}

/** The entries of `env` named in `PROBE_ENV` or `extra` (case-insensitively on Windows). */
export function probeEnv(env: NodeJS.ProcessEnv, extra: string[], platform: NodeJS.Platform = process.platform): Record<string, string> {
  const fold = (k: string): string => (platform === 'win32' ? k.toUpperCase() : k);
  const wanted = new Set([...PROBE_ENV, ...extra].map(fold));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && wanted.has(fold(k))) out[k] = v;
  return out;
}

/** The capabilities for an agent's `initialize` answer (null: not known yet) and the session modes last seen. */
export function acpCapabilities(
  init: InitializeResponse | null,
  modes: readonly string[] | null,
  mcp: NonNullable<AcpRuntimeOptions['mcp']>,
  preset?: AcpPreset,
): RuntimeCapabilities {
  // Only a preset whose own permission rules Uncage pins (`sessionMeta`) can be exact: any other
  // agent may run commands or edits its own rules allow, whatever its session mode.
  const pinned = preset?.sessionMeta !== undefined;
  const caps = init?.agentCapabilities ?? {};
  const resume = caps.loadSession === true || Boolean(caps.sessionCapabilities?.resume);
  const unsupported: Record<string, string> = {};
  if (mcp === 'off') unsupported.siteTools = 'site tools are turned off for this ACP agent (mcp: off)';
  if (!resume) {
    unsupported.resume = init ? 'the agent supports neither session/load nor session/resume' : 'unknown until the agent answers initialize';
  }
  return {
    siteTools: mcp === 'off' ? 'none' : 'mcp-http',
    approvals: true,
    resume,
    cancel: true,
    // ACP has no skills: they go into the prompt, with their files under the run's scratch dir.
    skills: 'prompt',
    attachments: { images: caps.promptCapabilities?.image === true, files: caps.promptCapabilities?.embeddedContext === true, maxBytes: ACP_MAX_ATTACHMENT_BYTES },
    models: [],
    modelsAuthoritative: false,
    efforts: [],
    permissions: acpPermissions(modes, pinned),
    // An ACP agent may run commands without asking (its own rules), has no sandbox Uncage controls,
    // loads its own settings from the workspace, and its proxy support is unknown.
    enforcement: { shellNone: false, innerSandbox: 'none', settingsInjectionSafe: false, proxyEnv: false },
    unsupported,
    ...(!pinned && {
      extensions: {
        permissionsNote: "not exact: the agent's own settings and rules decide what it does without asking (Uncage answers only what it asks)",
      },
    }),
  };
}

/** Any agent that speaks the Agent Client Protocol (stable v1) over stdio, one process per run, on the 1.0 contract. */
export function createAcpRuntime(o: AcpRuntimeOptions): Runtime {
  if (!ACP_ID_PATTERN.test(o.id)) throw new Error(`Invalid ACP runtime id "${o.id}": expected acp-<name> matching ${String(ACP_ID_PATTERN)}.`);
  const argv = Array.isArray(o.command) ? o.command : null;
  if (argv !== null && (argv.length === 0 || !argv[0])) throw new Error(`ACP runtime ${o.id}: command must not be empty.`);
  const preset = o.preset === undefined ? undefined : acpPreset(o.preset);
  if (o.preset !== undefined && preset === undefined) throw new Error(`ACP runtime ${o.id}: unknown preset "${o.preset}".`);
  const meta: RuntimeMeta = { id: o.id, displayName: o.displayName, ...structuredClone(preset?.meta ?? CUSTOM_META) };
  const extraEnv = o.env ?? {};
  const mcpMode = o.mcp ?? 'auto';
  const handshakeTimeoutMs = o.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const requestTimeoutMs = o.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const lingerKillMs = o.lingerKillMs ?? LINGER_KILL_MS;
  const commandName = argv?.[0] ?? (o.command as SpawnSpec).file;
  const notFound = `${o.displayName} was not found (${commandName})${preset ? `; install it: ${preset.installHint}` : ''}`;

  /** The agent's command, startable without a shell; null when it is not found (or cannot be started safely). */
  async function executable(): Promise<SpawnSpec | null> {
    if (argv === null) return o.command as SpawnSpec;
    const r = await resolveCommand(argv[0]!, argv.slice(1)).catch(() => null);
    return r && { file: r.file, args: r.args };
  }

  let handshake: InitializeResponse | null = null;
  /** The session mode ids the agent last offered (null: no session seen yet). */
  let modesSeen: string[] | null = null;
  let handshakeStaleAt = -Infinity;
  let handshakeInflight: Promise<InitializeResponse> | undefined;

  /** Spawns the agent outside any run, completes `initialize`, kills it; caches the answer. */
  async function doHandshake(): Promise<InitializeResponse> {
    const exe = await executable();
    if (exe === null) throw Object.assign(new Error(notFound), { code: 'ENOENT' });
    const env = { ...probeEnv(process.env, [...meta.credentialEnv, ...meta.requiredEnv, ...(meta.stateEnv ? [meta.stateEnv] : [])]), ...extraEnv };
    const p = startAcpAgent(exe, {
      cwd: tmpdir(),
      env,
      wrap: null,
      handlers: { onUpdate: () => undefined, onPermission: async () => CANCELLED },
    });
    try {
      const init = await initializeAgent(p, handshakeTimeoutMs);
      handshake = init;
      return init;
    } finally {
      p.end();
      void p.kill(KILL_GRACE_MS);
    }
  }

  function handshakeOnce(): Promise<InitializeResponse> {
    handshakeInflight ??= doHandshake()
      .then(
        (init) => {
          handshakeStaleAt = Infinity;
          return init;
        },
        (err: unknown) => {
          handshakeStaleAt = Date.now() + HANDSHAKE_RETRY_MS;
          throw err;
        },
      )
      .finally(() => {
        handshakeInflight = undefined;
      });
    return handshakeInflight;
  }

  async function probe(): Promise<RuntimeProbe> {
    try {
      const init = await handshakeOnce();
      const version = init.agentInfo?.version;
      // ACP has no login query: a missing login shows as auth_required on the first run.
      return { available: true, ...(version && { version }), login: 'unknown' };
    } catch (err) {
      if (isNotFound(err)) return { available: false, login: 'unknown', reason: `${o.displayName} was not found (${commandName})`, ...(preset && { hint: preset.installHint }) };
      const reason = err instanceof AcpProtocolError ? err.message : `${o.displayName} failed to start: ${errMessage(err)}`;
      return { available: false, login: 'unknown', reason, ...(preset && { hint: preset.installHint }) };
    }
  }

  async function capabilities(): Promise<RuntimeCapabilities> {
    if (handshake === null && Date.now() >= handshakeStaleAt) await handshakeOnce().catch(() => undefined);
    return acpCapabilities(handshake, modesSeen, mcpMode, preset);
  }

  function authMessage(init: InitializeResponse | null): string {
    const names = (init?.authMethods ?? []).map((m) => m.name).filter(Boolean);
    return names.length
      ? `${o.displayName} requires authentication: sign in (${names.join(' or ')}) in a terminal, then retry.`
      : `${o.displayName} requires authentication: sign in in a terminal, then retry.`;
  }

  async function* run(input: RunInput, ctx: RunContext): AsyncGenerator<RuntimeEvent> {
    if (ctx.signal.aborted) return;
    const { exec } = input;
    const exe = await executable();
    if (exe === null) return yield runFailed('runtime_unavailable', notFound);

    const tools = input.siteTools.tools;
    if (tools.length > 0 && mcpMode === 'off') return yield runFailed('invalid_request', `${o.displayName} has site tools turned off (mcp: off)`);
    const endpoint = tools.length > 0 ? input.siteTools.mcp : null;
    if (tools.length > 0 && endpoint === null) return yield runFailed('invalid_request', `${o.displayName} needs the site MCP server to offer site tools`);
    const siteTools: ReadonlySet<string> = new Set(endpoint ? tools.map((t) => t.name) : []);
    let preamble: string;
    try {
      preamble = await runSkillsPreamble(exec.scratchDir, input.skills);
    } catch (err) {
      return yield runFailed('invalid_request', `Could not write the site skills: ${errMessage(err)}`);
    }
    if (ctx.signal.aborted) return;

    let workspace: string;
    try {
      workspace = realpathSync(exec.workspace);
    } catch (err) {
      return yield runFailed('runtime_error', `The workspace cannot be resolved: ${errMessage(err)}`);
    }

    const env: Record<string, string> = {
      ...exec.env,
      ...withoutRunOwnedEnv(extraEnv),
      ...(exec.stateDir !== null && meta.stateEnv !== null && { [meta.stateEnv]: exec.stateDir }),
    };
    const queue = createQueue<Incoming>();
    /** Fires once the run is over (terminal event, abort or early stop): permission requests answer `cancelled`. */
    const done = new AbortController();
    const settled = AbortSignal.any([ctx.signal, done.signal]);
    /** `session/load` is replaying the conversation: its updates are dropped. */
    let replaying = false;
    const agent: AcpAgentProcess = startAcpAgent(exe, {
      cwd: exec.workspace,
      env,
      wrap: exec.wrap,
      handlers: {
        onUpdate: (n) => {
          if (!replaying) queue.push({ kind: 'update', update: n.update });
        },
        onPermission: (req, signal) =>
          settled.aborted || replaying ? Promise.resolve(CANCELLED) : new Promise((respond) => queue.push({ kind: 'permission', req, signal, respond })),
      },
    });
    // After the messages already read have reached the queue.
    void agent.exited.then(() => settleIo()).then(() => queue.push({ kind: 'exit' }));

    const map = createAcpMapper({ newId: () => randomUUID(), siteTools });
    /** Answers of permission requests still waiting on the host; answered `cancelled` when the run ends. */
    const pending = new Set<(r: RequestPermissionResponse) => void>();
    let sessionId: string | undefined;
    let prompting = false;

    /** Answers every permission request still waiting (asked or queued) with `cancelled`. */
    const settle = (): void => {
      done.abort();
      for (const respond of pending) respond(CANCELLED);
      pending.clear();
      for (const item of queue.drain()) if (item.kind === 'permission') item.respond(CANCELLED);
    };
    /** After the turn ended: close stdin so the agent exits, and kill it if it lingers. */
    const finish = (): void => {
      settle();
      agent.end();
      killTreeAfter(agent.child, lingerKillMs);
    };
    let stopped = false;
    /** On abort (or an early stop): `session/cancel` after the pending answers, close stdin, kill after `KILL_GRACE_MS`. */
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      settle();
      const sid = sessionId;
      const cancel = prompting && sid !== undefined && !agent.conn.signal.aborted;
      void settleIo()
        .then(() => (cancel ? agent.conn.agent.notify(methods.agent.session.cancel, { sessionId: sid }) : undefined))
        .catch(() => undefined)
        .finally(() => agent.end());
      killTreeAfter(agent.child, KILL_GRACE_MS);
    };
    const onAbort = (): void => {
      stop();
      queue.push({ kind: 'wake' });
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    const gone = (): boolean => agent.conn.signal.aborted || exitedOf(agent.child);
    /** The terminal event for a failed request. */
    const failure = (err: unknown, step: string, init: InitializeResponse | null): RuntimeEvent => {
      if (rpcCode(err) === AUTH_REQUIRED_CODE) return runFailed('auth_required', authMessage(init));
      if (gone()) return runFailed('runtime_disconnected', `${o.displayName} exited during ${step}: ${errMessage(err)}`);
      return runFailed('runtime_error', `${o.displayName} ${step} failed: ${errMessage(err)}`);
    };

    /** Asks the host; `cancelled` once the run is over or the agent withdrew the request. */
    const ask = async (req: ApprovalRequest, signal: AbortSignal): Promise<'allow' | 'reject' | 'cancelled'> => {
      const answer = await untilAborted(ctx.requestApproval(req), AbortSignal.any([settled, signal])).catch(() => 'deny' as const);
      return answer === ABORTED ? 'cancelled' : answer === 'allow' ? 'allow' : 'reject';
    };

    let ended = false;
    const end = (event: RuntimeEvent): RuntimeEvent => {
      ended = true;
      finish();
      return event;
    };
    try {
      const call = <T>(p: Promise<T>, ms: number, what: string): Promise<T | typeof ABORTED> => untilAborted(withTimeout(p, ms, what), ctx.signal);

      let init: InitializeResponse;
      try {
        const r = await untilAborted(initializeAgent(agent, handshakeTimeoutMs), ctx.signal);
        if (r === ABORTED) return;
        init = r;
        handshake = init;
      } catch (err) {
        if (isNotFound(err)) return yield end(runFailed('runtime_unavailable', notFound));
        if (err instanceof AcpProtocolError) return yield end(runFailed('runtime_unavailable', err.message));
        if (err instanceof AcpExitError) return yield end(runFailed('runtime_disconnected', err.message));
        if (agent.spawnError()) return yield end(runFailed('runtime_unavailable', `${o.displayName} could not be started: ${errMessage(err)}`));
        return yield end(failure(err, 'initialize', null));
      }
      const caps = init.agentCapabilities ?? {};
      const notAccepted = unsupportedAttachment(input.attachments, caps.promptCapabilities);
      if (notAccepted) return yield end(runFailed('invalid_request', `${o.displayName} does not accept this attachment (${notAccepted.mediaType})`));

      const mcpServers: McpServer[] = endpoint && mcpMode !== 'off' ? [siteMcpServer(endpoint, caps.mcpCapabilities, mcpMode)] : [];
      const session = { cwd: exec.workspace, mcpServers, ...(preset?.sessionMeta && { _meta: structuredClone(preset.sessionMeta) }) };
      let modes: SessionModeState | null | undefined;
      const ref = input.nativeRef;
      if (ref !== undefined) {
        const canResume = Boolean(caps.sessionCapabilities?.resume);
        if (!canResume && caps.loadSession !== true) {
          return yield end(runFailed('native_session_lost', `${o.displayName} supports neither session/resume nor session/load`));
        }
        try {
          replaying = !canResume;
          const r = await call(
            canResume
              ? agent.conn.agent.request(methods.agent.session.resume, { sessionId: ref, ...session })
              : agent.conn.agent.request(methods.agent.session.load, { sessionId: ref, ...session }),
            canResume ? requestTimeoutMs : LOAD_TIMEOUT_MS,
            canResume ? 'session/resume' : 'session/load',
          );
          if (r === ABORTED) return;
          await settleIo();
          modes = r.modes;
        } catch (err) {
          // Only a not-found answer means the conversation is gone (the host then forgets the ref);
          // a timeout or any other error keeps the ref for the next run.
          if (rpcCode(err) !== AUTH_REQUIRED_CODE && !gone() && isSessionNotFound(err)) {
            return yield end(runFailed('native_session_lost', `${o.displayName} no longer has this conversation: ${errMessage(err)}`));
          }
          return yield end(failure(err, canResume ? 'session/resume' : 'session/load', init));
        } finally {
          replaying = false;
        }
        sessionId = ref;
      } else {
        let r: NewSessionResponse | typeof ABORTED;
        try {
          r = await call(agent.conn.agent.request(methods.agent.session.new, session), requestTimeoutMs, 'session/new');
        } catch (err) {
          return yield end(failure(err, 'session/new', init));
        }
        if (r === ABORTED) return;
        sessionId = r.sessionId;
        modes = r.modes;
      }
      const sid = sessionId;
      yield { type: 'session.ref', ref: sid };

      // The tier's session mode.
      const offered = modes?.availableModes.map((m) => m.id) ?? [];
      modesSeen = offered;
      const tier = acpTier(input.permission, offered);
      if (exec.shell === 'none' && !tier.autoDenyKinds.includes('execute')) tier.autoDenyKinds.push('execute');
      // Leaving `plan` would take a read run out of its tier.
      if (input.permission === 'read') tier.autoDenyKinds.push('switch_mode');
      /** The loosest mode the run may be in: the tier's preferred mode, or the fallback the tier switched to. */
      const preferred = TIER_MODES[input.permission];
      const bound = tier.mode !== null && looseness(tier.mode) > looseness(preferred) ? tier.mode : preferred;
      let current = modes?.currentModeId;
      if (modes && tier.mode !== null && current !== tier.mode) {
        try {
          const r = await call(agent.conn.agent.request(methods.agent.session.setMode, { sessionId: sid, modeId: tier.mode }), requestTimeoutMs, 'session/set_mode');
          if (r === ABORTED) return;
          current = tier.mode;
        } catch (err) {
          const message = `${o.displayName} did not switch from ${current} to ${tier.mode}: ${errMessage(err)}`;
          // The agent would stay in a looser mode than the tier's (and might not ask at all): refuse.
          if (current === undefined || looseness(current) > looseness(tier.mode)) return yield end(runFailed('policy_denied', message));
          yield { type: 'warning', code: 'acp_set_mode_failed', message };
        }
      } else if (modes && tier.mode === null && current !== undefined && isKnownMode(current) && looseness(current) > looseness(bound)) {
        // A known looser mode and no way back to the tier's mode (nor `default`): refuse. Unknown
        // agent modes are kept: Uncage still answers every permission request they make.
        return yield end(runFailed('policy_denied', `${o.displayName} is in ${current} mode and offers no ${preferred} or default mode to switch to`));
      }

      let blocks;
      try {
        blocks = await toPromptBlocks({ preamble, prompt: input.prompt, attachments: input.attachments });
      } catch (err) {
        return yield end(runFailed('invalid_request', `Could not read an attachment: ${errMessage(err)}`));
      }
      if (ctx.signal.aborted) return;
      prompting = true;
      const request: Promise<PromptResponse> = agent.conn.agent.request(methods.agent.session.prompt, { sessionId: sid, prompt: blocks });
      request.then(
        async (response) => {
          await settleIo();
          queue.push({ kind: 'stop', response });
        },
        async (err: unknown) => {
          await settleIo();
          queue.push({ kind: 'error', err });
        },
      );

      let warnedNoAllowOnce = false;
      /** A read run declined the agent's request to leave plan mode (its plan, if it sent one). */
      let declinedPlanExit: { plan: string | undefined } | undefined;
      for (;;) {
        const item = await queue.next();
        if (ctx.signal.aborted) return;
        switch (item.kind) {
          case 'wake':
            continue;
          case 'permission': {
            for (const e of map.ensureTool(item.req.toolCall)) yield e;
            const id = item.req.toolCall.toolCallId;
            const d = permissionDecision(item.req, { tier, siteTools, workspace, mode: current, known: map.tool(id) });
            if ('cancel' in d) {
              item.respond(CANCELLED);
              if (!warnedNoAllowOnce) {
                warnedNoAllowOnce = true;
                yield { type: 'warning', code: NO_ALLOW_ONCE_WARNING, message: d.cancel };
              }
            } else if ('auto' in d) {
              if (d.auto === 'reject') map.markDeclined(id);
              if (d.auto === 'reject' && input.permission === 'read' && (item.req.toolCall.kind ?? map.tool(id)?.kind) === 'switch_mode') {
                const raw = item.req.toolCall.rawInput !== undefined ? item.req.toolCall.rawInput : map.tool(id)?.input;
                const plan = (raw as { plan?: unknown } | null | undefined)?.plan;
                declinedPlanExit = { plan: typeof plan === 'string' && plan.trim() !== '' ? plan : undefined };
              }
              item.respond(toPermissionResponse(d.auto, item.req.options));
            } else {
              const respond = item.respond;
              pending.add(respond);
              void ask(d.ask, item.signal).then((answer) => {
                // Already answered `cancelled` (abort or end of run): never answer twice.
                if (!pending.delete(respond)) return;
                if (answer === 'reject') map.markDeclined(id);
                respond(toPermissionResponse(answer, item.req.options));
              });
            }
            continue;
          }
          case 'update': {
            const u = item.update;
            if (u.sessionUpdate === 'current_mode_update') {
              current = u.currentModeId;
              // The agent moved itself to a looser mode than the tier allows: stop the run.
              if (looseness(current) > looseness(bound)) {
                for (const e of map.flush()) yield e;
                stop();
                ended = true;
                return yield runFailed('policy_denied', `${o.displayName} switched to ${current} mode, looser than this run allows (${bound})`);
              }
              continue;
            }
            for (const e of map.update(u)) yield e;
            continue;
          }
          case 'stop': {
            const stopReason = item.response.stopReason;
            const events = map.finish(stopReason);
            if (stopReason === 'cancelled' && declinedPlanExit) {
              // Plan mode's answer is the plan: claude-agent-acp ends the turn once leaving plan mode is
              // declined (seen live, Task 9). The read run completes with the plan as its last message.
              for (const e of events) yield e;
              const plan = declinedPlanExit.plan;
              if (plan !== undefined) {
                const messageId = randomUUID();
                yield { type: 'message.started', messageId };
                yield { type: 'message.delta', messageId, text: plan };
                yield { type: 'message.completed', messageId, text: plan };
              }
              yield { type: 'warning', code: 'acp_plan_exit_declined', message: `${o.displayName} asked to leave plan mode; a read run stays in it` };
              const [first, ...rest] = withExtensions({ type: 'run.ended', outcome: 'completed' }, map.usage && { usage: map.usage });
              if (rest.length > 0) yield first!;
              return yield end(rest.at(-1) ?? first!);
            }
            if (stopReason === 'cancelled') {
              // Not cancelled by Uncage (that path returned above): the agent gave up on its own.
              for (const e of events) yield e;
              return yield end(runFailed('runtime_error', `${o.displayName} cancelled the turn`));
            }
            ended = true;
            finish();
            for (const e of events) yield e;
            return;
          }
          case 'exit':
            for (const e of map.flush()) yield e;
            return yield end(runFailed('runtime_disconnected', `${o.displayName} exited before the turn finished`));
          case 'error':
            for (const e of map.flush()) yield e;
            return yield end(failure(item.err, 'session/prompt', init));
        }
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      if (!ended) {
        // Aborted, or the consumer stopped early: stop the agent and wait for it to exit (SIGTERM
        // after `KILL_GRACE_MS`, SIGKILL after another), so the run ends only once its backend is gone.
        stop();
        await waitExit(agent.child, STOP_WAIT_MS);
      } else {
        // Ended: stdin is closed and the agent exits by itself; the run ends once it did (killed
        // after lingering `lingerKillMs`).
        await waitExit(agent.child, lingerKillMs + KILL_GRACE_MS + 1000);
      }
    }
  }

  return { meta, probe, capabilities, run };
}

/** A runtime for one of the presets: id `acp-<preset>`, the preset's name, command and meta; `over` wins. */
export function acpRuntimeFromPreset(id: AcpPreset['id'], over: Partial<AcpRuntimeOptions> = {}): Runtime {
  const preset = acpPreset(id);
  if (!preset) throw new Error(`Unknown ACP preset "${id}" (known: ${ACP_PRESETS.map((p) => p.id).join(', ')}).`);
  return createAcpRuntime({ id: `acp-${preset.id}`, displayName: preset.displayName, command: [...preset.command], preset: preset.id, ...over });
}

/** Options of the default export: a full `AcpRuntimeOptions`, or a preset with overrides. */
export type AcpRuntimeFactoryOptions = AcpRuntimeOptions | ({ preset: AcpPreset['id'] } & Partial<AcpRuntimeOptions>);

/** The package's default export: `createAcpRuntime` when a command is given, else `acpRuntimeFromPreset`. */
export function acpRuntime(o: AcpRuntimeFactoryOptions): Runtime {
  if (o.command !== undefined && o.id !== undefined && o.displayName !== undefined) return createAcpRuntime(o as AcpRuntimeOptions);
  if (o.preset === undefined) throw new Error('ACP runtime: give a command (with id and displayName) or a preset.');
  return acpRuntimeFromPreset(o.preset, o);
}
