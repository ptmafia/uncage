import { describe, expect, it } from 'vitest';
import { parseEvent, EVENT_TYPES, EVENT_TYPE_PATTERN, EventPayloadSchemas } from './events.js';
import { CommandArgsSchemas } from './commands.js';

describe('parseEvent', () => {
  it('keeps unknown types with their payload', () => {
    const raw = { seq: 4, sessionId: 's1', type: 'future.thing', v: [1, 1], at: '2026-11-16T00:00:00Z', payload: { a: 1 } };
    expect(parseEvent(raw)).toEqual({ kind: 'unknown', type: 'future.thing', raw });
  });
  it('validates known payloads', () => {
    const ok = { seq: 1, sessionId: 's1', runId: 'r1', type: 'run.incomplete', v: [1, 0], at: '2026-11-16T00:00:00Z', payload: { reason: 'outbox_overflow', droppedReports: 3 } };
    expect(parseEvent(ok).kind).toBe('known');
    expect(parseEvent({ ...ok, payload: { reason: 'nope' } }).kind).toBe('invalid');
  });
  it('rejects a bad envelope and tolerates extra payload fields', () => {
    expect(parseEvent({ seq: 1, type: 'x' }).kind).toBe('invalid');
    const e = { seq: 1, sessionId: 's', type: 'run.cancelled', v: [1, 2], at: 'x', payload: { runId: 'r', extra: 1 } };
    expect(parseEvent(e)).toMatchObject({ kind: 'known', value: { payload: { runId: 'r', extra: 1 } } });
  });
  it('has a payload schema for every event type and a args schema for every op', () => {
    for (const t of EVENT_TYPES) expect(EventPayloadSchemas[t]).toBeDefined();
    expect(CommandArgsSchemas.decide.safeParse({ approvalId: 'a', decision: 'maybe' }).success).toBe(false);
    expect(CommandArgsSchemas.revoke.safeParse({ x: 1 }).success).toBe(true);
  });
});

describe('EVENT_TYPE_PATTERN', () => {
  it('accepts every known type and dotted/namespaced names, refuses control characters and overlong names', () => {
    for (const t of EVENT_TYPES) expect(EVENT_TYPE_PATTERN.test(t), t).toBe(true);
    for (const t of ['future.thing', 'vendor:x.y-z_1', 'a'.repeat(128)]) expect(EVENT_TYPE_PATTERN.test(t), t).toBe(true);
    for (const t of ['', 'x\nid: 999999', 'a b', 'x\r', 'data:', 'é', 'a'.repeat(129)]) {
      expect(EVENT_TYPE_PATTERN.test(t), JSON.stringify(t)).toBe(t === 'data:');
    }
  });
});
