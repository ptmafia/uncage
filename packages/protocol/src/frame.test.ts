import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FrameEnvelopeSchema, decodeTolerant } from './frame.js';

describe('decodeTolerant', () => {
  const schemas = { ping: z.object({ t: z.literal('ping'), at: z.number() }) };
  it('keeps unknown types and extra fields', () => {
    expect(decodeTolerant({ t: 'ping', at: 1, extra: true }, 't', schemas)).toEqual({ kind: 'known', value: { t: 'ping', at: 1, extra: true } });
    expect(decodeTolerant({ t: 'future', x: 1 }, 't', schemas)).toEqual({ kind: 'unknown', type: 'future', raw: { t: 'future', x: 1 } });
    expect(decodeTolerant({ t: 'ping', at: 'x' }, 't', schemas).kind).toBe('invalid');
    expect(decodeTolerant({ at: 1 }, 't', schemas).kind).toBe('invalid');
    expect(decodeTolerant('nope', 't', schemas).kind).toBe('invalid');
  });
});

describe('FrameEnvelopeSchema', () => {
  it('parses { v, t, id? } and keeps extra fields', () => {
    expect(FrameEnvelopeSchema.parse({ v: [1, 0], t: 'hello', id: 'x', extra: 1 })).toEqual({ v: [1, 0], t: 'hello', id: 'x', extra: 1 });
    expect(FrameEnvelopeSchema.safeParse({ v: [1, 0], t: 'hello' }).success).toBe(true);
    for (const bad of [{ t: 'x' }, { v: [1], t: 'x' }, { v: [1, 0] }, { v: [1, 0], t: 'x', id: 5 }]) {
      expect(FrameEnvelopeSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
