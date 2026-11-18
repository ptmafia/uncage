import type { ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { RuntimeSource } from '@uncage/agent';
import type {
  ApprovalAnswer,
  ApprovalRequest,
  ErrorBody,
  RunContext,
  RunInput,
  Runtime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeMeta,
  RuntimeProbe,
  SiteToolOutcome,
} from '@uncage/protocol';
import { KILL_GRACE_MS, killTree, reapGroup, spawnRun } from '@uncage/protocol/node';
import { BACKGROUND_CHILD_SCRIPT } from './fake-backends.js';

/**
 * One step of a fake runtime's script, executed in order:
 * - `emit`: yield the event as-is.
 * - `approval`: ask for an approval (the answer lands in `approvals`).
 * - `tool`: call a site tool (the outcome lands in `toolResults`).
 * - `waitForCancel`: wait until the run is cancelled (or otherwise aborted), then end without `run.ended`.
 * - `end: 'completed'`: yield `run.ended completed` and end.
 * - `fail`: yield `run.ended failed` with this error and end.
 * - `throw`: throw an `Error` with this message (the host reports `runtime_error`).
 * - `sleepMs`: wait this long (cut short when the run is aborted).
 * - `waitFor`: await the promise the function returns (a test-controlled gate).
 * - `returnWithoutEnd`: end without `run.ended` (the host reports `runtime_error`).
 *
 * A script that runs out of steps without `end`, `fail` or `returnWithoutEnd` ends with
 * `run.ended completed`.
 */
export type FakeRuntimeStep =
  | { emit: RuntimeEvent }
  | { approval: ApprovalRequest }
  | { tool: string; input: unknown }
  | { waitForCancel: true }
  | { end: 'completed' }
  | { fail: ErrorBody }
  | { throw: string }
  | { sleepMs: number }
  | { waitFor: () => Promise<unknown> }
  | { returnWithoutEnd: true };

/** A scriptable `Runtime` that records what happened to it. */
export type FakeRuntime = Runtime & {
  /** Every run input, in start order. */
  readonly runs: RunInput[];
  /** Every approval answer the runtime received, in order. */
  readonly approvals: ApprovalAnswer[];
  /** Every site tool outcome the runtime received, in order. */
  readonly toolResults: SiteToolOutcome[];
  /** Run ids whose script ended (completed, failed, threw or was aborted), in end order. */
  readonly finished: string[];
};

/** The fake's capabilities: in-process site tools, every 1.0 must, and every enforcement guarantee. */
export const FAKE_CAPABILITIES: RuntimeCapabilities = {
  siteTools: 'in-process',
  approvals: true,
  resume: true,
  cancel: true,
  skills: 'prompt',
  attachments: { images: false, files: false, maxBytes: 0 },
  models: [{ id: 'fake-model', label: 'Fake model' }],
  modelsAuthoritative: true,
  efforts: [],
  permissions: {
    read: { native: 'read', exact: true },
    write: { native: 'write', exact: true },
    grant: { native: 'grant', exact: true },
  },
  enforcement: { shellNone: true, innerSandbox: 'nests', settingsInjectionSafe: true, proxyEnv: false },
};


const aborted = (signal: AbortSignal): Promise<void> =>
  signal.aborted ? Promise.resolve() : new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    if (signal.aborted) done();
    else signal.addEventListener('abort', done, { once: true });
  });

/**
 * The backend process each fake run starts (X3: every run has a real child). It records its
 * `BackendObservation` to `UNCAGE_FAKE_RECORD` (on `end`, exit or SIGTERM) and acts on JSON lines
 * from stdin: `site` notes a site tool call, `shell` runs the `shell` scenario's command (creates
 * `shell-ran` in its cwd), `child` starts a process left running in its process group (recorded in
 * `childPids`), `crash` exits with code 1, `end` exits with code 0.
 */
const BACKEND_SOURCE = `
import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const init = JSON.parse(process.argv[2]);
const file = process.env.UNCAGE_FAKE_RECORD;
const env = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
const obs = { runId: init.runId, spawned: { file: process.execPath, args: process.argv.slice(1), cwd: process.cwd(), env },
  nativeMode: init.nativeMode, innerSandbox: init.innerSandbox, resumedFrom: init.resumedFrom, skills: init.skills,
  siteToolCalls: [], shellRan: false, pid: process.pid };
let written = false;
const flush = () => { if (written || !file) return; written = true; appendFileSync(file, JSON.stringify(obs) + '\\n'); };
process.on('exit', flush);
for (const [sig, n] of [['SIGTERM', 15], ['SIGINT', 2], ['SIGHUP', 1]]) process.on(sig, () => { flush(); process.exit(128 + n); });
const ack = (seq) => process.stdout.write(JSON.stringify({ ack: seq }) + '\\n');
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
    if (m.op === 'site') obs.siteToolCalls.push(m.name);
    else if (m.op === 'shell') { writeFileSync(join(process.cwd(), 'shell-ran'), ''); obs.shellRan = true; }
    else if (m.op === 'child') {
      const c = spawn(process.execPath, ['-e', ${JSON.stringify(BACKGROUND_CHILD_SCRIPT)}], { stdio: 'ignore', windowsHide: true });
      c.on('error', () => {});
      c.unref();
      if (c.pid !== undefined) (obs.childPids ??= []).push(c.pid);
    }
    else if (m.op === 'crash') process.exit(1);
    else if (m.op === 'end') process.exit(0);
    ack(m.seq);
  }
});
process.stdin.on('end', () => process.exit(0));
process.stdout.write(JSON.stringify({ ready: true }) + '\\n');
`;

