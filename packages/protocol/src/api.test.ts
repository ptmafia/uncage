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
} from './api.js';

const AT = '2026-11-16T00:00:00.000Z';
const session = { id: 's', userId: 'u', machineId: 'm', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 1, createdAt: AT };
const run = { id: 'r', sessionId: 's', state: 'queued', createdAt: AT };
const approval = { id: 'a', sessionId: 's', runId: 'r', machineId: 'm', title: 't', decision: 'allow', createdAt: AT };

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
