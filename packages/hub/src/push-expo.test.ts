/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import type { Attention } from './attention.js';
import { createExpoPusher } from './push-expo.js';

const approval: Attention = { kind: 'approval', userId: 'u1', sessionId: 's1', runId: 'r1', approvalId: 'a1', deepLink: '/sessions/s1' };

type Call = { url: string; body: any; headers: Headers };
function fakeFetch(respond: (c: Call) => unknown): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const call = { url, body: JSON.parse(String(init.body)) as Call['body'], headers: new Headers(init.headers) };
    calls.push(call);
    return new Response(JSON.stringify(respond(call)), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}
const okTickets = (c: Call) => ({ data: c.body.map((_: unknown, i: number) => ({ status: 'ok', id: `t-${c.body[i].to}` })) });

describe('createExpoPusher', () => {
  it('sends content-free message with channelId and collapse per session', async () => {
    const { fetch, calls } = fakeFetch(okTickets);
    const pusher = createExpoPusher({ tokensFor: async () => ['ExponentPushToken[a]'], removeToken: async () => {}, fetch, accessToken: 'sek' });
    await pusher.send({ ...approval, content: undefined });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://exp.host/--/api/v2/push/send');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer sek');
    expect(calls[0]!.body).toEqual([
      {
        to: 'ExponentPushToken[a]',
        title: 'Uncage',
        body: 'Needs your attention',
        channelId: 'uncage',
        collapseId: 's1',
        tag: 's1',
        priority: 'high',
        sound: 'default',
        data: { deepLink: '/sessions/s1', sessionId: 's1', kind: 'approval' },
      },
    ]);
    await pusher.send({ ...approval, kind: 'run.failed' });
    await pusher.send({ ...approval, kind: 'run.completed' });
    expect(calls.slice(1).map((c) => [c.body[0].title, c.body[0].body])).toEqual([
      ['Uncage', 'Run failed'],
      ['Uncage', 'Run finished'],
    ]);
  });

  it('uses content only when the attention carries it, with a custom channel', async () => {
    const { fetch, calls } = fakeFetch(okTickets);
    const pusher = createExpoPusher({ tokensFor: async () => ['t1'], removeToken: async () => {}, fetch, channelId: 'alerts' });
    await pusher.send({ ...approval, content: { title: 'Run rm', text: 'detail' } });
    expect(calls[0]!.body[0]).toMatchObject({ title: 'Run rm', body: 'detail', channelId: 'alerts' });
  });

  it('batches 100', async () => {
    const { fetch, calls } = fakeFetch(okTickets);
    const tokens = Array.from({ length: 250 }, (_, i) => `t${i}`);
    const pusher = createExpoPusher({ tokensFor: async () => tokens, removeToken: async () => {}, fetch });
    await pusher.send(approval);
    expect(calls.map((c) => c.body.length)).toEqual([100, 100, 50]);
  });

  it('sends nothing without tokens', async () => {
    const { fetch, calls } = fakeFetch(okTickets);
    await createExpoPusher({ tokensFor: async () => [], removeToken: async () => {}, fetch }).send(approval);
    expect(calls).toEqual([]);
  });

  it('DeviceNotRegistered receipt removes the token', async () => {
    const removed: string[] = [];
    const { fetch, calls } = fakeFetch((c) =>
      c.url.endsWith('/send')
        ? okTickets(c)
        : { data: { 't-good': { status: 'ok' }, 't-gone': { status: 'error', message: 'x', details: { error: 'DeviceNotRegistered' } } } },
    );
    let now = 1_000;
    const pusher = createExpoPusher({ tokensFor: async () => ['good', 'gone'], removeToken: async (t) => void removed.push(t), fetch, receiptDelayMs: 900_000, now: () => now });
    await pusher.send(approval);
    await pusher.pollReceipts(); // too early: nothing fetched
    expect(calls).toHaveLength(1);
    now += 900_000;
    await pusher.pollReceipts();
    expect(calls[1]!.url).toBe('https://exp.host/--/api/v2/push/getReceipts');
    expect(calls[1]!.body).toEqual({ ids: ['t-good', 't-gone'] });
    expect(removed).toEqual(['gone']);
    await pusher.pollReceipts(); // tickets are done
    expect(calls).toHaveLength(2);
  });

  it('DeviceNotRegistered ticket removes the token at once', async () => {
    const removed: string[] = [];
    const { fetch } = fakeFetch(() => ({ data: [{ status: 'error', message: 'x', details: { error: 'DeviceNotRegistered' } }] }));
    await createExpoPusher({ tokensFor: async () => ['gone'], removeToken: async (t) => void removed.push(t), fetch }).send(approval);
    expect(removed).toEqual(['gone']);
  });

  it('keeps a ticket whose receipt is not ready yet', async () => {
    const { fetch, calls } = fakeFetch((c) => (c.url.endsWith('/send') ? okTickets(c) : { data: {} }));
    const pusher = createExpoPusher({ tokensFor: async () => ['a'], removeToken: async () => {}, fetch, receiptDelayMs: 0 });
    await pusher.send(approval);
    await pusher.pollReceipts();
    await pusher.pollReceipts();
    expect(calls.filter((c) => c.url.endsWith('getReceipts'))).toHaveLength(2);
  });
});