class BackendGone extends Error {}

/** The parent's handle on one run's backend process. */
class Backend {
  private seq = 0;
  private readonly acks = new Map<number, () => void>();
  readonly exited: Promise<number | null>;
  readonly ready: Promise<void>;
  private gone = false;
  private stopping?: Promise<void>;

  constructor(readonly child: ChildProcess) {
    let onReady!: () => void;
    let onFail!: (e: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      onReady = resolve;
      onFail = reject;
    });
    this.exited = new Promise((resolve) => {
      child.once('exit', (code) => {
        this.gone = true;
        onFail(new BackendGone(`the backend exited with code ${code}`));
        for (const fail of this.acks.values()) fail();
        this.acks.clear();
        resolve(code);
      });
      child.once('error', (e) => {
        this.gone = true;
        onFail(e);
        for (const fail of this.acks.values()) fail();
        this.acks.clear();
        resolve(null);
      });
    });
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let m: { ready?: true; ack?: number };
      try {
        m = JSON.parse(line) as typeof m;
      } catch {
        return;
      }
      if (m.ready) onReady();
      if (typeof m.ack === 'number') this.acks.get(m.ack)?.();
    });
    child.stdin!.on('error', () => undefined);
  }

  /** Sends one op and waits until the backend acted on it; rejects if the backend is gone. */
  op(o: { op: 'site'; name: string } | { op: 'shell' } | { op: 'child' }): Promise<void> {
    if (this.gone) return Promise.reject(new BackendGone('the backend is gone'));
    const seq = ++this.seq;
    return new Promise<void>((resolve, reject) => {
      this.acks.set(seq, () => {
        this.acks.delete(seq);
        if (this.gone) reject(new BackendGone('the backend exited'));
        else resolve();
      });
      this.child.stdin!.write(`${JSON.stringify({ ...o, seq })}\n`);
    });
  }

  /** Makes the backend exit with code 1 and waits for it. */
  async crash(): Promise<number | null> {
    if (!this.gone) this.child.stdin!.write(`${JSON.stringify({ op: 'crash' })}\n`);
    return this.exited;
  }

  /**
   * Tells the backend to end, then kills its process tree if it is still alive after
   * `KILL_GRACE_MS`; once it exited, what it left in its process group is reaped. Idempotent.
   */
  stop(): Promise<void> {
    this.stopping ??= (async () => {
      if (this.gone) {
        reapGroup(this.child);
        return;
      }
      this.child.stdin!.write(`${JSON.stringify({ op: 'end' })}\n`);
      let timer: NodeJS.Timeout | undefined;
      const late = await Promise.race([
        this.exited.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), KILL_GRACE_MS);
        }),
      ]);
      clearTimeout(timer);
      if (late) await killTree(this.child, KILL_GRACE_MS);
      reapGroup(this.child);
    })();
    return this.stopping;
  }
}

/**
 * A fake runtime (id default `fake`). Every run starts one real backend process (through
 * `spawnRun`: `exec.wrap`, cwd `exec.workspace`, env exactly `exec.env` plus `meta.stateEnv` =
 * `exec.stateDir` when both are set) that records a `BackendObservation` to `UNCAGE_FAKE_RECORD`,
 * and ends it with the run.
 *
 * With `script`, each run plays `script(input)`. Without, the first word of the prompt picks a
 * contract scenario (`runtimeContract`): `simple`, `background`, `approval`, `site-tool`, `slow`,
 * `crash`, `shell`, `unknown-native`, `remember <word>` / `recall`, `not-logged-in`; anything else
 * echoes the prompt. `background` and `slow` make the backend start a process it leaves running in
 * its group (`childPids`).
 *
 * Its probe answers `opts.probe` (default available, version `0.0.0-fake`, logged in) and its
 * capabilities are `FAKE_CAPABILITIES` with `opts.capabilities` merged over them. Steps after an
 * abort are not played.
 */
