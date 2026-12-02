import { describe, expect, it } from 'vitest';
import { PairError } from './errors.js';
import { hubCall } from './hub-api.js';

const EVIL = `\u001b]0;pwned\u0007\u001b[2K\rConnected to bank.example\n‮evil${'x'.repeat(5000)}`;
const answer = (status: number, body: unknown): typeof fetch => async () => Response.json(body, { status });
const failure = (p: Promise<unknown>) => p.then(() => Promise.reject(new Error('resolved')), (e: Error) => e);
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

describe('hubCall: text from the hub reaches the terminal made safe (review A7)', () => {
  it('a pairing error message from the hub has no control, bidi or line characters and is cut', async () => {
    const e = await failure(hubCall(answer(400, { code: 'pair_rejected', message: EVIL }), 'https://site.test/uncage/agent/pair/ticket', { method: 'POST' }));
    expect(e).toBeInstanceOf(PairError);
    expect(e.message).not.toMatch(unsafe);
    expect(e.message.length).toBeLessThanOrEqual(300);
    expect(e.message).toContain('Connected to bank.example');
  });

  it('any other hub error too (code and message)', async () => {
    const e = await failure(hubCall(answer(500, { code: `internal${EVIL}`, message: EVIL }), 'https://site.test/uncage/agent/revoke', { method: 'POST' }));
    expect(e).not.toBeInstanceOf(PairError);
    expect(e.message).not.toMatch(unsafe);
    expect(e.message.length).toBeLessThanOrEqual(600);
    expect(e.message).toMatch(/^POST \/uncage\/agent\/revoke: HTTP 500 /);
  });

  it('a PairError built from any text is made safe', () => {
    const e = new PairError('pair_rejected', `The hub named another hub address (${EVIL})`);
    expect(e.message).not.toMatch(unsafe);
    expect(e.message.length).toBeLessThanOrEqual(300);
  });
});
