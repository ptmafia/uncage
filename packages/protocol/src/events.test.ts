import { describe, expect, it } from 'vitest';
import { parseEvent, EVENT_TYPES, EVENT_TYPE_PATTERN, EventPayloadSchemas, HUB_ONLY_EVENT_TYPES } from './events.js';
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

describe('1.0 final-review additions', () => {
  const env = (type: string, payload: unknown) => ({ seq: 1, sessionId: 's', runId: 'r', type, v: [1, 0], at: '2026-11-16T00:00:00Z', payload });

  it('extensible payload values are open strings: future run.incomplete reasons and message roles stay known', () => {
    expect(parseEvent(env('run.incomplete', { reason: 'future_reason', droppedReports: 0 })).kind).toBe('known');
    expect(parseEvent(env('message.started', { messageId: 'm', role: 'user' })).kind).toBe('known');
    expect(parseEvent(env('message.started', { messageId: 'm', role: 'tool' })).kind).toBe('known');
    expect(parseEvent(env('run.incomplete', { reason: 5, droppedReports: 0 })).kind).toBe('invalid');
  });

  it('run.queued is a known, hub-only event type', () => {
    expect(EVENT_TYPES).toContain('run.queued');
    const ok = env('run.queued', { run: { id: 'r', state: 'queued' }, prompt: 'hi', permission: 'write' });
    expect(parseEvent(ok).kind).toBe('known');
    expect(parseEvent(env('run.queued', { run: { id: 'r' } })).kind).toBe('invalid');
    expect([...HUB_ONLY_EVENT_TYPES].sort()).toEqual(['approval.resolved', 'run.queued', 'session.created', 'session.updated']);
    for (const t of HUB_ONLY_EVENT_TYPES) expect(EVENT_TYPES).toContain(t);
  });

  it('approval refs declare title and detail', () => {
    const d = parseEvent(env('approval.requested', { approval: { id: 'a', title: 'Run rm?', detail: { cmd: 'rm' } } }));
    expect(d).toMatchObject({ kind: 'known', value: { payload: { approval: { title: 'Run rm?', detail: { cmd: 'rm' } } } } });
    expect(parseEvent(env('approval.requested', { approval: { id: 'a', title: 5 } })).kind).toBe('invalid');
  });

  it('no event payload schema closes an enum or literal', () => {
    // Every z.enum / z.literal inside a payload schema would refuse a future value within the major version (I5).
    const closed: string[] = [];
    const walk = (s: unknown, path: string): void => {
      const def = (s as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
      if (!def) return;
      if (def.type === 'enum' || def.type === 'literal') closed.push(path);
      if (def.shape) for (const [k, v] of Object.entries(def.shape as Record<string, unknown>)) walk(v, `${path}.${k}`);
      for (const key of ['innerType', 'element', 'catchall']) if (def[key]) walk(def[key], path);
      if (Array.isArray(def.options)) def.options.forEach((o, i) => walk(o, `${path}|${i}`));
    };
    for (const t of EVENT_TYPES) walk(EventPayloadSchemas[t], t);
    expect(closed).toEqual([]);
  });
});
