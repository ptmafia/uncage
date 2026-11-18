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
  enforcement: { shellNone: true, innerSandbox: 'none', settingsInjectionSafe: true, proxyEnv: false },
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
 * A fake runtime (id default `fake`) that plays `script(input)` for every run, in process. Its
 * probe answers `opts.probe` (default available, version `0.0.0-fake`, logged in) and its
 * capabilities are `FAKE_CAPABILITIES` with `opts.capabilities` merged over them. Steps after an
 * abort are not played.
 */
export function fakeRuntime(opts: {
  id?: string;
  script: (input: RunInput) => FakeRuntimeStep[];
  probe?: RuntimeProbe;
  capabilities?: Partial<RuntimeCapabilities>;
  meta?: Partial<RuntimeMeta>;
}): FakeRuntime {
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

  async function* play(input: RunInput, ctx: RunContext): AsyncGenerator<RuntimeEvent> {
    runs.push(input);
    try {
      for (const step of opts.script(input)) {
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
    } finally {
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
