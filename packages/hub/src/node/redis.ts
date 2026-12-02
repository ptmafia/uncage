import { logKey, type Bus, type LogRef } from '../bus/types.js';
import { silentLogger, type HubLogger } from '../logger.js';

/**
 * The subset of an `ioredis` client the Redis bus uses. An `ioredis` `Redis` instance satisfies it as is.
 * The subscriber must be a connection of its own (a subscribed connection can do nothing else).
 */
export interface RedisLike {
  publish(channel: string, message: string): Promise<unknown>;
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(event: 'message', listener: (channel: string, message: string) => void): unknown;
  off(event: 'message', listener: (channel: string, message: string) => void): unknown;
}

export type RedisBusConnection =
  /** The bus opens (and on `close()` quits) a publisher and a subscriber connection to `url`. */
  | { url: string }
  /** Your own connections (two, the subscriber dedicated to this bus): `close()` unsubscribes but does not quit them. */
  | { client: RedisLike; subscriber: RedisLike };

export type RedisBusOptions = {
  /** Pub/sub channel. Default `uncage:hints`. Hubs that share data must share the channel. */
  channel?: string;
  /** Receives connection errors of the connections the bus opened itself (`{ url }`). Default: silent. */
  logger?: HubLogger;
};

type OwnedRedis = RedisLike & { connect(): Promise<void>; disconnect(): void; quit(): Promise<unknown>; on(event: 'error', listener: (e: unknown) => void): unknown };

type RedisConstructor = new (url: string, options?: {
  lazyConnect: boolean;
  enableOfflineQueue: boolean;
  maxRetriesPerRequest: number;
  commandTimeout: number;
}) => OwnedRedis;

/** Loaded only when opening a bus from a URL. */
async function loadIoredis(): Promise<RedisConstructor> {
  let mod: { Redis?: unknown; default?: unknown };
  try {
    mod = (await import(/* webpackIgnore: true */ 'ioredis')) as { Redis?: unknown; default?: unknown };
  } catch (e) {
    throw new Error(`redisBus needs the optional peer dependency "ioredis" (>=5): install it next to @uncage/hub. (${String(e)})`, { cause: e });
  }
  const Ctor = (mod.Redis ?? mod.default) as RedisConstructor | undefined;
  if (typeof Ctor !== 'function') throw new Error('redisBus: the installed "ioredis" exports no Redis client class');
  return Ctor;
}

/** A hint as published: `{"k":"<kind>:<id>","s":<seq>}` and nothing else (I3: no log data). */
function parseHint(message: string): { key: string; seq: number } | undefined {
  let v: unknown;
  try {
    v = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (typeof v !== 'object' || v === null) return undefined;
  const { k, s } = v as { k?: unknown; s?: unknown };
  if (typeof k !== 'string' || typeof s !== 'number' || !Number.isSafeInteger(s)) return undefined;
  return { key: k, seq: s };
}

/**
 * Bus over Redis pub/sub, for several hub nodes sharing a Postgres store (e.g. behind a load balancer
 * where `postgresBus`'s dedicated LISTEN connection is not wanted). One channel carries every hint as
 * JSON `{k: logKey, s: seq}` only, so it never carries log data (I3). A hint lost while a connection is
 * down only delays readers until their next poll. Node only; needs the optional peer `ioredis` when
 * opened from a URL.
 *
 * Resolves once the subscription is in place, so a hint published after that reaches this node.
 */
export async function redisBus(conn: RedisBusConnection, opts: RedisBusOptions = {}): Promise<Bus> {
  const channel = opts.channel ?? 'uncage:hints';
  const logger = opts.logger ?? silentLogger;
  let client: RedisLike;
  let subscriber: RedisLike;
  let owned: OwnedRedis[] = [];
  if ('url' in conn) {
    const Redis = await loadIoredis();
    const pub = new Redis(conn.url, { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, commandTimeout: 1000 });
    const sub = new Redis(conn.url);
    owned = [pub, sub];
    // An ioredis client without an 'error' listener crashes the process on a connection error.
    for (const [c, role] of [
      [pub, 'publisher'],
      [sub, 'subscriber'],
    ] as const) {
      c.on('error', (e: unknown) => logger.warn('uncage hub: redis bus connection error', { role, error: String(e) }));
    }
    try {
      await pub.connect();
    } catch (e) {
      for (const connection of owned) connection.disconnect();
      throw e;
    }
    client = pub;
    subscriber = sub;
  } else {
    client = conn.client;
    subscriber = conn.subscriber;
  }

  const subs = new Map<string, Set<(seq: number) => void>>();
  const onMessage = (ch: string, message: string) => {
    if (ch !== channel) return;
    const hint = parseHint(message);
    if (!hint) return;
    for (const cb of [...(subs.get(hint.key) ?? [])]) {
      try {
        cb(hint.seq);
      } catch {
        // advisory hints: a failing subscriber must not break the others
      }
    }
  };
  subscriber.on('message', onMessage);
  try {
    await subscriber.subscribe(channel);
  } catch (e) {
    subscriber.off('message', onMessage);
    await Promise.allSettled(owned.map((c) => c.quit()));
    throw e;
  }

  let closed: Promise<void> | undefined;
  return {
    async notify(log: LogRef, seq: number) {
      await client.publish(channel, JSON.stringify({ k: logKey(log), s: seq }));
    },
    subscribe(log, onHint) {
      const key = logKey(log);
      let set = subs.get(key);
      if (!set) subs.set(key, (set = new Set()));
      const cb = (seq: number) => onHint(seq);
      set.add(cb);
      return () => {
        const s = subs.get(key);
        if (!s) return;
        s.delete(cb);
        if (s.size === 0) subs.delete(key);
      };
    },
    close() {
      return (closed ??= (async () => {
        subs.clear();
        subscriber.off('message', onMessage);
        await subscriber.unsubscribe(channel).catch(() => undefined);
        await Promise.allSettled(owned.map((c) => c.quit()));
        owned = [];
      })());
    },
  };
}
