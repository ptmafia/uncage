import type { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  query as sdkQuery,
  type CanUseTool,
  type Options,
  type PermissionResult,
  type SDKUserMessage,
  type SpawnedProcess,
  type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import type { ApprovalAnswer, RunContext, RunExec, RunInput, Runtime, RuntimeCapabilities, RuntimeEvent, RuntimeMeta } from '@uncage/protocol';
import { KILL_GRACE_MS, LINGER_KILL_MS, STOP_WAIT_MS, findCommand, killTree, reapGroup, resolveCommand, spawnRun, waitExit } from '@uncage/protocol/node';
import pkg from '../package.json' with { type: 'json' };
import { CLAUDE_EFFORTS, CLAUDE_FALLBACK_MODELS, claudeCapabilities, toModelOptions } from './capabilities.js';
import { buildPrompt } from './input.js';
import { claudeKind, createMapper, isResumeFailure, runFailed, toolTitle } from './map.js';
import { SKILLS_PLUGIN_NAME, writeSkillsPlugin } from './plugin.js';
import { probeClaude, type ExecFile } from './probe.js';
import { siteMcpServer } from './site-tools.js';
import { claudeTier, SHELL_TOOLS } from './tiers.js';

/** The shared process-tree timings (`@uncage/protocol/node`). */
export { KILL_GRACE_MS, LINGER_KILL_MS };

/**
 * Where Claude Code lives on disk, for the OS sandbox (paths under `~` are the user's home):
 * - `installPaths` (read-only): the native installer's versions (`~/.local/share/claude`, where the
 *   `~/.local/bin/claude` link points; live-verified with 2.1.318 under Seatbelt on macOS 26), its
 *   link dir, the legacy local npm install (`~/.claude/local`) and a user npm prefix
 *   (`~/.npm-global`); system-wide installs (Homebrew, `/usr/local`) are system dirs already;
 * - `credentialPaths` (read-only, shared state only): the login file, Linux and Windows only. On
 *   macOS the login is the `Claude Code-credentials` keychain item, which no sandbox may read
 *   (ledger C1): the agent's keychain broker hands a sandboxed run its access token instead;
 * - `sharedStatePaths` (read-write, shared state only, i.e. without an OS sandbox): the user's own
 *   state dir and its settings file.
 */
export function claudePaths(platform: NodeJS.Platform = process.platform): Pick<RuntimeMeta, 'installPaths' | 'credentialPaths' | 'sharedStatePaths'> {
  return {
    installPaths: ['~/.local/share/claude', '~/.local/bin', '~/.claude/local', '~/.npm-global'],
    credentialPaths: platform === 'darwin' ? [] : ['~/.claude/.credentials.json'],
    sharedStatePaths: ['~/.claude', '~/.claude.json'],
  };
}

export const CLAUDE_META: RuntimeMeta = {
  id: 'claude',
  displayName: 'Claude Code',
  stateEnv: 'CLAUDE_CONFIG_DIR',
  credentialEnv: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'],
  requiredEnv: ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
  modelHosts: ['api.anthropic.com', 'claude.ai', 'console.anthropic.com', 'statsig.anthropic.com'],
  ...claudePaths(),
};

/**
 * The env vars the Agent SDK itself sets on Claude Code's launch to describe its own protocol
 * (entrypoint, SDK version, which stream messages it reads). They are the only part of the SDK's
 * launch env the adapter passes on, besides `RunExec.env` and its own additions: declared additions.
 */
export const SDK_ENV_ADDITIONS = [
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_SDK_READS_SESSION_STATE',
  'CLAUDE_CODE_SDK_READS_STARTUP_MARKS',
  'CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH',
  'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH',
  'CLAUDE_CODE_QUESTION_PREVIEW_FORMAT',
  'CLAUDE_CODE_QUESTION_EXTENDED',
  'CLAUDE_CODE_QUESTION_OPTIONAL_DESCRIPTIONS',
  'CLAUDE_CODE_AGENT_PROGRESS_SUMMARIES',
  'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING',
] as const;

/** How long a `supportedModels()` answer is reused. */
const MODELS_TTL_MS = 10 * 60_000;
/** After a failed model-list read, don't try again for this long. */
const MODELS_RETRY_MS = 60_000;
/** Give up on a model-list read after this long (keeps the previous list). */
const MODELS_TIMEOUT_MS = 15_000;
/** How long the model-list read waits for its interrupt before Claude Code is killed. */
const PROBE_INTERRUPT_MS = 2_000;

export const DENIED_MESSAGE = 'The user denied this action.';
export const CANCELLED_MESSAGE = 'Run cancelled.';
export const SHELL_DISABLED_MESSAGE = 'The shell is disabled for this site.';
export const NOT_ALLOWED_MESSAGE = 'This tool is not available at this permission level.';

export type ClaudeRuntimeOptions = {
  /** Path to Claude Code (`pathToClaudeCodeExecutable`); default `claude` on PATH. */
  executable?: string;
  /** The SDK's `query` (tests pass a scripted one). */
  query?: typeof sdkQuery;
  /** Runs `--version` / `auth status` for `probe()` (tests). */
  execFile?: ExecFile;
  /** The OS the tier's shell tool is chosen for; default `process.platform` (tests). */
  platform?: NodeJS.Platform;
  /** How long Claude Code may linger after a result before it is killed; default `LINGER_KILL_MS` (tests). */
  lingerKillMs?: number;
};

const ABORTED = Symbol('aborted');

/**
 * What the model-list read inherits from the agent's env (it runs outside any run, as the user):
 * the OS basics, proxy and CA settings, the user's Claude config dir and Claude's own credential
 * and provider vars. Nothing else.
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
  'CLAUDE_CONFIG_DIR',
  ...CLAUDE_META.credentialEnv,
  ...CLAUDE_META.requiredEnv,
];

/** Settings every Claude Code launch gets, runs and the model-list probe alike (see the run's options for why). */
const ISOLATION_SETTINGS = { disableSkillShellExecution: true, disableClaudeAiConnectors: true } as const;

/** The entries of `env` named in `MODEL_PROBE_ENV` (case-insensitively on Windows). */
export function modelProbeEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const fold = (k: string): string => (platform === 'win32' ? k.toUpperCase() : k);
  const wanted = new Set(MODEL_PROBE_ENV.map(fold));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && wanted.has(fold(k))) out[k] = v;
  return out;
}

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

