import { PROTOCOL, negotiate, type ProtocolRange } from '@uncage/protocol';
import { z } from 'zod';
import { machineAuth } from './auth.js';
import { waitForLog, type Bus } from './bus/index.js';
import { HubHttpError, errorResponse, jsonResponse as json, readJson } from './http/errors.js';
import type { RouteContext, Router } from './http/router.js';
import { ingest, type Hint } from './ingest.js';
import type { HubLogger } from './logger.js';
import type { HubStore, MachineRecord } from './store/types.js';
import type { ToolRunner } from './tools.js';

export type AgentApiDeps = {
  store: HubStore;
  bus: Bus;
  longPollMs: number;
  pollIntervalMs: number;
  now: () => Date;
  logger: HubLogger;
  toolRunner: ToolRunner;
};

/** Presence writes are batched: `lastSeenAt` moves at most once per this interval. */
const TOUCH_INTERVAL_MS = 30_000;
/** Most commands returned by one poll; the agent asks again with the new cursor. */
const COMMAND_BATCH = 100;
/** Most reports accepted in one POST, and the largest accepted body. */
export const MAX_REPORTS = 1000;
export const MAX_REPORTS_BODY_BYTES = 4 * 1024 * 1024;

const Version = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]);
const HelloSchema = z.looseObject({
  protocol: z.looseObject({ min: Version, max: Version }),
  agentVersion: z.string(),
  name: z.string(),
  os: z.string(),
  runtimes: z.array(z.unknown()),
});
const ReportsSchema = z.looseObject({
  from: z.number().int().nonnegative(),
  reports: z.array(z.unknown()),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HubHttpError(400, { code: 'invalid_request', message: z.prettifyError(r.error) });
  return r.data;
}

/** `GET /agent/commands?after=` must be a non-negative safe integer written in plain digits. */
function parseAfter(url: URL): number {
  const raw = url.searchParams.get('after');
  const n = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n)) {
    throw new HubHttpError(400, { code: 'invalid_request', message: '`after` must be a non-negative integer' });
  }
  return n;
}

/** Publishes hints after commit. A failed hint only delays readers until their next poll, so it is logged, never thrown. */
export async function publishHints(bus: Bus, hints: Hint[], logger: HubLogger): Promise<void> {
  await Promise.all(
    hints.map(async (h) => {
      try {
        await bus.notify(h.log, h.seq);
      } catch (e) {
        logger.warn('uncage hub: bus hint publish failed', { log: h.log, seq: h.seq, error: String(e) });
      }
    }),
  );
}

/** Registers `POST /agent/hello`, `GET /agent/commands` and `POST /agent/reports` (machine token auth). */
export function registerAgentRoutes(router: Router, deps: AgentApiDeps): void {
  const { store, bus, logger } = deps;
  const nowIso = () => deps.now().toISOString();

  const authed =
    (fn: (ctx: RouteContext, machine: MachineRecord) => Promise<Response>) =>
    async (ctx: RouteContext): Promise<Response> => {
      const machine = await machineAuth(ctx.req, store);
      if (!machine) return errorResponse(401, { code: 'unauthorized', message: 'Missing or invalid machine token' });
      // Presence first, in its own short tx (machine row only), so refused requests still count as seen.
      await store.tx((t) => t.touchMachine(machine.id, nowIso(), TOUCH_INTERVAL_MS));
      return fn(ctx, machine);
    };

  router.add(
    'POST',
    '/agent/hello',
    authed(async ({ req }, machine) => {
      const hello = parse(HelloSchema, await readJson(req));
      const agent = hello.protocol as ProtocolRange;
      const protocol = negotiate(PROTOCOL, agent);
      if (!protocol) {
        return errorResponse(409, {
          code: 'incompatible_protocol',
          message: 'The agent and the hub share no protocol version; upgrade the older side',
          details: { hub: PROTOCOL, agent },
        });
      }
      const out = await store.tx(async (t) => {
        await t.updateMachine(machine.id, {
          protocol,
          agentVersion: hello.agentVersion,
          name: hello.name,
          os: hello.os,
        });
        return {
          reportCursor: await t.getReportCursor(machine.id),
          commandCursorHint: await t.lastCommandSeq(machine.id),
        };
      });
      return json(200, { protocol, ...out });
    }),
  );

  router.add(
    'GET',
    '/agent/commands',
    authed(async ({ req, url }, machine) => {
      const after = parseAfter(url);
      const commands = await waitForLog({
        bus,
        log: { kind: 'machine', id: machine.id },
        after,
        read: (a) => store.tx((t) => t.readCommands(machine.id, a, COMMAND_BATCH)),
        timeoutMs: deps.longPollMs,
        pollIntervalMs: deps.pollIntervalMs,
        signal: req.signal,
      });
      return json(200, { commands });
    }),
  );

  router.add(
    'POST',
    '/agent/reports',
    authed(async ({ req }, machine) => {
      const body = parse(ReportsSchema, await readJson(req, MAX_REPORTS_BODY_BYTES));
      if (body.reports.length > MAX_REPORTS) {
        throw new HubHttpError(413, { code: 'invalid_request', message: `At most ${MAX_REPORTS} reports per request` });
      }
      const result = await ingest(store, machine, body.from, body.reports, { now: nowIso(), logger, tools: deps.toolRunner.names });
      await publishHints(bus, result.hints, logger);
      // Tool handlers run after commit, in the background; this also retries the machine's expired leases.
      deps.toolRunner.afterIngest(machine.id, result.toolCalls);
      return json(200, { cursor: result.cursor, skipped: result.skipped });
    }),
  );
}
