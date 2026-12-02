import {
  MAX_REPORTS,
  AgentHelloRequestSchema,
  AgentReportsRequestSchema,
  GrantStatusSchema,
  PROTOCOL,
  RuntimeViewSchema,
  negotiate,
  type CapabilityManifest,
  type GrantStatus,
  type AgentCommandsResponse,
  type AgentHelloResponse,
  type AgentReportsResponse,
  type Command,
  type ProtocolRange,
  type RuntimeView,
} from '@uncage/protocol';
import { z } from 'zod';
import { resolveMachineToken, type MachineAuth } from './auth.js';
import { waitForLog, type Bus } from './bus/index.js';
import { HubHttpError } from './http/errors.js';
import { publishHints } from './hints.js';
import type { Attention } from './attention.js';
import { ingest, type Hint } from './ingest.js';
import type { HubLogger } from './logger.js';
import type { HubStore, HubTx, MachineRecord } from './store/types.js';
import { displayText } from './text.js';
import type { ToolRunner } from './tools.js';

export type AgentApiDeps = {
  store: HubStore;
  bus: Bus;
  longPollMs: number;
  pollIntervalMs: number;
  now: () => Date;
  logger: HubLogger;
  toolRunner: ToolRunner;
  protocolRange?: ProtocolRange;
  /** Called after commit with the attentions an ingest produced (fire-and-track). */
  attention?: { content: boolean; emit: (list: readonly Attention[]) => void };
  /** The manifest the hub serves and its hash (computed once). */
  served: () => Promise<ServedManifest>;
  /** Aborted when the hub closes: open long-polls end at once. */
  closeSignal?: AbortSignal;
};

/** The site's capability manifest and its `manifestHash`. */
export type ServedManifest = { manifest: CapabilityManifest; hash: string };

/**
 * The agent operations, independent of transport (HTTP routes and the WebSocket channel both call
 * these). Request errors are thrown as `HubHttpError` carrying the HTTP status of the operation.
 */