/** Rejects after `ms` (the timer never keeps the process alive). */
function timeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Streaming input that never yields: Claude Code starts and answers control requests, but no turn is sent. */
function silentInput(): AsyncIterable<SDKUserMessage> {
  return { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<SDKUserMessage>>(() => undefined) }) };
}

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** Reads the rest of a query in the background so its end (or rejection) is observed. */
function drain(q: AsyncGenerator<unknown, void>): Promise<void> {
  return (async () => {
    while (!(await q.next()).done);
  })().catch(() => undefined);
}

/**
 * Claude Code's launch through `spawnRun` (X5): `exec.wrap` applied, cwd `cwd`, env exactly `env`
 * plus the SDK's protocol vars (`SDK_ENV_ADDITIONS`), never the SDK's (or this process's) other
 * env. `kill()` ends the process tree (`killTree`), or, once Claude Code exited, reaps what it left
 * in its process group (`reapGroup`); the SDK's own forwarded abort does too.
 */
export function claudeLauncher(o: { cwd: string; env: Record<string, string>; wrap: RunExec['wrap'] }): {
  spawn: (so: SpawnOptions) => SpawnedProcess;
  kill: () => Promise<void>;
  child: () => ChildProcess | undefined;
  /** The error that kept Claude Code from starting (e.g. `ENOENT`), if any. */
  spawnError: () => Error | undefined;
} {
  let child: ChildProcess | undefined;
  let spawnError: Error | undefined;
  const kill = (): Promise<void> => {
    if (!child) return Promise.resolve();
    if (child.exitCode !== null || child.signalCode !== null) {
      reapGroup(child);
      return Promise.resolve();
    }
    return killTree(child, KILL_GRACE_MS);
  };
  return {
    spawn(so) {
      const sdkEnv: Record<string, string> = {};
      for (const k of SDK_ENV_ADDITIONS) {
        const v = so.env[k];
        if (v !== undefined) sdkEnv[k] = v;
      }
      // The SDK runs a JS build of Claude Code through a bare `node`; use this Node, not a PATH lookup.
      const file = so.command === 'node' ? process.execPath : so.command;
      const c = spawnRun({ file, args: so.args }, { cwd: o.cwd, env: { ...sdkEnv, ...o.env }, wrap: o.wrap });
      child = c;
      // Nobody reads stderr: keep it flowing so a chatty Claude Code never blocks on a full pipe.
      c.stderr?.resume();
      c.on('error', (err) => {
        // Only a failed launch (`spawn …` ENOENT/EACCES), not a later signalling or stdio error.
        if ((err as NodeJS.ErrnoException).syscall?.startsWith('spawn')) spawnError ??= err;
      });
      so.signal.addEventListener('abort', () => void kill(), { once: true });
      // stdio is always 'pipe': stdin and stdout are set.
      return c as SpawnedProcess;
    },
    kill,
    child: () => child,
    spawnError: () => spawnError,
  };
}

