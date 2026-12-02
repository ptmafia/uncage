import { describe, expect, it } from 'vitest';
import {
  AgentCommandsResponseSchema,
  AgentHelloRequestSchema,
  AgentHelloResponseSchema,
  AgentReportsRequestSchema,
  AgentReportsResponseSchema,
  CancelRunResponseSchema,
  CreateSessionRequestSchema,
  CreateSessionResponseSchema,
  DecisionRequestSchema,
  DecisionResponseSchema,
  EventsResponseSchema,
  MachinesListResponseSchema,
  SessionsListResponseSchema,
  StartRunRequestSchema,
  StartRunResponseSchema,
  UpdateSettingsRequestSchema,
  UpdateSettingsResponseSchema,
  SSE_HEARTBEAT_MS,
  SSE_IDLE_TIMEOUT_MS,
} from './api.js';

const AT = '2026-11-16T00:00:00.000Z';
const session = { id: 's', userId: 'u', machineId: 'm', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 1, createdAt: AT };
const run = { id: 'r', sessionId: 's', state: 'queued', createdAt: AT };
const approval = { id: 'a', sessionId: 's', runId: 'r', machineId: 'm', title: 't', decision: 'allow', createdAt: AT };

describe('phase 4 additions', () => {
  const grant = { state: 'accepted', version: 2, hash: 'sha256:ab' };
  it('hello round-trips with and without the new fields', () => {
    const base = { protocol: { min: [1, 0], max: [1, 3] }, agentVersion: '1', name: 'n', os: 'o', runtimes: [] };
    expect(AgentHelloRequestSchema.parse(base).grant).toBeUndefined();
    expect(AgentHelloRequestSchema.parse({ ...base, grant }).grant).toEqual(grant);
    // I5 (ledger "Ruling (final B5)"): a grant state from a newer agent is `unknown`, a grant that
    // cannot be read is dropped; neither rejects the hello.
    expect(AgentHelloRequestSchema.parse({ ...base, grant: { state: 'declined', version: null, hash: null } }).grant).toEqual({ state: 'unknown', version: null, hash: null });
    const garbled = AgentHelloRequestSchema.safeParse({ ...base, grant: { state: 'accepted', version: 'two', hash: null } });
    expect(garbled.success).toBe(true);
    expect(garbled.data?.grant).toBeUndefined();
    const res = { protocol: [1, 0], reportCursor: 0, commandCursorHint: 0 };
    expect(AgentHelloResponseSchema.parse(res).manifest).toBeUndefined();
    expect(AgentHelloResponseSchema.parse({ ...res, manifest: { version: 1, hash: 'sha256:ab' } }).manifest).toEqual({ version: 1, hash: 'sha256:ab' });
    // A manifest summary the agent cannot read is dropped, not the hello answer.
    expect(AgentHelloResponseSchema.parse({ ...res, manifest: { version: 1.5, hash: 7 } }).manifest).toBeUndefined();
  });
  it('MachineView round-trips with and without the new fields', () => {
    const m = { id: 'm', name: 'n', os: 'o', lastSeenAt: AT, online: true };
    const full = { ...m, createdAt: AT, ip: null, connectedVia: 'ticket', grant };
    expect(MachinesListResponseSchema.parse({ machines: [m, full] }).machines[1]).toEqual(full);
    // I5: a value from a newer hub is kept (connectedVia) or `unknown` (grant state), never a failed list.
    const newer = MachinesListResponseSchema.parse({ machines: [{ ...m, connectedVia: 'passkey', grant: { state: 'revoked', version: 1, hash: 'h' } }, { ...m, grant: { state: 1 } }] });
    expect(newer.machines[0]).toMatchObject({ connectedVia: 'passkey', grant: { state: 'unknown', version: 1, hash: 'h' } });
    expect(newer.machines[1]!.grant).toBeUndefined();
    // `awaitingAgent` (phase 5) is kept when a boolean and dropped otherwise, never a failed list.
    const awaiting = MachinesListResponseSchema.parse({ machines: [{ ...m, online: false, awaitingAgent: true }, { ...m, awaitingAgent: 'yes' }] });
    expect(awaiting.machines[0]!.awaitingAgent).toBe(true);
    expect(awaiting.machines[1]!.awaitingAgent).toBeUndefined();
  });
});

