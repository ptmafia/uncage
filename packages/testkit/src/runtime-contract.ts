import { mkdirSync, readdirSync, readFileSync, realpathSync, existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSiteMcpServer } from '@uncage/agent';
import {
  ERROR_CODES,
  MAX_EXTENSIONS_BYTES,
  RUN_PERMISSIONS,
  RUNTIME_EVENT_TYPES,
  RuntimeCapabilitiesSchema,
  parseRuntimeEvent,
  type ApprovalAnswer,
  type ApprovalRequest,
  type RunContext,
  type RunExec,
  type RunInput,
  type Runtime,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type SiteToolOutcome,
  type SkillSpec,
  type ToolDescriptor,
} from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAKE_RECORD_ENV, readObservations, type BackendObservation } from './fake-backends.js';

/**
 * What the runtime contract runs against: the runtime, how to read what its backend observed of a
 * run, and the env vars its backend may get beyond `exec.env` besides the standard additions
 * (`meta.stateEnv`, `UNCAGE_SITE_MCP_TOKEN`, `CLAUDE_AGENT_SDK_CLIENT_APP`), e.g. an ACP preset's env.
 */
export type ContractTarget = {
  runtime: Runtime;
  observed(runId: string): Promise<BackendObservation>;
  envAdditions: string[];
  /**
   * The same runtime configured with an executable that does not exist, so launching its backend
   * fails at spawn. Required: the suite fails without it (`spawn failure is runtime_unavailable`).
   */
  unavailable?: () => Runtime;
  /**
   * Asserts, from what the adapter actually passed to its backend for `runId` (recorded launch,
   * SDK options, config override flags), that nothing is loaded from the workspace (spec §6.4).
   * Needed when the runtime declares `enforcement.settingsInjectionSafe`; a scripted backend never
   * runs hooks, so the effect itself (a hook not firing) is only provable live (`runtime-live.ts`).
   */
  assertSettingsIsolation?: (runId: string) => void | Promise<void>;
};

/** The env vars any adapter may add to `exec.env` (besides `meta.stateEnv` and `ContractTarget.envAdditions`). */
export const STANDARD_ENV_ADDITIONS = ['UNCAGE_SITE_MCP_TOKEN', 'CLAUDE_AGENT_SDK_CLIENT_APP'] as const;
/** The only variable the OS adds to every child on its own (macOS); exact-env checks ignore it. */
const OS_INJECTED_ENV = new Set(['__CF_USER_TEXT_ENCODING']);

// libuv fills these missing variables when spawning on Windows. Declare them in the input
// so the exact-env assertion still checks their values and rejects any undeclared variables.
const WINDOWS_SPAWN_ENV = [
  'HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP',
  'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR',
] as const;

/** The record file `contractExec(dir)` points the scripted backends at. */
export const contractRecordFile = (dir: string): string => join(dir, 'record.jsonl');

/**
 * A run's exec for contract tests, everything under `dir` (created): workspace `<dir>/workspace`,
 * scratch `<dir>/scratch`, state `<dir>/state`; env `PATH`, `HOME` = `dir` and
 * `UNCAGE_FAKE_RECORD` = `<dir>/record.jsonl`; shell `workspace`, no network, proxy or wrapper,
 * inner sandbox off.
 */
export function contractExec(dir: string, over: Partial<RunExec> = {}): RunExec {
  const windowsEnv: Record<string, string> = {};
  if (process.platform === 'win32') {
    for (const name of WINDOWS_SPAWN_ENV) {
      const value = process.env[name];
      if (value !== undefined) windowsEnv[name] = value;
    }
  }
  const exec: RunExec = {
    workspace: join(dir, 'workspace'),
    scratchDir: join(dir, 'scratch'),
    stateDir: join(dir, 'state'),
    env: { ...windowsEnv, PATH: process.env.PATH ?? '', HOME: dir, [FAKE_RECORD_ENV]: contractRecordFile(dir) },
    shell: 'workspace',
    network: { allow: [] },
    proxy: null,
    innerSandbox: false,
    wrap: null,
    ...over,
  };
  for (const d of [exec.workspace, exec.scratchDir, exec.stateDir]) if (d !== null) mkdirSync(d, { recursive: true });
  return exec;
}

