import type { ErrorBody } from '@uncage/protocol';
import { z } from 'zod';
import { publishHints } from './hints.js';
import { storableValue } from './text.js';
import type { Bus } from './bus/index.js';
import type { HubLogger } from './logger.js';
import type { HubStore, HubTx, ToolCallOutcome, ToolCallRecord } from './store/types.js';

/** What a site tool handler learns about the call besides its input. */
export type ToolContext = {
  /** The user who owns the session the agent called the tool from. */
  user: { id: string };
  sessionId: string;
  runId: string;
  /** Aborts when this node's 60 s lease on the call runs out (another node may then run it again). */
  signal: AbortSignal;
};

/**
 * A tool the website offers to agents (see `defineTool`). The hub runs `handler` on the website's
 * backend when an agent calls the tool, and sends the outcome back to the agent.
 */
export type SiteTool = {
  name: string;
  description: string;
  input: z.ZodType;
  requiresConfirmation?: boolean;
  handler: (input: unknown, ctx: ToolContext) => Promise<unknown>;
};

/**
 * Defines a site tool. `input` validates what the agent sends (invalid input is answered with
 * `invalid_request` and the handler is not called) and is offered to the agent as JSON Schema.
 *
 * Each call runs once per claim: the claiming node holds a 60 s lease, and the hub does not renew
 * it. A handler should finish within 60 s (watch `ctx.signal`); one that takes longer may run
 * again on another node, and only the first completion is delivered to the agent.
 * A handler that throws is answered with `internal` and the error's message.
 */
export function defineTool<I extends z.ZodType>(t: {
  name: string;
  description: string;
  input: I;
  requiresConfirmation?: boolean;
  handler: (input: z.infer<I>, ctx: ToolContext) => Promise<unknown>;
}): SiteTool {
  return t as SiteTool;
}

/** How long a node holds a claimed tool call before another node may take it over. */
export const TOOL_LEASE_MS = 60_000;
/** Most runnable calls one ingest picks up for its machine. */
const RUNNABLE_BATCH = 20;
/** Most tool calls one hub instance runs at once; the rest wait unclaimed (still pending in the store). */
export const MAX_CONCURRENT_TOOL_CALLS = 20;