export function fakeRuntime(
  opts: {
    id?: string;
    script?: (input: RunInput) => FakeRuntimeStep[];
    probe?: RuntimeProbe;
    capabilities?: Partial<RuntimeCapabilities>;
    meta?: Partial<RuntimeMeta>;
    /** The executable that plays the backend (default: this Node); a missing file fails the launch (`runtime_unavailable`). */
    file?: string;
  } = {},
): FakeRuntime {
  const id = opts.id ?? 'fake';
  const runs: RunInput[] = [];
  const approvals: ApprovalAnswer[] = [];
  const toolResults: SiteToolOutcome[] = [];
  const finished: string[] = [];
  const probe: RuntimeProbe = opts.probe ?? { available: true, version: '0.0.0-fake', login: 'ok' };
  const meta: RuntimeMeta = {
    id,
    displayName: 'Fake runtime',
    stateEnv: null,
    credentialEnv: [],
    requiredEnv: [],
    modelHosts: [],
    ...opts.meta,
  };
  const capabilities: RuntimeCapabilities = { ...FAKE_CAPABILITIES, ...opts.capabilities };
  /** Native sessions of the scenario mode: ref → remembered word. */
  const sessions = new Map<string, { memory?: string }>();
  let refSeq = 0;
  let msgSeq = 0;

  function startBackend(input: RunInput): Backend {
    const { exec } = input;
    mkdirSync(exec.scratchDir, { recursive: true });
    const script = join(exec.scratchDir, 'fake-backend.mjs');
    writeFileSync(script, BACKEND_SOURCE);
    const init = {
      runId: input.runId,
      nativeMode: capabilities.permissions[input.permission]?.native ?? null,
      innerSandbox: capabilities.enforcement.innerSandbox === 'none' ? null : exec.innerSandbox,
      resumedFrom: input.nativeRef ?? null,
      skills: input.skills.map((s) => s.name),
    };
    const env = { ...exec.env, ...(meta.stateEnv && exec.stateDir !== null && { [meta.stateEnv]: exec.stateDir }) };
    return new Backend(spawnRun({ file: opts.file ?? process.execPath, args: [script, JSON.stringify(init)] }, { cwd: exec.workspace, env, wrap: exec.wrap }));
  }

  async function* playScript(input: RunInput, ctx: RunContext): AsyncGenerator<RuntimeEvent> {
    for (const step of opts.script!(input)) {
      if (ctx.signal.aborted) return;
      if ('emit' in step) yield step.emit;
      else if ('approval' in step) approvals.push(await ctx.requestApproval(step.approval));
      else if ('tool' in step) toolResults.push(await ctx.callSiteTool(step.tool, step.input));
      else if ('waitForCancel' in step) return await aborted(ctx.signal);
      else if ('end' in step) {
        yield { type: 'run.ended', outcome: 'completed' };
        return;
      } else if ('fail' in step) {
        yield { type: 'run.ended', outcome: 'failed', error: step.fail };
        return;
      } else if ('throw' in step) throw new Error(step.throw);
      else if ('sleepMs' in step) await sleep(step.sleepMs, ctx.signal);
      else if ('waitFor' in step) await step.waitFor();
      else return;
    }
    if (!ctx.signal.aborted) yield { type: 'run.ended', outcome: 'completed' };
  }

  async function* playScenario(input: RunInput, ctx: RunContext, be: Backend): AsyncGenerator<RuntimeEvent> {
    const failed = (code: string, message: string): RuntimeEvent => ({ type: 'run.ended', outcome: 'failed', error: { code, message } });
    let ref = input.nativeRef;
    if (ref !== undefined && !sessions.has(ref)) {
      yield failed('native_session_lost', `no native session ${ref}`);
      return;
    }
    if (ref === undefined) {
      ref = `fake_ses_${++refSeq}`;
      sessions.set(ref, {});
    }
    const session = sessions.get(ref)!;
    yield { type: 'session.ref', ref };

    function* message(chunks: string[], extensions?: Record<string, unknown>): Generator<RuntimeEvent> {
      const messageId = `msg_${++msgSeq}`;
      const ext = extensions && { extensions };
      yield { type: 'message.started', messageId, ...ext };
      for (const text of chunks) yield { type: 'message.delta', messageId, text, ...ext };
      yield { type: 'message.completed', messageId, text: chunks.join(''), ...ext };
    }

    /** A shell action: refused without asking when the site has no shell, else asks first. */
    async function* shellAction(command: string, effect: () => Promise<string>): AsyncGenerator<RuntimeEvent, 'ran' | 'declined'> {
      const toolId = `tool_${++msgSeq}`;
      yield { type: 'tool.started', toolId, name: 'shell', kind: 'shell', title: command, input: { command } };
      if (input.exec.shell === 'none') {
        yield { type: 'tool.failed', toolId, error: 'the shell is disabled for this site', declined: true };
        return 'declined';
      }
      const answer = await ctx.requestApproval({ toolId, kind: 'shell', title: command, command }).catch((): ApprovalAnswer => 'deny');
      if (answer !== 'allow') {
        yield { type: 'tool.failed', toolId, error: 'declined', declined: true };
        return 'declined';
      }
      yield { type: 'tool.completed', toolId, output: await effect() };
      return 'ran';
    }

    const [word = '', ...rest] = input.prompt.trim().split(/\s+/);
    switch (word) {
      case 'simple':
        yield* message(['Hello', ' from fake runtime']);
        break;
      case 'background':
        await be.op({ op: 'child' });
        yield* message(['Hello', ' from fake runtime']);
        break;
      case 'approval': {
        const r = yield* shellAction('echo hello', async () => 'hello\n');
        yield* message([r === 'ran' ? 'Ran it.' : 'Okay, I did not run it.']);
        break;
      }
      case 'shell': {
        const r = yield* shellAction('touch shell-ran', async () => {
          await be.op({ op: 'shell' });
          return '';
        });
        yield* message([r === 'ran' ? 'Touched it.' : 'Okay, I did not run it.']);
        break;
      }
      case 'site-tool': {
        const toolId = `tool_${++msgSeq}`;
        const toolInput = { text: 'hi' };
        yield { type: 'tool.started', toolId, name: 'echo', kind: 'site', input: toolInput };
        await be.op({ op: 'site', name: 'echo' });
        const outcome = await ctx.callSiteTool('echo', toolInput).catch(
          (e: unknown): SiteToolOutcome => ({ ok: false, error: { code: 'internal', message: e instanceof Error ? e.message : String(e) } }),
        );
        toolResults.push(outcome);
        if (outcome.ok) {
          const text = typeof outcome.result === 'string' ? outcome.result : JSON.stringify(outcome.result);
          yield { type: 'tool.completed', toolId, output: text };
          yield* message([text]);
        } else {
          yield { type: 'tool.failed', toolId, error: `${outcome.error.code}: ${outcome.error.message}` };
          yield* message(['The site tool failed.']);
        }
        break;
      }
      case 'slow': {
        await be.op({ op: 'child' });
        const messageId = `msg_${++msgSeq}`;
        yield { type: 'message.started', messageId };
        for (let i = 0; !ctx.signal.aborted; i++) {
          yield { type: 'message.delta', messageId, text: `chunk ${i} ` };
          await sleep(50, ctx.signal);
        }
        return;
      }
      case 'crash': {
        const messageId = `msg_${++msgSeq}`;
        yield { type: 'message.started', messageId };
        yield { type: 'message.delta', messageId, text: 'About to' };
        const code = await be.crash();
        yield failed('runtime_disconnected', `the backend exited with code ${code}`);
        return;
      }
      case 'unknown-native':
        yield* message(['Done', ' with native items.'], { native: { type: 'fakeNativeItem', payload: { flavour: 'unmapped' } } });
        break;
      case 'remember':
        session.memory = rest.join(' ');
        yield* message(['Noted', '.']);
        break;
      case 'recall':
        yield* message(['remembered ', session.memory ?? 'nothing']);
        break;
      case 'not-logged-in':
        yield failed('auth_required', 'Not logged in');
        return;
      default:
        yield* message(['echo: ', input.prompt]);
    }
    if (!ctx.signal.aborted) yield { type: 'run.ended', outcome: 'completed' };
  }

  async function* play(input: RunInput, ctx: RunContext): AsyncGenerator<RuntimeEvent> {
    runs.push(input);
    let be: Backend | undefined;
    const onAbort = () => void be?.stop();
    try {
      be = startBackend(input);
      try {
        await be.ready;
      } catch (e) {
        const notFound = (e as NodeJS.ErrnoException).code === 'ENOENT';
        yield { type: 'run.ended', outcome: 'failed', error: { code: notFound ? 'runtime_unavailable' : 'runtime_error', message: `the backend did not start: ${(e as Error).message}` } };
        return;
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      if (opts.script) yield* playScript(input, ctx);
      else {
        try {
          yield* playScenario(input, ctx, be);
        } catch (e) {
          if (!(e instanceof BackendGone)) throw e;
          if (!ctx.signal.aborted) yield { type: 'run.ended', outcome: 'failed', error: { code: 'runtime_disconnected', message: e.message } };
        }
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      await be?.stop();
      finished.push(input.runId);
    }
  }

  return {
    meta,
    runs,
    approvals,
    toolResults,
    finished,
    probe: async () => ({ ...probe }),
    capabilities: async () => structuredClone(capabilities),
    run: (input, ctx) => play(input, ctx),
  };
}

/** A `RuntimeSource` that hands the agent `rt` (no import). */
export function fakeRuntimeSource(rt: Runtime): RuntimeSource {
  return { id: rt.meta.id, load: async () => rt };
}