describe('wire schemas', () => {
  it('accept the documented bodies and keep unknown fields', () => {
    const cases: Array<[{ safeParse(v: unknown): { success: boolean } }, unknown]> = [
      [AgentHelloRequestSchema, { protocol: { min: [1, 0], max: [1, 3] }, agentVersion: '1', name: 'n', os: 'o', runtimes: [], future: 1 }],
      [AgentHelloResponseSchema, { protocol: [1, 0], reportCursor: 0, commandCursorHint: 3 }],
      [AgentCommandsResponseSchema, { commands: [{ seq: 1, id: 'c', op: 'futureOp', args: { x: 1 }, at: AT }] }],
      [AgentReportsRequestSchema, { from: 0, reports: [{ anything: true }] }],
      [AgentReportsResponseSchema, { cursor: 4, skipped: 1 }],
      [CreateSessionRequestSchema, { machineId: 'm', runtime: 'claude', title: 'x' }],
      [CreateSessionResponseSchema, { session }],
      [SessionsListResponseSchema, { sessions: [session, { ...session, status: 'future_status' }] }],
      [StartRunRequestSchema, { prompt: 'p', permission: 'read', idempotencyKey: 'k' }],
      [StartRunResponseSchema, { run: { ...run, state: 'future_state' } }],
      [CancelRunResponseSchema, { run }],
      [DecisionRequestSchema, { decision: 'deny', machineId: 'm' }],
      [DecisionResponseSchema, { approval }],
      [MachinesListResponseSchema, { machines: [{ id: 'm', name: 'n', os: 'o', lastSeenAt: AT, online: true }] }],
      [EventsResponseSchema, { events: [{ seq: 1, sessionId: 's', type: 'future.x', v: [1, 0], at: AT, payload: {} }] }],
    ];
    for (const [schema, body] of cases) expect(schema.safeParse(body).success, JSON.stringify(body)).toBe(true);
    expect(AgentHelloRequestSchema.parse({ protocol: { min: [1, 0], max: [1, 0] }, agentVersion: '1', name: 'n', os: 'o', runtimes: [], future: 1 })).toMatchObject({ future: 1 });
  });

  it('refuse malformed requests (closed where safety needs it: permission, decision)', () => {
    expect(AgentHelloRequestSchema.safeParse({ protocol: { min: [1], max: [1, 0] }, agentVersion: '1', name: 'n', os: 'o', runtimes: [] }).success).toBe(false);
    expect(AgentReportsRequestSchema.safeParse({ from: -1, reports: [] }).success).toBe(false);
    expect(StartRunRequestSchema.safeParse({ prompt: 'p', permission: 'root', idempotencyKey: 'k' }).success).toBe(false);
    expect(StartRunRequestSchema.safeParse({ prompt: 'p', idempotencyKey: 'k'.repeat(129) }).success).toBe(false);
    expect(DecisionRequestSchema.safeParse({ decision: 'maybe' }).success).toBe(false);
    expect(CreateSessionRequestSchema.safeParse({ machineId: '', runtime: 'x' }).success).toBe(false);
  });
});

describe('command entries', () => {
  it('carry an optional boolean stale (and nothing else) for startRuns whose run left queued', () => {
    const c = { seq: 3, id: 'c3', op: 'startRun', args: {}, at: 'a' };
    expect(AgentCommandsResponseSchema.parse({ commands: [{ ...c, stale: true }] }).commands[0]?.stale).toBe(true);
    expect(AgentCommandsResponseSchema.parse({ commands: [c] }).commands[0]).not.toHaveProperty('stale');
    expect(AgentCommandsResponseSchema.parse({ commands: [{ ...c, stale: false }] }).commands[0]?.stale).toBe(false);
    expect(AgentCommandsResponseSchema.safeParse({ commands: [{ ...c, stale: 'yes' }] }).success).toBe(false);
  });
});

describe('report limits', () => {
  it('exports the batch limits', async () => {
    const { MAX_REPORTS, MAX_REPORTS_BODY_BYTES } = await import('./api.js');
    expect(MAX_REPORTS).toBe(1000);
    expect(MAX_REPORTS_BODY_BYTES).toBe(4 * 1024 * 1024);
  });
});

describe('phase 5 additions', () => {
  const base = { prompt: 'hi', idempotencyKey: 'k' };
  it('StartRunRequest accepts up to 20 attachment ids and rejects 21', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`);
    expect(StartRunRequestSchema.safeParse({ ...base, attachments: ids(20) }).success).toBe(true);
    expect(StartRunRequestSchema.safeParse({ ...base, attachments: ids(21) }).success).toBe(false);
    expect(StartRunRequestSchema.safeParse(base).success).toBe(true);
  });
  it('MachineView keeps a machine whose runtimes entry is malformed (runtimes dropped, machine kept)', () => {
    const m = { id: 'm', name: 'n', os: 'darwin', lastSeenAt: AT, online: true };
    const bad = MachinesListResponseSchema.parse({ machines: [{ ...m, runtimes: [{ nope: 1 }] }] });
    expect(bad.machines[0]).toMatchObject({ id: 'm' });
    expect(bad.machines[0]!.runtimes).toBeUndefined();
    const ok = MachinesListResponseSchema.parse({
      machines: [{ ...m, runtimesReportedAt: AT, runtimes: [{ id: 'claude', available: true, outerSandbox: 'future', login: 'ok' }] }],
    });
    expect(ok.machines[0]!.runtimes?.[0]).toMatchObject({ id: 'claude', available: true, outerSandbox: 'future' });
  });
  it('UpdateSettingsRequest accepts null to clear model', () => {
    expect(UpdateSettingsRequestSchema.safeParse({ settings: { model: null, effort: 'high', other: 1 } }).success).toBe(true);
    expect(UpdateSettingsResponseSchema.safeParse({ session }).success).toBe(true);
  });
});

describe('SSE timing', () => {
  it('the client watchdog is at least twice the hub heartbeat', () => {
    expect(SSE_HEARTBEAT_MS).toBeGreaterThan(0);
    expect(SSE_HEARTBEAT_MS).toBeLessThanOrEqual(SSE_IDLE_TIMEOUT_MS / 2);
  });
});