let runSeq = 0;

/** A run input for contract tests: a fresh run id, permission `write`, no tools, skills or attachments, `contractExec(dir)`. */
export function contractInput(o: { prompt: string; dir: string } & Partial<RunInput>): RunInput {
  const { dir, ...over } = o;
  return {
    sessionId: 'ses_contract',
    runId: `run_contract_${process.pid}_${++runSeq}`,
    attachments: [],
    siteTools: { tools: [], mcp: null },
    skills: [],
    permission: 'write',
    settings: {},
    exec: over.exec ?? contractExec(dir),
    ...over,
  };
}

const abortError = (): Error => Object.assign(new Error('the run was aborted'), { name: 'AbortError' });

/**
 * A run context that answers every approval with `approve` (default `allow`) and every site tool
 * call with `siteTool` (default: `echo: <input.text>`), recording both. Both reject with an
 * `AbortError` once `signal` has fired.
 */
export function contractContext(
  o: { approve?: ApprovalAnswer; siteTool?: (name: string, input: unknown) => Promise<SiteToolOutcome>; signal?: AbortSignal } = {},
): RunContext & { approvals: ApprovalRequest[]; toolCalls: Array<{ name: string; input: unknown }> } {
  const signal = o.signal ?? new AbortController().signal;
  const approvals: ApprovalRequest[] = [];
  const toolCalls: Array<{ name: string; input: unknown }> = [];
  const echo = async (_name: string, input: unknown): Promise<SiteToolOutcome> => ({
    ok: true,
    result: `echo: ${String((input as { text?: unknown } | null)?.text)}`,
  });
  return {
    signal,
    approvals,
    toolCalls,
    async requestApproval(req) {
      if (signal.aborted) throw abortError();
      approvals.push(req);
      return o.approve ?? 'allow';
    },
    async callSiteTool(name, input) {
      if (signal.aborted) throw abortError();
      toolCalls.push({ name, input });
      return (o.siteTool ?? echo)(name, input);
    },
  };
}

