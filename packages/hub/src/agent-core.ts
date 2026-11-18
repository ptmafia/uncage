import {
  MAX_REPORTS,
  AgentHelloRequestSchema,
  AgentReportsRequestSchema,
  PROTOCOL,
  negotiate,
  type AgentCommandsResponse,
  type AgentHelloResponse,
  type AgentReportsResponse,
  type Command,
  type ProtocolRange,
} from '@uncage/protocol';
import { z } from 'zod';
import { machineByToken } from './auth.js';
import { waitForLog, type Bus } from './bus/index.js';
import { HubHttpError } from './http/errors.js';
import { publishHints } from './hints.js';
import { ingest } from './ingest.js';
import type { HubLogger } from './logger.js';
import type { HubStore, HubTx, MachineRecord } from './store/types.js';
import type { ToolRunner } from './tools.js';

export type AgentApiDeps = {
  store: HubStore;
  bus: Bus;
  longPollMs: number;
  pollIntervalMs: number;
  now: () => Date;
  logger: HubLogger;
  toolRunner: ToolRunner;
  /** Aborted when the hub closes: open long-polls end at once. */
  closeSignal?: AbortSignal;
};

/**
 * The agent operations, independent of transport (HTTP routes and the WebSocket channel both call
 * these). Request errors are thrown as `HubHttpError` carrying the HTTP status of the operation.
 */
export type AgentCore = {
  /** Resolves a machine token to a live machine (null = missing, unknown or revoked) and touches presence. */
  authenticate(token: string | null): Promise<MachineRecord | null>;
  /** `body` is the hello request body (validated here). 409 when no protocol version is shared. */
  hello(m: MachineRecord, body: unknown): Promise<AgentHelloResponse>;
  /**
   * Commands after `after`, waiting up to `longPollMs`; `[]` on timeout, `signal` abort or hub close.
   * A `startRun` whose run is no longer `queued` is marked `stale: true` (see `markStale`).
   */
  commands(m: MachineRecord, after: number, signal: AbortSignal): Promise<AgentCommandsResponse>;
  /** `body` is the reports request body (validated here); 413 over `MAX_REPORTS`, 409 on a gap. */
  reports(m: MachineRecord, body: unknown): Promise<AgentReportsResponse>;
};

/** Presence writes are batched: `lastSeenAt` moves at most once per this interval. */
const TOUCH_INTERVAL_MS = 30_000;
/** Most commands returned by one poll; the agent asks again with the new cursor. */
const COMMAND_BATCH = 100;

/** The most characters kept of a hello's `agentVersion`, `name` and `os`. */
export const MAX_HELLO_FIELD_CHARS = 256;
const field = (s: string) => s.slice(0, MAX_HELLO_FIELD_CHARS);

/**
 * Marks each `startRun` whose run is no longer `queued` when the command is read `stale: true`: the
 * run already started (and maybe ended), or was cancelled or failed before the agent got to it. An
 * agent that reads the log again (lost state, a reset cursor) then records the command without
 * launching the run a second time. A run the hub does not know is left unmarked.
 */
async function markStale(t: HubTx, commands: Command[]): Promise<Command[]> {
  const out: Command[] = [];
  for (const c of commands) {
    const runId = c.op === 'startRun' && typeof c.args === 'object' && c.args !== null ? (c.args as { runId?: unknown }).runId : undefined;
    const run = typeof runId === 'string' ? await t.getRun(runId) : null;
    out.push(run && run.state !== 'queued' ? { ...c, stale: true } : c);
  }
  return out;
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HubHttpError(400, { code: 'invalid_request', message: z.prettifyError(r.error) });
  return r.data;
}

/** Builds the transport-neutral agent operations over the hub's store, bus and tool runner. */
export function createAgentCore(deps: AgentApiDeps): AgentCore {
  const { store, bus, logger } = deps;
  const nowIso = () => deps.now().toISOString();

  return {
    async authenticate(token) {
      const machine = await machineByToken(token, store);
      if (!machine) return null;
      // Presence first, in its own short tx (machine row only), so refused requests still count as seen.
      await store.tx((t) => t.touchMachine(machine.id, nowIso(), TOUCH_INTERVAL_MS));
      return machine;
    },

    async hello(machine, body) {
      const hello = parse(AgentHelloRequestSchema, body);
      const agent = hello.protocol as ProtocolRange;
      const protocol = negotiate(PROTOCOL, agent);
      if (!protocol) {
        throw new HubHttpError(409, {
          code: 'incompatible_protocol',
          message: 'The agent and the hub share no protocol version; upgrade the older side',
          details: { hub: PROTOCOL, agent },
        });
      }
      const out = await store.tx(async (t) => {
        await t.updateMachine(machine.id, {
          protocol,
          agentVersion: field(hello.agentVersion),
          name: field(hello.name),
          os: field(hello.os),
        });
        return {
          reportCursor: await t.getReportCursor(machine.id),
          commandCursorHint: await t.lastCommandSeq(machine.id),
        };
      });
      return { protocol, ...out };
    },

    async commands(machine, after, signal) {
      // Each poll also retries the machine's runnable tool calls (e.g. a lease orphaned by a node
      // that died), so they do not wait for the agent's next report. A no-op without site tools.
      deps.toolRunner.afterIngest(machine.id, []);
      const commands = await waitForLog({
        bus,
        log: { kind: 'machine', id: machine.id },
        after,
        read: (a) => store.tx(async (t) => markStale(t, await t.readCommands(machine.id, a, COMMAND_BATCH))),
        timeoutMs: deps.longPollMs,
        pollIntervalMs: deps.pollIntervalMs,
        signal: deps.closeSignal ? AbortSignal.any([signal, deps.closeSignal]) : signal,
      });
      return { commands };
    },

    async reports(machine, raw) {
      const body = parse(AgentReportsRequestSchema, raw);
      if (body.reports.length > MAX_REPORTS) {
        throw new HubHttpError(413, { code: 'invalid_request', message: `At most ${MAX_REPORTS} reports per request` });
      }
      const result = await ingest(store, machine, body.from, body.reports, { now: nowIso(), logger, tools: deps.toolRunner.names });
      await publishHints(bus, result.hints, logger);
      // Tool handlers run after commit, in the background; this also retries the machine's expired leases.
      deps.toolRunner.afterIngest(machine.id, result.toolCalls);
      return { cursor: result.cursor, skipped: result.skipped };
    },
  };
}
