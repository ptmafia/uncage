import { describe, expect, it } from 'vitest';
import {
  AGENT_WS_CLOSE,
  MAX_AGENT_FRAME_BYTES,
  MAX_REPORTS_BODY_BYTES,
  parseAgentFrame,
  parseHubFrame,
} from './index.js';

const v = [1, 0];
describe('agent frames', () => {
  it('agent frames carry the HTTP body plus t and id', () => {
    const f = { v, t: 'reports', id: 'r1', from: 0, reports: [{ seq: 1 }], extra: true };
    expect(parseAgentFrame(f)).toEqual({ kind: 'known', value: f });
    expect(parseAgentFrame({ v, t: 'pull', after: 0 }).kind).toBe('invalid');
    expect(parseAgentFrame({ v, t: 'pull', id: 'p', after: 2 }).kind).toBe('known');
    const hello = { v, t: 'hello', id: 'h', protocol: { min: [1, 0], max: [1, 0] }, agentVersion: '1', name: 'n', os: 'o', runtimes: [] };
    expect(parseAgentFrame(hello).kind).toBe('known');
    expect(parseAgentFrame({ ...hello, v: undefined }).kind).toBe('invalid');
  });
  it('unknown frame types are surfaced, not rejected', () => {
    expect(parseHubFrame({ v: [1, 1], t: 'nudge', x: 1 })).toMatchObject({ kind: 'unknown', type: 'nudge' });
    expect(parseAgentFrame({ v, t: 'future' })).toMatchObject({ kind: 'unknown', type: 'future' });
  });
  it('hub frames parse', () => {
    expect(parseHubFrame({ v, t: 'welcome', id: 'h', protocol: [1, 0], reportCursor: 0, commandCursorHint: 0 }).kind).toBe('known');
    expect(parseHubFrame({ v, t: 'commands', id: 'p', commands: [{ seq: 1, id: 'c', op: 'x', args: {}, at: 'now' }] }).kind).toBe('known');
    expect(parseHubFrame({ v, t: 'ack', id: 'r', cursor: 3, skipped: 0 }).kind).toBe('known');
    expect(parseHubFrame({ v, t: 'ack', cursor: 3, skipped: 0 }).kind).toBe('invalid');
  });
  it('error frames keep the HTTP status and body', () => {
    const f = { v, t: 'error', id: 'p1', status: 409, error: { code: 'invalid_request', message: 'gap', details: { cursor: 3 } } };
    expect(parseHubFrame(f)).toEqual({ kind: 'known', value: f });
    expect(parseHubFrame({ v, t: 'error', status: 400, error: { code: 'x', message: 'm' } }).kind).toBe('known');
    expect(parseHubFrame({ v, t: 'error', error: { code: 'x', message: 'm' } }).kind).toBe('invalid');
  });
  it('constants', () => {
    expect(MAX_AGENT_FRAME_BYTES).toBe(MAX_REPORTS_BODY_BYTES + 64 * 1024);
    expect(AGENT_WS_CLOSE).toEqual({ normal: 1000, goingAway: 1001, policy: 1008, tooBig: 1009, revoked: 4401 });
  });
});