/** `exe` as the SDK should start it: a Windows npm shim becomes its JS target (run with Node). Null: not startable. */
async function claudeExecutable(exe: string): Promise<string | null> {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(exe)) return exe;
  const r = await resolveCommand(exe).catch(() => null);
  if (!r) return null;
  if (r.via === 'direct') return r.file;
  if (r.via === 'node-shim') return r.args[0] ?? null;
  return null;
}

/** The Claude Code runtime (Claude Agent SDK) on the 1.0 contract. */
export function createClaudeRuntime(o: ClaudeRuntimeOptions = {}): Runtime {
  const queryFn = o.query ?? sdkQuery;
  const platform = o.platform ?? process.platform;
  const lingerKillMs = o.lingerKillMs ?? LINGER_KILL_MS;
  const clientApp = `uncage/${pkg.version}`;
  const executable = async (): Promise<string | null> => o.executable ?? (await findCommand('claude'));

  let models = CLAUDE_FALLBACK_MODELS;
  /** True once `models` came from a successful `supportedModels()`. */
  let modelsAuthoritative = false;
  /** When the model list may be read again (cache expiry, or back-off after a failure). */
  let modelsStaleAt = -Infinity;
  let modelsInflight: Promise<void> | undefined;

  /** Reads `supportedModels()` from a short-lived Claude Code that loads no settings; keeps the current list on any error. */
  async function loadModels(): Promise<void> {
    const exe = await executable();
    const path = exe === null ? null : await claudeExecutable(exe);
    if (path === null) {
      modelsStaleAt = Date.now() + MODELS_RETRY_MS;
      return;
    }
    const env = { ...modelProbeEnv(process.env), CLAUDE_AGENT_SDK_CLIENT_APP: clientApp };
    const cwd = tmpdir();
    const launch = claudeLauncher({ cwd, env, wrap: null });
    const abortController = new AbortController();
    let q: ReturnType<typeof sdkQuery> | undefined;
    try {
      q = queryFn({
        prompt: silentInput(),
        options: {
          abortController,
          cwd,
          env,
          // The same isolation as a run (B12): the user's settings, claude.ai connectors, plugins and skills stay out.
          settingSources: [],
          settings: { ...ISOLATION_SETTINGS },
          plugins: [],
          skills: [],
          pathToClaudeCodeExecutable: path,
          spawnClaudeCodeProcess: launch.spawn,
        },
      });
      models = toModelOptions(await timeout(q.supportedModels(), MODELS_TIMEOUT_MS, 'supportedModels() timed out'));
      modelsAuthoritative = true;
      modelsStaleAt = Date.now() + MODELS_TTL_MS;
    } catch {
      modelsStaleAt = Date.now() + MODELS_RETRY_MS;
    } finally {
      if (q) {
        const probe = q;
        await timeout(Promise.resolve().then(() => probe.interrupt()), PROBE_INTERRUPT_MS, 'interrupt timed out').catch(() => undefined);
        abortController.abort();
        void drain(probe);
      }
      void launch.kill();
    }
  }

  async function capabilities(): Promise<RuntimeCapabilities> {
    if (Date.now() >= modelsStaleAt) {
      modelsInflight ??= loadModels().finally(() => {
        modelsInflight = undefined;
      });
      await modelsInflight;
    }
    return claudeCapabilities({ models, modelsAuthoritative });
  }

  async function* run(input: RunInput, ctx: RunContext): AsyncGenerator<RuntimeEvent> {
    if (ctx.signal.aborted) return;
    const { exec, settings } = input;
    const exe = await executable();
    const path = exe === null ? null : await claudeExecutable(exe);
    if (path === null) return yield runFailed('runtime_unavailable', 'Claude Code was not found');

    let prompt: string | AsyncIterable<SDKUserMessage>;
    try {
      prompt = await buildPrompt(input.prompt, input.attachments);
    } catch (err) {
      return yield runFailed('invalid_request', `Could not read an attachment: ${errMessage(err)}`);
    }
    let site: ReturnType<typeof siteMcpServer> | undefined;
    try {
      if (input.siteTools.tools.length > 0) site = siteMcpServer(input.siteTools.tools, (name, args) => ctx.callSiteTool(name, args));
    } catch (err) {
      return yield runFailed('invalid_request', `Invalid site tools: ${errMessage(err)}`);
    }
    let plugin: string | undefined;
    try {
      if (input.skills.length > 0) plugin = await writeSkillsPlugin(join(exec.scratchDir, 'claude-plugin'), input.skills);
    } catch (err) {
      return yield runFailed('invalid_request', `Could not write the site skills: ${errMessage(err)}`);
    }
    if (ctx.signal.aborted) return;

    const tier = claudeTier(input.permission, exec.shell, platform);
    const allowed = new Set(tier.tools);
    /** Tool ids the adapter denied: their failed results are `declined`. */
    const denied = new Set<string>();
    const deny = (toolId: string, message: string, interrupt = false): PermissionResult => {
      denied.add(toolId);
      return { behavior: 'deny', message, ...(interrupt && { interrupt }) };
    };

    const canUseTool: CanUseTool = async (name, toolInput, opts) => {
      // Site tools go straight to callSiteTool (guard, audit, confirmation happen in the host).
      if (site?.names.has(name)) return { behavior: 'allow', updatedInput: toolInput };
      if (SHELL_TOOLS.has(name) && exec.shell === 'none') return deny(opts.toolUseID, SHELL_DISABLED_MESSAGE);
      if (!allowed.has(name)) return deny(opts.toolUseID, NOT_ALLOWED_MESSAGE);
      const command = str(toolInput.command);
      const path = str(toolInput.file_path) ?? str(toolInput.notebook_path) ?? opts.blockedPath;
      const description = opts.description ?? opts.decisionReason;
      const ask = ctx.requestApproval({
        toolId: opts.toolUseID,
        kind: claudeKind(name),
        title: opts.title ?? toolTitle(name, toolInput),
        ...(command !== undefined && { command }),
        ...(path !== undefined && { path }),
        ...(description !== undefined && { description }),
      });
      // Never leave Claude Code blocked on an approval once the run (or the SDK's own request) is aborted.
      const answer: ApprovalAnswer | typeof ABORTED = await untilAborted(ask, AbortSignal.any([ctx.signal, opts.signal])).catch(() => 'deny' as const);
      if (answer === 'allow') return { behavior: 'allow', updatedInput: toolInput };
      return answer === ABORTED ? deny(opts.toolUseID, CANCELLED_MESSAGE, true) : deny(opts.toolUseID, DENIED_MESSAGE);
    };

    const env: Record<string, string> = {
      ...exec.env,
      ...(exec.stateDir !== null && { CLAUDE_CONFIG_DIR: exec.stateDir }),
      CLAUDE_AGENT_SDK_CLIENT_APP: clientApp,
    };
    const launch = claudeLauncher({ cwd: exec.workspace, env, wrap: exec.wrap });
    const abortController = new AbortController();
    const model = typeof settings.model === 'string' && settings.model !== 'default' ? settings.model : undefined;
    const effort = typeof settings.effort === 'string' && CLAUDE_EFFORTS.includes(settings.effort) ? (settings.effort as Options['effort']) : undefined;
    const options: Options = {
      abortController,
      cwd: exec.workspace,
      env,
      // Nothing from the workspace or the user's settings: no hooks, CLAUDE.md, MCP or permission rules.
      settingSources: [],
      plugins: plugin ? [{ type: 'local', path: plugin }] : [],
      // Only the site's own skills (plugin-qualified), never Claude Code's bundled or discovered ones:
      // omitting the option loads every bundled skill (seen live, Task 9), so no site skills is `[]`.
      skills: plugin ? input.skills.map((s) => `${SKILLS_PLUGIN_NAME}:${s.name}`) : [],
      // `permissions.ask`: Claude Code would otherwise run read-only shell commands, acceptEdits
      // file commands (mkdir, rm, mv, …) and fetches of preapproved hosts without asking; a
      // tool-wide ask rule sends every call of those tools through canUseTool (I4).
      // `disableClaudeAiConnectors`: with `settingSources: []` Claude Code still connects the
      // user's claude.ai MCP connectors (seen live, Task 9); a site's run never gets them.
      settings: { ...ISOLATION_SETTINGS, permissions: { ask: tier.ask } },
      tools: tier.tools,
      permissionMode: tier.permissionMode,
      canUseTool,
      ...(site && { mcpServers: { site: site.config } }),
      mcpServersDelivery: 'argv',
      sandbox: { enabled: exec.innerSandbox, autoAllowBashIfSandboxed: false },
      ...(input.nativeRef !== undefined && { resume: input.nativeRef }),
      includePartialMessages: true,
      ...(model !== undefined && { model }),
      ...(effort !== undefined && { effort }),
      pathToClaudeCodeExecutable: path,
      spawnClaudeCodeProcess: launch.spawn,
    };
    const resuming = input.nativeRef !== undefined;
    const map = createMapper({ denied, resuming });
    const q = queryFn({ prompt, options });

    /**
     * Kills the tree after `ms` unless Claude Code exits first; once it exited (by itself or killed),
     * what it left in its process group (a backgrounded shell command) is reaped.
     */
    const killAfter = (ms: number): void => {
      const child = launch.child();
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        abortController.abort();
        reapGroup(child);
        return;
      }
      const timer = setTimeout(() => {
        abortController.abort();
        void launch.kill();
      }, ms);
      // A live child keeps the event loop up through its pipes; the timer alone never does.
      timer.unref();
      child?.once('exit', () => {
        clearTimeout(timer);
        reapGroup(child);
      });
    };
    let stopped = false;
    /** On abort: interrupt, then kill after `KILL_GRACE_MS`. */
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      void Promise.resolve()
        .then(() => q.interrupt())
        .catch(() => undefined);
      killAfter(KILL_GRACE_MS);
      void drain(q);
    };
    ctx.signal.addEventListener('abort', stop, { once: true });

    let ended = false;
    try {
      for (;;) {
        const next = await untilAborted(q.next(), ctx.signal);
        if (next === ABORTED) return;
        if (next.done) break;
        for (const event of map(next.value)) {
          if (event.type === 'run.ended') {
            ended = true;
            // Let Claude Code finish writing the session and exit by itself, but never leak the process.
            killAfter(lingerKillMs);
            void drain(q);
            return yield event;
          }
          yield event;
        }
      }
      ended = true;
      void launch.kill();
      yield runFailed('runtime_disconnected', 'Claude Code exited before the run finished');
    } catch (err) {
      ended = true;
      // The iterator failed: make sure no Claude Code process outlives it.
      abortController.abort();
      void launch.kill();
      if (ctx.signal.aborted) return;
      // Claude Code never started (missing or not executable): the same code every adapter reports (B5).
      const startFailure = launch.spawnError();
      if (startFailure) return yield runFailed('runtime_unavailable', `Claude Code could not be started: ${errMessage(startFailure)}`);
      const message = errMessage(err);
      yield runFailed(resuming && isResumeFailure(message) ? 'native_session_lost' : 'runtime_disconnected', message);
    } finally {
      ctx.signal.removeEventListener('abort', stop);
      const child = launch.child();
      if (!ended) {
        // Aborted, or the consumer stopped early: shut Claude Code down and wait for it to exit
        // (SIGTERM after `KILL_GRACE_MS`, SIGKILL after another), so the run ends only once its backend is gone.
        stop();
        if (child) await waitExit(child, STOP_WAIT_MS);
      } else if (child) {
        // Ended: Claude Code may still be writing its session; the run ends once it exited (killed
        // after lingering `lingerKillMs`).
        await waitExit(child, lingerKillMs + KILL_GRACE_MS + 1000);
      }
    }
  }

  return {
    meta: CLAUDE_META,
    probe: async () => probeClaude(await executable(), o.execFile),
    capabilities,
    run,
  };
}
