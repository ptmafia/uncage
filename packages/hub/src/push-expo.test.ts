/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import type { Attention } from './attention.js';
import { pgliteHubStore } from './node/pglite.js';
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

  it('keeps a ticket whose receipt is not ready yet and asks again 5 minutes later, until Expo forgets it (24 h)', async () => {
    const { fetch, calls } = fakeFetch((c) => (c.url.endsWith('/send') ? okTickets(c) : { data: {} }));
    let now = 0;
    const pusher = createExpoPusher({ tokensFor: async () => ['a'], removeToken: async () => {}, fetch, receiptDelayMs: 0, now: () => now });
    await pusher.send(approval);
    const asks = () => calls.filter((c) => c.url.endsWith('getReceipts')).length;
    await pusher.pollReceipts();
    await pusher.pollReceipts();
    expect(asks()).toBe(1);
    now += 300_000;
    await pusher.pollReceipts();
    expect(asks()).toBe(2);
    now = 24 * 3_600_000;
    await pusher.pollReceipts();
    now += 300_000;
    await pusher.pollReceipts();
    expect(asks()).toBe(3);
  });

  it('a throwing onError does not stop later batches or receipts', async () => {
    const removed: string[] = [];
    let sends = 0;
    const { fetch, calls } = fakeFetch((c) => {
      if (c.url.endsWith('/send')) {
        sends++;
        // Batch 1: every ticket an error; batch 2: ok tickets.
        return sends === 1 ? { data: c.body.map(() => ({ status: 'error', details: { error: 'MessageRateExceeded' } })) } : okTickets(c);
      }
      const ids: string[] = c.body.ids;
      return { data: Object.fromEntries(ids.map((id, i) => [id, i % 2 === 0 ? { status: 'error', details: { error: 'MessageTooBig' } } : { status: 'error', details: { error: 'DeviceNotRegistered' } }])) };
    });
    const errors: string[] = [];
    const tokens = Array.from({ length: 104 }, (_, i) => `t${i}`);
    const pusher = createExpoPusher({
      tokensFor: async () => tokens,
      removeToken: async (t) => void removed.push(t),
      fetch,
      receiptDelayMs: 0,
      onError: (e) => {
        errors.push(`${e.stage}:${e.error}`);
        throw new Error('callback bug');
      },
    });
    await pusher.send(approval);
    expect(errors.filter((e) => e === 'send:MessageRateExceeded')).toHaveLength(100);
    expect(calls.filter((c) => c.url.endsWith('/send'))).toHaveLength(2);
    await pusher.pollReceipts();
    expect(errors.filter((e) => e === 'receipt:MessageTooBig')).toHaveLength(2);
    expect(removed).toEqual(['t101', 't103']);
  });

  it('a failed send batch reaches a throwing onError and the next batch still goes', async () => {
    let n = 0;
    const f = (async (_url: string, init: RequestInit) => {
      n++;
      if (n === 1) return new Response('down', { status: 503 });
      const body = JSON.parse(String(init.body)) as unknown[];
      return new Response(JSON.stringify({ data: body.map((_, i) => ({ status: 'ok', id: `x${i}` })) }), { status: 200 });
    }) as unknown as typeof fetch;
    const pusher = createExpoPusher({
      tokensFor: async () => Array.from({ length: 150 }, (_, i) => `t${i}`),
      removeToken: async () => {},
      fetch: f,
      onError: () => {
        throw new Error('callback bug');
      },
    });
    await expect(pusher.send(approval)).rejects.toThrow('Expo push API answered 503');
    expect(n).toBe(2);
  });
});

describe('createExpoPusher with the hub store', () => {
  it('push receipts survive a restart', async () => {
    const store = await pgliteHubStore({});
    try {
      const removed: string[] = [];
      const { fetch, calls } = fakeFetch((c) =>
        c.url.endsWith('/send')
          ? okTickets(c)
          : { data: { 't-gone': { status: 'error', details: { error: 'DeviceNotRegistered' } }, 't-good': { status: 'ok' } } },
      );
      let now = Date.parse('2026-11-26T00:00:00.000Z');
      const opts = { tokensFor: async () => ['good', 'gone'], removeToken: async (t: string) => void removed.push(t), fetch, store, now: () => now };
      await createExpoPusher(opts).send(approval);
      // The process restarts: a new pusher over the same store, 15 minutes later.
      now += 900_000;
      const second = createExpoPusher(opts);
      await second.pollReceipts();
      const asked = calls.filter((c) => c.url.endsWith('getReceipts'));
      expect(asked).toHaveLength(1);
      expect([...asked[0]!.body.ids].sort()).toEqual(['t-gone', 't-good']);
      expect(removed).toEqual(['gone']);
      // Handled tickets are deleted from the store.
      now += 3_600_000;
      await createExpoPusher(opts).pollReceipts();
      expect(calls.filter((c) => c.url.endsWith('getReceipts'))).toHaveLength(1);
      expect(await store.tx((t) => t.takeDuePushTickets(new Date(now + 86_400_000).toISOString(), 10))).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('two nodes polling at once ask for each ticket once', async () => {
    const store = await pgliteHubStore({});
    try {
      const { fetch, calls } = fakeFetch((c) => (c.url.endsWith('/send') ? okTickets(c) : { data: Object.fromEntries(c.body.ids.map((id: string) => [id, { status: 'ok' }])) }));
      const tokens = Array.from({ length: 30 }, (_, i) => `k${i}`);
      const opts = { tokensFor: async () => tokens, removeToken: async () => {}, fetch, store, receiptDelayMs: 0 };
      await createExpoPusher(opts).send(approval);
      await Promise.all([createExpoPusher(opts).pollReceipts(), createExpoPusher(opts).pollReceipts()]);
      const ids = calls.filter((c) => c.url.endsWith('getReceipts')).flatMap((c) => c.body.ids as string[]);
      expect(ids.sort()).toEqual(tokens.map((t) => `t-${t}`).sort());
    } finally {
      await store.close();
    }
  });
});