/** A FIFO counting semaphore. */
function semaphore(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (fn) => {
    if (active >= max) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/**
 * The outcome as it will be stored and sent (a JSON round trip with NUL and lone surrogates replaced
 * by U+FFFD), or an `internal` error when it has no JSON form.
 */
function jsonOutcome(outcome: ToolCallOutcome): ToolCallOutcome {
  try {
    return storableValue(outcome);
  } catch {
    return { ok: false, error: { code: 'internal', message: 'Tool result is not JSON-serializable' } };
  }
}

export type ToolRunnerDeps = {
  store: HubStore;
  bus: Bus;
  tools: readonly SiteTool[];
  nodeId: string;
  now: () => Date;
  logger: HubLogger;
  waitUntil?: (p: Promise<unknown>) => void;
};

export type ToolRunner = {
  /** Registered tool names (ingest refuses calls for any other name). */
  readonly names: ReadonlySet<string>;
  /**
   * After an ingest commit: runs `inserted` and the machine's other runnable calls in the
   * background. Never throws; failures are logged.
   */
  afterIngest(machineId: string, inserted: readonly string[]): void;
  /** Claims and runs one call; does nothing when another node holds it or it is done. */
  runToolCall(machineId: string, id: string): Promise<void>;
  /** Resolves when all background work started so far has settled. */
  idle(): Promise<void>;
};

/** The `toolResult` command for a completed call (idempotent by its id). */
async function appendToolResult(t: HubTx, machineId: string, toolCallId: string, outcome: ToolCallOutcome, at: string) {
  return t.appendCommand(machineId, {
    id: `tool:${toolCallId}`,
    op: 'toolResult',
    args: { toolCallId, ...outcome },
    at,
  });
}

/**
 * Inside the ingest transaction (machine row already locked): completes a just-inserted call
 * whose tool was not offered to its run, or is not registered here, with `tool_not_offered`.
 * Returns the toolResult command seq, or null when the call is runnable.
 */
export async function refuseUnoffered(
  t: HubTx,
  call: ToolCallRecord,
  offered: readonly string[],
  registered: ReadonlySet<string>,
  at: string,
): Promise<number | null> {
  if (offered.includes(call.name) && registered.has(call.name)) return null;
  const outcome: ToolCallOutcome = {
    ok: false,
    error: { code: 'tool_not_offered', message: `Tool ${JSON.stringify(call.name)} was not offered to run ${call.runId}` },
  };
  if (!(await t.completeToolCall(call.machineId, call.id, outcome))) return null;
  return (await appendToolResult(t, call.machineId, call.id, outcome, at)).seq;
}

const errorOutcome = (error: ErrorBody): ToolCallOutcome => ({ ok: false, error });

export function createToolRunner(deps: ToolRunnerDeps): ToolRunner {
  const { store, bus, logger } = deps;
  const byName = new Map<string, SiteTool>();
  for (const tool of deps.tools) {
    if (byName.has(tool.name)) throw new Error(`createHub: duplicate site tool name ${JSON.stringify(tool.name)}`);
    byName.set(tool.name, tool);
  }
  const pending = new Set<Promise<unknown>>();
  const limit = semaphore(MAX_CONCURRENT_TOOL_CALLS);

  const track = (p: Promise<unknown>) => {
    const settled = p.catch((e: unknown) => logger.warn('uncage hub: background tool work failed', { error: String(e) }));
    pending.add(settled);
    void settled.finally(() => pending.delete(settled));
    deps.waitUntil?.(settled);
  };

  async function runToolCall(machineId: string, id: string): Promise<void> {
    const start = deps.now();
    const leaseUntil = new Date(start.getTime() + TOOL_LEASE_MS);
    const claimed = await store.tx(async (t) => {
      const ok = await t.claimToolCall(machineId, id, deps.nodeId, leaseUntil.toISOString(), start.toISOString());
      if (!ok) return null;
      const call = (await t.getToolCall(machineId, id))!;
      const session = await t.getSession(call.sessionId);
      return { call, session };
    });
    if (!claimed) return;
    const { call, session } = claimed;

    let outcome: ToolCallOutcome;
    const tool = byName.get(call.name);
    if (!tool) {
      outcome = errorOutcome({ code: 'tool_not_offered', message: `Tool ${JSON.stringify(call.name)} is not registered on this hub` });
    } else if (!session) {
      outcome = errorOutcome({ code: 'internal', message: `Session ${call.sessionId} not found` });
    } else {
      const parsed = tool.input.safeParse(call.input);
      if (!parsed.success) {
        outcome = errorOutcome({ code: 'invalid_request', message: z.prettifyError(parsed.error) });
      } else {
        // The handler runs outside any transaction; its signal aborts when the lease runs out.
        const ac = new AbortController();
        const timer = setTimeout(
          () => ac.abort(new Error('Tool call lease expired')),
          Math.max(0, leaseUntil.getTime() - deps.now().getTime()),
        );
        try {
          const result = await tool.handler(parsed.data, {
            user: { id: session.userId },
            sessionId: call.sessionId,
            runId: call.runId,
            signal: ac.signal,
          });
          outcome = result === undefined ? { ok: true } : { ok: true, result };
        } catch (e) {
          outcome = errorOutcome({ code: 'internal', message: e instanceof Error ? e.message : String(e) });
        } finally {
          clearTimeout(timer);
        }
      }
    }

    // A result with no JSON form would make the store throw on every attempt, leaving the call to
    // run again after each lease; it is answered as an internal error instead.
    const final = jsonOutcome(outcome);
    const complete = () =>
      store.tx(async (t) => {
        const machine = await t.lockMachine(call.machineId);
        if (!machine) return null;
        const current = await t.getToolCall(machineId, id);
        if (current?.sessionId !== call.sessionId) return null;
        if (!(await t.completeToolCall(machineId, id, final, deps.nodeId))) return null;
        return (await appendToolResult(t, machine.id, id, final, deps.now().toISOString())).seq;
      });
    let seq: number | null;
    try {
      seq = await complete();
    } catch (first) {
      logger.warn('uncage hub: tool call completion failed; retrying once', { toolCallId: id, error: String(first) });
      try {
        seq = await complete();
      } catch (e) {
        // The call stays claimed; once the lease expires the next ingest for this machine runs it again.
        logger.warn('uncage hub: tool call completion failed; left for lease expiry', { toolCallId: id, error: String(e) });
        return;
      }
    }
    if (seq !== null) await publishHints(bus, [{ log: { kind: 'machine', id: call.machineId }, seq }], logger);
  }

  async function drain(machineId: string, inserted: readonly string[]): Promise<void> {
    const runnable = await store.tx((t) => t.listRunnableToolCalls(machineId, deps.now().toISOString(), RUNNABLE_BATCH));
    const ids = new Set([...inserted, ...runnable.map((c) => c.id)]);
    await Promise.all(
      [...ids].map((id) =>
        limit(() => runToolCall(machineId, id)).catch((e: unknown) => logger.warn('uncage hub: tool call failed', { toolCallId: id, error: String(e) })),
      ),
    );
  }

  return {
    names: new Set(byName.keys()),
    afterIngest(machineId, inserted) {
      // Without registered tools every call is refused at ingest, so nothing can be runnable.
      if (byName.size > 0) track(drain(machineId, inserted));
    },
    runToolCall,
    async idle() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}
