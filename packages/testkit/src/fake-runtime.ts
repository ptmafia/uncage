import type {
  HostedRuntime,
  HostedRuntimeProbe,
  HostRunContext,
  HostRunInput,
  HostRuntimeEvent,
  RuntimeSource,
  SiteToolOutcome,
} from '@uncage/agent';
import type { ErrorBody } from '@uncage/protocol';

/**
 * One step of a fake runtime's script, executed in order:
 * - `emit`: yield the event as-is.
 * - `approval`: ask the site for an approval with this title (the answer lands in `approvals`).
 * - `tool`: call a site tool (the outcome lands in `toolResults`).
 * - `waitForCancel`: wait until the run is cancelled (or otherwise aborted), then end.
 * - `fail`: yield `run.failed` with this error and end.
 * - `throw`: throw an `Error` with this message (the host reports `runtime_error`).
 * - `sleepMs`: wait this long (cut short when the run is aborted).
 * - `waitFor`: await the promise the function returns (a test-controlled gate).
 */
export type FakeRuntimeStep =
  | { emit: HostRuntimeEvent }
  | { approval: string }
  | { tool: string; input: unknown }
  | { waitForCancel: true }
  | { fail: ErrorBody }
  | { throw: string }
  | { sleepMs: number }
  | { waitFor: () => Promise<unknown> };

/** A scriptable `HostedRuntime` that records what happened to it. */
export type FakeRuntime = HostedRuntime & {
  /** Every run input, in start order. */
  readonly runs: HostRunInput[];
  /** Every approval answer the runtime received, in order. */
  readonly approvals: Array<'allow' | 'deny'>;
  /** Every site tool outcome the runtime received, in order. */
  readonly toolResults: SiteToolOutcome[];
  /** Run ids whose script ended (completed, failed, threw or was aborted), in end order. */
  readonly finished: string[];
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
 * A fake runtime (id default `fake`) that plays `script(input)` for every run. Its probe answers
 * `opts.probe` (default available, version `0.0.0-fake`). Steps after an abort are not played.
 */
export function fakeRuntime(opts: {
  id?: string;
  script: (input: HostRunInput) => FakeRuntimeStep[];
  probe?: HostedRuntimeProbe;
}): FakeRuntime {
  const runs: HostRunInput[] = [];
  const approvals: Array<'allow' | 'deny'> = [];
  const toolResults: SiteToolOutcome[] = [];
  const finished: string[] = [];
  const probe = opts.probe ?? { available: true, version: '0.0.0-fake' };

  async function* play(input: HostRunInput, ctx: HostRunContext): AsyncGenerator<HostRuntimeEvent> {
    runs.push(input);
    try {
      for (const step of opts.script(input)) {
        if (ctx.signal.aborted) return;
        if ('emit' in step) yield step.emit;
        else if ('approval' in step) approvals.push(await ctx.requestApproval({ title: step.approval }));
        else if ('tool' in step) toolResults.push(await ctx.callSiteTool(step.tool, step.input));
        else if ('waitForCancel' in step) return await aborted(ctx.signal);
        else if ('fail' in step) {
          yield { type: 'run.failed', error: step.fail };
          return;
        } else if ('throw' in step) throw new Error(step.throw);
        else if ('sleepMs' in step) await sleep(step.sleepMs, ctx.signal);
        else await step.waitFor();
      }
    } finally {
      finished.push(input.runId);
    }
  }

  return {
    id: opts.id ?? 'fake',
    runs,
    approvals,
    toolResults,
    finished,
    probe: async () => ({ ...probe }),
    run: (input, ctx) => play(input, ctx),
  };
}

/** A `RuntimeSource` that hands the agent `rt` (no import). */
export function fakeRuntimeSource(rt: HostedRuntime): RuntimeSource {
  return { id: rt.id, load: async () => rt };
}
