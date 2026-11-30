import { describe, expect, it, vi } from 'vitest';
import { redisBus, type RedisLike } from './redis.js';

/** An in-process pub/sub pair standing in for two Redis connections. */
function fakeRedis() {
  const published: Array<{ channel: string; message: string }> = [];
  const listeners = new Set<(channel: string, message: string) => void>();
  const subscribed = new Set<string>();
  const client: RedisLike = {
    async publish(channel, message) {
      published.push({ channel, message });
      if (subscribed.has(channel)) for (const l of [...listeners]) l(channel, message);
      return 1;
    },
    subscribe: async () => undefined,
    unsubscribe: async () => undefined,
    on: () => undefined,
    off: () => undefined,
  };
  const subscriber: RedisLike & { quit(): Promise<void>; quits: number } = {
    publish: async () => 0,
    async subscribe(channel) {
      subscribed.add(channel);
    },
    async unsubscribe(channel) {
      subscribed.delete(channel);
    },
    on(_e, l) {
      listeners.add(l);
    },
    off(_e, l) {
      listeners.delete(l);
    },
    quits: 0,
    async quit() {
      this.quits++;
    },
  };
  return { client, subscriber, published, listeners, subscribed };
}

describe('redisBus', () => {
  it('publishes only {k, s} on the channel (I3) and routes hints by log', async () => {
    const r = fakeRedis();
    const bus = await redisBus({ client: r.client, subscriber: r.subscriber });
    const got: number[] = [];
    bus.subscribe({ kind: 'session', id: 's:1' }, (n) => got.push(n));
    await bus.notify({ kind: 'session', id: 's:1' }, 9);
    await bus.notify({ kind: 'machine', id: 's:1' }, 10);
    expect(r.published).toEqual([
      { channel: 'uncage:hints', message: '{"k":"session:s:1","s":9}' },
      { channel: 'uncage:hints', message: '{"k":"machine:s:1","s":10}' },
    ]);
    expect(got).toEqual([9]);
    await bus.close();
  });

  it('ignores malformed messages and other channels; a throwing subscriber does not stop the others', async () => {
    const r = fakeRedis();
    const bus = await redisBus({ client: r.client, subscriber: r.subscriber }, { channel: 'c1' });
    const got: number[] = [];
    bus.subscribe({ kind: 'session', id: 'a' }, () => {
      throw new Error('boom');
    });
    bus.subscribe({ kind: 'session', id: 'a' }, (n) => got.push(n));
    for (const l of r.listeners) {
      l('c1', 'not json');
      l('c1', '{"k":"session:a","s":1.5}');
      l('c1', '{"k":"session:a"}');
      l('other', '{"k":"session:a","s":1}');
      l('c1', '{"k":"session:a","s":2}');
    }
    expect(got).toEqual([2]);
    await bus.close();
  });

  it('close() unsubscribes your own connections but does not quit them', async () => {
    const r = fakeRedis();
    const bus = await redisBus({ client: r.client, subscriber: r.subscriber });
    expect(r.subscribed.has('uncage:hints')).toBe(true);
    await bus.close();
    await bus.close();
    expect(r.subscribed.size).toBe(0);
    expect(r.listeners.size).toBe(0);
    expect(r.subscriber.quits).toBe(0);
  });
});

const url = process.env.UNCAGE_REDIS_URL;

describe.skipIf(!url)('redisBus on a real Redis', () => {
  it('drops hints offline and resumes delivery after reconnecting', async () => {
    const { Redis } = await import('ioredis');
    const pub = new Redis(url!, { enableOfflineQueue: false, commandTimeout: 1000, maxRetriesPerRequest: 0 });
    const sub = new Redis(url!);
    const bus = await redisBus({ client: pub, subscriber: sub }, { channel: `uncage:reconnect:${Date.now()}` });
    try {
      const log = { kind: 'session' as const, id: 's1' };
      const received: number[] = [];
      bus.subscribe(log, (n) => received.push(n));
      const ended = new Promise<void>((resolve) => pub.once('end', resolve));
      pub.disconnect();
      await ended;
      await expect(bus.notify(log, 1)).rejects.toThrow();
      await pub.connect();
      await bus.notify(log, 2);
      await vi.waitFor(() => expect(received).toEqual([2]));
    } finally {
      await bus.close();
      sub.disconnect();
      pub.disconnect();
    }
  });

  it('what goes over the wire is the JSON hint only', async () => {
    const { Redis } = await import('ioredis');
    const raw = new Redis(url!);
    const channel = `uncage:wire${Date.now()}`;
    const seen: string[] = [];
    raw.on('message', (_c: string, m: string) => seen.push(m));
    await raw.subscribe(channel);
    const bus = await redisBus({ url: url! }, { channel });
    await bus.notify({ kind: 'session', id: 'sess_1' }, 3);
    const end = Date.now() + 2000;
    while (seen.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual(['{"k":"session:sess_1","s":3}']);
    await bus.close();
    await raw.quit();
  });
});
