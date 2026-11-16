import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { decodeTolerant } from './frame.js';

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