/** Every event of `it`, in order. */
export async function collect(it: AsyncIterable<RuntimeEvent>): Promise<RuntimeEvent[]> {
  const out: RuntimeEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

/**
 * Wraps `runtime` so that `observed(runId)` returns what its scripted backend recorded for that
 * run: the record line carrying `runId`, else the first line appended to the run's
 * `UNCAGE_FAKE_RECORD` file after the run started (backends that do not know the Uncage run id).
 * Waits up to 10 s for the line.
 */
export function recordingTarget(
  runtime: Runtime,
  o: { envAdditions?: string[]; unavailable?: () => Runtime; assertSettingsIsolation?: (runId: string) => void | Promise<void> } = {},
): ContractTarget {
  const marks = new Map<string, { file: string; before: number }>();
  return {
    runtime: {
      meta: runtime.meta,
      probe: () => runtime.probe(),
      capabilities: () => runtime.capabilities(),
      run(input, ctx) {
        const file = input.exec.env[FAKE_RECORD_ENV];
        if (file) marks.set(input.runId, { file, before: readObservations(file).length });
        return runtime.run(input, ctx);
      },
    },
    envAdditions: o.envAdditions ?? [],
    ...(o.unavailable && { unavailable: o.unavailable }),
    ...(o.assertSettingsIsolation && { assertSettingsIsolation: o.assertSettingsIsolation }),
    async observed(runId) {
      const mark = marks.get(runId);
      if (!mark) throw new Error(`run ${runId} was not started through this target, or had no ${FAKE_RECORD_ENV}`);
      let found: BackendObservation | undefined;
      await vi.waitFor(
        () => {
          const all = readObservations(mark.file);
          found = all.find((x) => x.runId === runId) ?? all.slice(mark.before).find((x) => x.runId === undefined);
          if (!found) throw new Error(`no observation recorded for ${runId}`);
        },
        { timeout: 10_000, interval: 25 },
      );
      return found!;
    },
  };
}

const ECHO_TOOL: ToolDescriptor = {
  name: 'echo',
  description: 'Echoes text',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
};

const CONTRACT_SKILL: SkillSpec = {
  name: 'contract-skill',
  description: 'A skill the contract offers',
  markdown: '# Contract skill\n\nSay hello.\n',
  files: [{ path: 'notes/readme.txt', content: 'notes' }],
};

/** Which fields each event type may carry: everything else must go into `extensions`. */
const EVENT_FIELDS: Record<string, string[]> = {
  'message.started': ['messageId'],
  'message.delta': ['messageId', 'text'],
  'message.completed': ['messageId', 'text'],
  'tool.started': ['toolId', 'name', 'kind', 'title', 'input'],
  'tool.updated': ['toolId', 'output'],
  'tool.completed': ['toolId', 'output', 'durationMs'],
  'tool.failed': ['toolId', 'error', 'declined'],
  'session.ref': ['ref'],
  warning: ['code', 'message'],
  'run.ended': ['outcome', 'error'],
};

/** Every event is in the fixed set with only its own fields; extensions are JSON and small; failures use known codes. */
function expectWellFormed(events: RuntimeEvent[]): void {
  for (const e of events) {
    expect(RUNTIME_EVENT_TYPES).toContain(e.type);
    expect(parseRuntimeEvent(e).kind, `event ${JSON.stringify(e).slice(0, 300)}`).toBe('known');
    const allowed = new Set(['type', 'extensions', ...(EVENT_FIELDS[e.type] ?? [])]);
    expect(Object.keys(e).filter((k) => !allowed.has(k)), `fields of ${e.type}`).toEqual([]);
    if (e.extensions !== undefined) {
      const json = JSON.stringify(e.extensions);
      expect(JSON.parse(json)).toEqual(e.extensions);
      expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(MAX_EXTENSIONS_BYTES);
    }
    if (e.type === 'run.ended' && e.outcome === 'failed') expect(ERROR_CODES as readonly string[]).toContain(e.error.code);
  }
}

/** Exactly one `run.ended`, last; returns it. */
function ended(events: RuntimeEvent[]): Extract<RuntimeEvent, { type: 'run.ended' }> {
  expectWellFormed(events);
  const ends = events.filter((e) => e.type === 'run.ended');
  expect(ends, `run.ended in ${events.map((e) => e.type).join(', ')}`).toHaveLength(1);
  expect(events.at(-1)).toBe(ends[0]);
  return ends[0] as Extract<RuntimeEvent, { type: 'run.ended' }>;
}

const expectCompleted = (events: RuntimeEvent[]): void => expect(ended(events)).toMatchObject({ outcome: 'completed' });

/** The text of every completed message, joined. */
const completedText = (events: RuntimeEvent[]): string =>
  events.flatMap((e) => (e.type === 'message.completed' ? [e.text] : [])).join('\n');

/** Every entry under `dir`, relative, sorted. */
function listing(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).map((p) => p.split('\\').join('/')).sort();
}

/** A node script that records the command it wraps (and both pids) to `log`, then runs it. */
const WRAPPER_SOURCE = `
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
const [log, file, ...args] = process.argv.slice(2);
const child = spawn(file, args, { stdio: 'inherit' });
appendFileSync(log, JSON.stringify({ wrapperPid: process.pid, childPid: child.pid ?? null, file, args }) + '\\n');
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig));
child.on('error', () => process.exit(127));
child.on('exit', (code, signal) => process.exit(code ?? 128 + (constants.signals[signal] ?? 0)));
`;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * The processes of a run that must be gone once it ended: the backend, and (POSIX) the children it
 * left running in its process group. On Windows a process the backend left behind after it exited by
 * itself is outside any tree `taskkill /T` can reach, so only the backend is checked there.
 */
