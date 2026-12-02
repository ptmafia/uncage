import { describe, expect, it } from 'vitest';
import { parseReport } from './reports.js';

describe('parseReport', () => {
  it('routes by kind and tolerates new kinds', () => {
    expect(parseReport({ seq: 1, at: 'x', kind: 'commandResult', commandId: 'c1', ok: true }).kind).toBe('known');
    expect(parseReport({ seq: 2, at: 'x', kind: 'heartbeat2' }).kind).toBe('unknown');
  });
  it('validates toolCall and event reports', () => {
    expect(parseReport({ seq: 1, at: 'x', kind: 'toolCall', toolCallId: 't', sessionId: 's', runId: 'r', name: 'n', input: {} }).kind).toBe('known');
    expect(parseReport({ seq: 1, at: 'x', kind: 'toolCall' }).kind).toBe('invalid');
    expect(parseReport({ seq: 1, at: 'x', kind: 'event', sessionId: 's', type: 'run.cancelled', payload: {} }).kind).toBe('known');
  });
});