export type AgentCore = {
  /**
   * Resolves a machine token to a live machine and touches presence; otherwise the 401 body to refuse
   * it with (`machine_revoked` for a revoked machine, else `unauthorized`).
   */
  authenticate(token: string | null): Promise<MachineAuth>;
  /**
   * `body` is the hello request body (validated here). 409 when no protocol version is shared. Records
   * the agent's `grant` when present (see `grant`); the answer carries the served manifest's version and hash.
   */
  hello(m: MachineRecord, body: unknown): Promise<AgentHelloResponse>;
  /** The manifest the hub serves (`GET /agent/manifest`). */
  manifest(): Promise<{ manifest: CapabilityManifest; manifestHash: string }>;
  /**
   * Records what the agent holds for this site (display only, I4). When its hash differs from the
   * served manifest's, appends `grantUpdate { version, hash }` to the machine's command log, once per
   * (reported, served) pair in a row (command id `grant:<reportedHash>:<servedHash>`, ledger X8, B10).
   */
  grant(m: MachineRecord, body: unknown): Promise<void>;
  /** The agent disconnects itself: the machine is revoked and its token stops working. */
  revoke(m: MachineRecord): Promise<void>;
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

/** The most characters kept of a hello's `agentVersion` (`name` and `os` keep `MAX_DISPLAY_CHARS`, 128). */
export const MAX_HELLO_FIELD_CHARS = 256;
/** The most runtimes kept from one hello. */
export const MAX_HELLO_RUNTIMES = 32;

/** The runtimes a hello reports, each read tolerantly (I5): an entry that cannot be read is dropped. */
function helloRuntimes(raw: unknown[]): RuntimeView[] {
  const out: RuntimeView[] = [];
  for (const r of raw.slice(0, MAX_HELLO_RUNTIMES)) {
    const parsed = RuntimeViewSchema.safeParse(r);
    if (!parsed.success) continue;
    const view: Record<string, unknown> = { ...parsed.data };
    // Shown to the user as is: no control or bidi characters, bounded.
    for (const k of ['id', 'displayName', 'version', 'login', 'reason', 'hint', 'isolation']) {
      const v = view[k];
      if (typeof v === 'string') view[k] = displayText(v, MAX_HELLO_FIELD_CHARS);
    }
    out.push(view as RuntimeView);
  }
  return out;
}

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

/** A grant state the hub records (never `unknown`). */
type RecordedGrant = GrantStatus & { state: Exclude<GrantStatus['state'], 'unknown'> };

/** A reported grant; the hash is the agent's, bounded so it cannot bloat the machine row. */
const ReportedGrantSchema = GrantStatusSchema.extend({ hash: z.string().max(128).nullable() });

/**
 * A grant an agent reported, or null when the hub cannot record it (a state it does not know, an
 * over-long hash): I5, logged and ignored, never a rejected hello or report (ledger "Ruling (final
 * B5)"). The hub only displays it (I4).
 */
function reportedGrant(raw: unknown, logger: HubLogger, machineId: string): RecordedGrant | null {
  const r = ReportedGrantSchema.safeParse(raw);
  if (r.success && r.data.state !== 'unknown') return { ...r.data, state: r.data.state };
  logger.warn('ignoring a reported grant this hub cannot record', { machineId });
  return null;
}

/**
 * Records `grant` on the machine row and enqueues `grantUpdate` when it is not the served manifest.
 * The command id names the pair `grant:<reportedHash>:<servedHash>` (`none` for no hash), so repeating
 * the same report adds nothing; when the newest grantUpdate is for another pair (a rolling deploy
 * flipping A→B→A→B), the pair is issued again with a `:<seq>` suffix (ledger B10).
 */
async function recordGrant(t: HubTx, machineId: string, grant: RecordedGrant, served: ServedManifest, at: string): Promise<Hint[]> {
  // The UPDATE takes the machine row lock first: concurrent reports of one machine serialize here.
  await t.updateMachine(machineId, { grantState: grant.state, grantVersion: grant.version, grantHash: grant.hash });
  if (grant.hash === served.hash) return [];
  const pairId = `grant:${grant.hash ?? 'none'}:${served.hash}`;
  const last = await t.lastCommandOf(machineId, 'grantUpdate');
  const isPair = (id: string) => id === pairId || (id.startsWith(`${pairId}:`) && /^\d+$/.test(id.slice(pairId.length + 1)));
  if (last && isPair(last.id)) return [];
  const id = (await t.getCommand(machineId, pairId)) ? `${pairId}:${(await t.lastCommandSeq(machineId)) + 1}` : pairId;
  const cmd = await t.appendCommand(machineId, {
    id,
    op: 'grantUpdate',
    args: { version: served.manifest.version, hash: served.hash },
    at,
  });
  return [{ log: { kind: 'machine', id: machineId }, seq: cmd.seq }];
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HubHttpError(400, { code: 'invalid_request', message: z.prettifyError(r.error) });
  return r.data;
}

/** Builds the transport-neutral agent operations over the hub's store, bus and tool runner. */
export function createAgentCore(deps: AgentApiDeps): AgentCore {
  const { store, bus, logger } = deps;
  const hub = deps.protocolRange ?? PROTOCOL;
  const nowIso = () => deps.now().toISOString();

  return {
    async authenticate(token) {
      const auth = await resolveMachineToken(token, store);
      if (!('machine' in auth)) return auth;
      // Presence first, in its own short tx (machine row only), so refused requests still count as seen.
      await store.tx((t) => t.touchMachine(auth.machine.id, nowIso(), TOUCH_INTERVAL_MS));
      return auth;
    },

    async hello(machine, body) {
      const hello = parse(AgentHelloRequestSchema, body);
      const agent = hello.protocol as ProtocolRange;
      const protocol = negotiate(hub, agent);
      if (!protocol) {
        throw new HubHttpError(409, {
          code: 'incompatible_protocol',
          message: 'The agent and the hub share no protocol version; upgrade the older side',
          details: { hub, agent },
        });
      }
      const grant = hello.grant === undefined ? null : reportedGrant(hello.grant, logger, machine.id);
      const served = await deps.served();
      const { hints, ...out } = await store.tx(async (t) => {
        await t.updateMachine(machine.id, {
          protocol,
          agentVersion: displayText(hello.agentVersion, MAX_HELLO_FIELD_CHARS),
          // Sanitized like at pairing (A15): no control or bidi characters, at most 128.
          name: displayText(hello.name),
          os: displayText(hello.os),
          runtimes: helloRuntimes(hello.runtimes),
          runtimesReportedAt: nowIso(),
        });
        const hints = grant ? await recordGrant(t, machine.id, grant, served, nowIso()) : [];
        return {
          hints,
          reportCursor: await t.getReportCursor(machine.id),
          commandCursorHint: await t.lastCommandSeq(machine.id),
        };
      });
      await publishHints(bus, hints, logger);
      return { protocol, ...out, manifest: { version: served.manifest.version, hash: served.hash } };
    },

    async manifest() {
      const served = await deps.served();
      return { manifest: served.manifest, manifestHash: served.hash };
    },

    async grant(machine, body) {
      // A body that is no grant report at all is refused; one the hub cannot record is ignored (I5).
      parse(GrantStatusSchema, body);
      const grant = reportedGrant(body, logger, machine.id);
      if (!grant) return;
      const served = await deps.served();
      const hints = await store.tx((t) => recordGrant(t, machine.id, grant, served, nowIso()));
      await publishHints(bus, hints, logger);
    },

    async revoke(machine) {
      await store.tx(async (t) => {
        const m = await t.lockMachine(machine.id);
        if (m && !m.revokedAt) await t.updateMachine(machine.id, { revokedAt: nowIso() });
      });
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
      const result = await ingest(store, machine, body.from, body.reports, { now: nowIso(), logger, tools: deps.toolRunner.names, attentionContent: deps.attention?.content === true });
      if (result.attention.length > 0) deps.attention?.emit(result.attention);
      await publishHints(bus, result.hints, logger);
      // Tool handlers run after commit, in the background; this also retries the machine's expired leases.
      deps.toolRunner.afterIngest(machine.id, result.toolCalls);
      return { cursor: result.cursor, skipped: result.skipped };
    },
  };
}