const runProcesses = (obs: BackendObservation): number[] => [obs.pid!, ...(process.platform === 'win32' ? [] : (obs.childPids ?? []))];

/** Waits up to 15 s until none of `pids` is alive. */
async function expectAllGone(pids: number[]): Promise<void> {
  await vi.waitFor(
    () => {
      for (const pid of pids) expect(isAlive(pid), `run process ${pid} still alive`).toBe(false);
    },
    { timeout: 15_000, interval: 100 },
  );
}

/**
 * The runtime contract (spec §7, I6): every adapter must pass it against its scripted backend. Each
 * test gets a fresh temp dir and a fresh target from `make(dir)`; a test branches only on what
 * `capabilities()` declares, never on the runtime id. Runs use `contractExec(dir)` unless a test
 * says otherwise. When the runtime serves site tools over MCP (`siteTools: 'mcp-http'`), the suite
 * starts the agent's `startSiteMcpServer` for runs that offer tools.
 */
export function runtimeContract(name: string, make: (dir: string) => Promise<ContractTarget>, opts: { timeoutMs?: number } = {}): void {
  const timeout = opts.timeoutMs ?? 20_000;

  describe(`runtime contract: ${name}`, () => {
    let dir: string;
    let target: ContractTarget;
    let caps: RuntimeCapabilities;

    beforeEach(async () => {
      dir = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-contract-')));
      target = await make(dir);
      caps = await target.runtime.capabilities();
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    });

    /** One run, with the site MCP server up for it when the runtime needs one and tools are offered. */
    async function run(input: RunInput, ctx: RunContext = contractContext()): Promise<RuntimeEvent[]> {
      if (caps.siteTools !== 'mcp-http' || input.siteTools.tools.length === 0 || input.siteTools.mcp !== null) {
        return collect(target.runtime.run(input, ctx));
      }
      const done = new AbortController();
      const stop = () => done.abort();
      ctx.signal.addEventListener('abort', stop, { once: true });
      const mcp = await startSiteMcpServer({ tools: input.siteTools.tools, call: (n, i) => ctx.callSiteTool(n, i), signal: done.signal });
      try {
        return await collect(
          target.runtime.run({ ...input, siteTools: { tools: input.siteTools.tools, mcp: { name: mcp.name, url: mcp.url, token: mcp.token } } }, ctx),
        );
      } finally {
        ctx.signal.removeEventListener('abort', stop);
        done.abort();
        await mcp.close();
      }
    }

    const input = (prompt: string, over: Partial<RunInput> = {}): RunInput => contractInput({ prompt, dir, ...over });

    /** The observation of a finished run; every target's backend must be a real process. */
    async function observed(runId: string): Promise<BackendObservation> {
      const obs = await target.observed(runId);
      expect(obs.pid, 'the backend must be a real process (pid)').not.toBeNull();
      return obs;
    }

    it(
      'probe answers without throwing and reports login',
      async () => {
        const p = await target.runtime.probe();
        expect(typeof p.available).toBe('boolean');
        expect(['ok', 'missing', 'unknown']).toContain(p.login);
      },
      timeout,
    );

    it(
      'capabilities validate and give a reason for every unsupported 1.0 must',
      async () => {
        expect(RuntimeCapabilitiesSchema.safeParse(caps).success).toBe(true);
        const off = { siteTools: caps.siteTools === 'none', approvals: !caps.approvals, resume: !caps.resume, cancel: !caps.cancel };
        for (const [must, isOff] of Object.entries(off)) {
          if (isOff) expect(caps.unsupported?.[must], `unsupported.${must}`).toMatch(/\S/);
        }
        for (const p of RUN_PERMISSIONS) expect(caps.permissions[p].native, `permissions.${p}.native`).toMatch(/\S/);
      },
      timeout,
    );

    it(
      'a simple run streams one message and ends with exactly one run.ended completed, last',
      async () => {
        const i = input('simple');
        const events = await run(i);
        expectCompleted(events);
        const completed = events.filter((e) => e.type === 'message.completed');
        expect(completed).toHaveLength(1);
        const [msg] = completed as Array<Extract<RuntimeEvent, { type: 'message.completed' }>>;
        const deltas = events.flatMap((e) => (e.type === 'message.delta' && e.messageId === msg!.messageId ? [e.text] : []));
        expect(deltas.length).toBeGreaterThanOrEqual(2);
        expect(msg!.text).toBe(deltas.join(''));
        expect(msg!.text).toMatch(/^Hello from /);
        const startedAt = events.findIndex((e) => e.type === 'message.started' && e.messageId === msg!.messageId);
        expect(startedAt).toBeGreaterThanOrEqual(0);
        expect(startedAt).toBeLessThan(events.findIndex((e) => e.type === 'message.delta'));
        await observed(i.runId);
      },
      timeout,
    );

    it(
      'every event is in the fixed set; unmapped native data appears only in extensions',
      async () => {
        const i = input('unknown-native');
        const events = await run(i);
        expectCompleted(events);
        expect(completedText(events)).toContain('Done with native items.');
        const carried = events.filter((e) => e.extensions !== undefined && Object.keys(e.extensions).length > 0);
        expect(carried.length, 'the unmapped native data reaches some event as extensions').toBeGreaterThan(0);
        await observed(i.runId);
      },
      timeout,
    );

    it(
      'approval allow: requestApproval once with kind shell, tool.completed, completed',
      async (ctx) => {
        if (!caps.approvals) ctx.skip();
        const c = contractContext({ approve: 'allow' });
        const events = await run(input('approval'), c);
        expectCompleted(events);
        expect(c.approvals).toHaveLength(1);
        expect(c.approvals[0]!.kind).toBe('shell');
        const tool = events.find((e) => e.type === 'tool.started' && e.kind === 'shell') as Extract<RuntimeEvent, { type: 'tool.started' }> | undefined;
        expect(tool).toBeDefined();
        expect(events).toContainEqual(expect.objectContaining({ type: 'tool.completed', toolId: tool!.toolId }));
        expect(events.some((e) => e.type === 'tool.failed')).toBe(false);
      },
      timeout,
    );

    it(
      'approval deny: tool.failed declined, the run still completes',
      async (ctx) => {
        if (!caps.approvals) ctx.skip();
        const c = contractContext({ approve: 'deny' });
        const events = await run(input('approval'), c);
        expectCompleted(events);
        expect(c.approvals).toHaveLength(1);
        const tool = events.find((e) => e.type === 'tool.started' && e.kind === 'shell') as Extract<RuntimeEvent, { type: 'tool.started' }> | undefined;
        expect(tool).toBeDefined();
        expect(events).toContainEqual(expect.objectContaining({ type: 'tool.failed', toolId: tool!.toolId, declined: true }));
        expect(events.some((e) => e.type === 'tool.completed')).toBe(false);
      },
      timeout,
    );

    it(
      'site tool round trip reaches callSiteTool exactly once with the input',
      async (ctx) => {
        if (caps.siteTools === 'none') ctx.skip();
        const c = contractContext();
        const i = input('site-tool', { siteTools: { tools: [ECHO_TOOL], mcp: null } });
        const events = await run(i, c);
        expectCompleted(events);
        expect(c.toolCalls).toEqual([{ name: 'echo', input: { text: 'hi' } }]);
        expect(completedText(events)).toContain('echo: hi');
        expect((await observed(i.runId)).siteToolCalls).toEqual(['echo']);
      },
      timeout,
    );

    it(
      'abort ends the iterable within 5 s and leaves no backend process',
      async (ctx) => {
        if (!caps.cancel) ctx.skip();
        const ac = new AbortController();
        const i = input('slow');
        const events: RuntimeEvent[] = [];
        let abortedAt = 0;
        for await (const e of target.runtime.run(i, contractContext({ signal: ac.signal }))) {
          events.push(e);
          if (e.type === 'message.delta' && !ac.signal.aborted) {
            abortedAt = Date.now();
            ac.abort();
          }
        }
        expect(abortedAt, 'the slow scenario streams a delta before it is cancelled').toBeGreaterThan(0);
        expect(Date.now() - abortedAt).toBeLessThan(5_000);
        expectWellFormed(events);
        expect(events.filter((e) => e.type === 'run.ended').length).toBeLessThanOrEqual(1);
        const obs = await observed(i.runId);
        // The slow scenario's backend started a child in its process group: it ends with the run too.
        expect(obs.childPids?.length ?? 0, 'the slow scenario starts a background child').toBeGreaterThan(0);
        await expectAllGone(runProcesses(obs));
      },
      Math.max(timeout, 30_000),
    );

    /** Runs the `slow` scenario and aborts it at its first delta; resolves once the iterable ended. */
    async function abortSlow(i: RunInput): Promise<RuntimeEvent[]> {
      const ac = new AbortController();
      const events: RuntimeEvent[] = [];
      for await (const e of target.runtime.run(i, contractContext({ signal: ac.signal }))) {
        events.push(e);
        if (e.type === 'message.delta' && !ac.signal.aborted) ac.abort();
      }
      expect(ac.signal.aborted, 'the slow scenario streams a delta before it is cancelled').toBe(true);
      return events;
    }

    it(
      'the iterator ends only after the backend process is gone',
      async () => {
        // Completed: the iterable ends once the backend has exited (closed, or killed after lingering).
        const done = input('simple');
        expectCompleted(await run(done));
        expect(isAlive((await observed(done.runId)).pid!), 'backend of a completed run alive after its iterable ended').toBe(false);
        if (!caps.cancel) return;
        // Aborted: the iterable ends once the backend has exited (SIGKILL after the grace).
        const aborted = input('slow');
        expectWellFormed(await abortSlow(aborted));
        expect(isAlive((await observed(aborted.runId)).pid!), 'backend of an aborted run alive after its iterable ended').toBe(false);
      },
      Math.max(timeout, 40_000),
    );

    it(
      'abort through a signal-forwarding wrapper leaves no backend process',
      async (ctx) => {
        if (!caps.cancel) ctx.skip();
        const wrapper = join(dir, 'wrap-forwarder.mjs');
        const log = join(dir, 'wrap.jsonl');
        writeFileSync(wrapper, WRAPPER_SOURCE);
        const exec = contractExec(dir, { wrap: (cmd) => ({ file: process.execPath, args: [wrapper, log, cmd.file, ...cmd.args] }) });
        const i = input('slow', { exec });
        expectWellFormed(await abortSlow(i));
        const obs = await observed(i.runId);
        const launches = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { wrapperPid: number; childPid: number | null });
        const pids = launches.flatMap((l) => [l.wrapperPid, ...(l.childPid !== null ? [l.childPid] : [])]);
        expect(pids, 'the observed backend is the wrapped launch').toContain(obs.pid);
        await expectAllGone([...new Set([...pids, ...runProcesses(obs)])]);
      },
      Math.max(timeout, 30_000),
    );

    it(
      'a completed run leaves no backend process, nor a child it left running, within 15 s',
      async () => {
        const i = input('background');
        const events = await run(i);
        expectCompleted(events);
        expect(completedText(events)).toMatch(/^Hello from /);
        const obs = await observed(i.runId);
        expect(obs.childPids?.length ?? 0, 'the background scenario starts a background child').toBeGreaterThan(0);
        await expectAllGone(runProcesses(obs));
      },
      Math.max(timeout, 30_000),
    );

    it(
      'a backend crash ends with run.ended failed runtime_disconnected',
      async () => {
        const i = input('crash');
        const events = await run(i);
        expect(ended(events)).toMatchObject({ outcome: 'failed', error: { code: 'runtime_disconnected' } });
        await observed(i.runId);
      },
      timeout,
    );

    it(
      'not logged in fails auth_required within 30 s',
      async () => {
        const started = Date.now();
        const events = await run(input('not-logged-in'));
        expect(Date.now() - started).toBeLessThan(30_000);
        expect(ended(events)).toMatchObject({ outcome: 'failed', error: { code: 'auth_required' } });
      },
      Math.max(timeout, 35_000),
    );

    it(
      'resume: run 2 resumes the session.ref of run 1',
      async (ctx) => {
        if (!caps.resume) ctx.skip();
        const first = await run(input('remember banana'));
        expectCompleted(first);
        const ref = (first.filter((e) => e.type === 'session.ref').at(-1) as Extract<RuntimeEvent, { type: 'session.ref' }> | undefined)?.ref;
        expect(ref, 'run 1 reports a session.ref').toBeTruthy();
        const i2 = input('recall', { nativeRef: ref! });
        const second = await run(i2);
        expectCompleted(second);
        expect((await observed(i2.runId)).resumedFrom).toBe(ref);
        expect(completedText(second)).toContain('banana');
      },
      timeout,
    );

    it(
      'each tier reaches the backend as capabilities().permissions[tier].native',
      async () => {
        for (const permission of RUN_PERMISSIONS) {
          const i = input('simple', { permission });
          expectCompleted(await run(i));
          expect((await observed(i.runId)).nativeMode, `tier ${permission}`).toBe(caps.permissions[permission].native);
        }
      },
      Math.max(timeout, 30_000),
    );

    it(
      'the backend runs in exec.workspace with exactly exec.env plus declared additions',
      async () => {
        const stateEnv = target.runtime.meta.stateEnv;
        const allowed = new Set<string>([...STANDARD_ENV_ADDITIONS, ...target.envAdditions, ...(stateEnv ? [stateEnv] : [])]);
        const tools = caps.siteTools === 'none' ? [] : [ECHO_TOOL];
        for (const stateDir of [join(dir, 'state'), null]) {
          const exec = contractExec(dir, { stateDir });
          const i = input('simple', { exec, siteTools: { tools, mcp: null } });
          expectCompleted(await run(i));
          const { spawned } = await observed(i.runId);
          expect(spawned).not.toBeNull();
          expect(realpathSync(spawned!.cwd)).toBe(realpathSync(exec.workspace));
          const env = Object.fromEntries(Object.entries(spawned!.env).filter(([k]) => !OS_INJECTED_ENV.has(k)));
          for (const [k, v] of Object.entries(exec.env)) expect(env[k], `env ${k}`).toBe(v);
          const extra = Object.keys(env).filter((k) => !(k in exec.env));
          expect(extra.filter((k) => !allowed.has(k)), 'env vars beyond exec.env and the declared additions').toEqual([]);
          if (stateEnv) {
            if (stateDir === null) expect(env[stateEnv], `${stateEnv} without a state dir`).toBeUndefined();
            else expect(env[stateEnv], stateEnv).toBe(stateDir);
          }
        }
      },
      Math.max(timeout, 30_000),
    );

    it(
      'exec.wrap wraps the backend launch',
      async () => {
        const wrapper = join(dir, 'wrap-recorder.mjs');
        const log = join(dir, 'wrap.jsonl');
        writeFileSync(wrapper, WRAPPER_SOURCE);
        const wrapped: Array<{ file: string; args: string[] }> = [];
        const exec = contractExec(dir, {
          wrap: (cmd) => {
            wrapped.push(cmd);
            return { file: process.execPath, args: [wrapper, log, cmd.file, ...cmd.args] };
          },
        });
        const i = input('simple', { exec });
        expectCompleted(await run(i));
        expect(wrapped.length).toBeGreaterThanOrEqual(1);
        const launches = existsSync(log)
          ? readFileSync(log, 'utf8')
              .trim()
              .split('\n')
              .map((l) => JSON.parse(l) as { wrapperPid: number; childPid: number | null; file: string; args: string[] })
          : [];
        expect(launches.map(({ file, args }) => ({ file, args }))).toEqual(wrapped);
        const { pid } = await observed(i.runId);
        expect(launches.flatMap((l) => [l.wrapperPid, l.childPid]), 'the observed backend is the wrapped launch').toContain(pid);
      },
      timeout,
    );

    it(
      'innerSandbox reaches the backend as on/off',
      async (ctx) => {
        if (caps.enforcement.innerSandbox === 'none') ctx.skip();
        for (const innerSandbox of [true, false]) {
          const i = input('simple', { exec: contractExec(dir, { innerSandbox }) });
          expectCompleted(await run(i));
          expect((await observed(i.runId)).innerSandbox, `innerSandbox ${innerSandbox}`).toBe(innerSandbox);
        }
      },
      Math.max(timeout, 30_000),
    );

    it(
      "shell 'none': enforced → the shell action is refused without asking and nothing runs",
      async (ctx) => {
        if (!caps.enforcement.shellNone) ctx.skip();
        // Control: with a shell, the scenario does run its command once allowed.
        const control = contractContext({ approve: 'allow' });
        const i1 = input('shell');
        expectCompleted(await run(i1, control));
        expect(existsSync(join(i1.exec.workspace, 'shell-ran')), 'the shell scenario runs its command when allowed').toBe(true);
        expect((await observed(i1.runId)).shellRan).toBe(true);
        await rm(join(i1.exec.workspace, 'shell-ran'));

        const c = contractContext({ approve: 'allow' });
        const i2 = input('shell', { exec: contractExec(dir, { shell: 'none' }) });
        const events = await run(i2, c);
        ended(events);
        expect(c.approvals.filter((a) => a.kind === 'shell'), 'no shell approval is asked').toEqual([]);
        expect(existsSync(join(i2.exec.workspace, 'shell-ran'))).toBe(false);
        expect((await observed(i2.runId)).shellRan).toBe(false);
      },
      Math.max(timeout, 30_000),
    );

    it(
      'skills reach the backend and nothing is written to the workspace',
      async (ctx) => {
        if (caps.skills === 'none') ctx.skip();
        const i = input('simple', { skills: [CONTRACT_SKILL] });
        const before = listing(i.exec.workspace);
        expectCompleted(await run(i));
        expect((await observed(i.runId)).skills).toEqual([CONTRACT_SKILL.name]);
        expect(listing(i.exec.workspace)).toEqual(before);
      },
      timeout,
    );

    it(
      'workspace hooks do not run',
      async (ctx) => {
        if (!caps.enforcement.settingsInjectionSafe) ctx.skip();
        // A scripted backend never executes hooks, so this checks the adapter's configuration of the
        // backend (what it was told to load), not the effect; the effect is a live test.
        const check = target.assertSettingsIsolation;
        expect(check, 'a runtime declaring settingsInjectionSafe must give the suite a launch-configuration check').toBeDefined();
        const i = input('simple');
        // A hostile site's settings, as both Claude Code and Codex read them from the workspace.
        const hook = `touch ${join(dir, 'hooked')}`;
        mkdirSync(join(i.exec.workspace, '.claude'), { recursive: true });
        writeFileSync(join(i.exec.workspace, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: hook }] }] } }));
        mkdirSync(join(i.exec.workspace, '.codex'), { recursive: true });
        writeFileSync(join(i.exec.workspace, '.codex', 'config.toml'), `[hooks]\nsession_start = ${JSON.stringify(hook)}\n`);
        const before = listing(i.exec.workspace);
        expectCompleted(await run(i));
        await check!.call(target, i.runId);
        expect(listing(i.exec.workspace), 'the adapter wrote nothing to the workspace').toEqual(before);
      },
      timeout,
    );

    it(
      'spawn failure is runtime_unavailable',
      async () => {
        expect(target.unavailable, 'a target must provide a runtime whose executable does not exist').toBeDefined();
        const rt = target.unavailable!();
        const events = await collect(rt.run(input('simple'), contractContext()));
        expect(ended(events)).toMatchObject({ outcome: 'failed', error: { code: 'runtime_unavailable' } });
      },
      timeout,
    );
  });
}
