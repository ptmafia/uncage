import type { Attention } from './attention.js';
import type { HubStore, PushTicketRecord } from './store/types.js';

const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const SEND_BATCH = 100;
const RECEIPT_BATCH = 1000;
/** In-memory ticket cap (without `store`): the oldest tickets are dropped beyond it (state is per process). */
const MAX_TICKETS = 10_000;
/** Expo clears receipts after 24 h: a ticket still unanswered then is dropped. */
const RECEIPT_TTL_MS = 24 * 3_600_000;
/** A ticket whose receipt was not ready is asked for again this much later (as the store does). */
const RETRY_MS = 5 * 60_000;
/** Most tickets one `pollReceipts` call takes (in batches of `RECEIPT_BATCH`). */
const MAX_POLL = 10_000;

export type ExpoPusherOptions = {
  /** The user's Expo push tokens (bound by the app after sign-in). */
  tokensFor(userId: string): Promise<string[]>;
  /** Called for a token Expo reports `DeviceNotRegistered`. */
  removeToken(token: string): Promise<void>;
  /** Android notification channel. Default `uncage`. */
  channelId?: string;
  /** Expo access token (enhanced security), sent as a bearer. */
  accessToken?: string;
  fetch?: typeof fetch;
  /** Wait before a ticket's receipt is fetched. Default 15 min (Expo's recommendation). */
  receiptDelayMs?: number;
  now?: () => number;
  /**
   * Sees every failure Expo reports (ticket/receipt errors other than DeviceNotRegistered, failed batches).
   * A throwing `onError` is ignored: it never stops the other batches or receipts.
   */
  onError?(e: { stage: 'send' | 'receipt'; token?: string; error: string }): void;
  /**
   * Where tickets wait for their receipts. With the hub's store (`createHub({ store })`'s), tickets are
   * persisted, so a restart (or another node) still fetches their receipts and removes
   * `DeviceNotRegistered` tokens; several nodes may call `pollReceipts` at once. Without it they are kept
   * in this process only (up to 10 000), so call `pollReceipts` from the instance that sends.
   */
  store?: HubStore;
};

export type ExpoPusher = {
  /** Pass as `createHub({ onAttention: pusher.send })`. */
  send(a: Attention): Promise<void>;
  /** Fetches the receipts of tickets older than `receiptDelayMs`; call it from a cron or timer. */
  pollReceipts(): Promise<void>;
};

type Ticket = { id: string; token: string; sentAt: number };

/** Where tickets wait: in this process, or in the hub store. */
type TicketBox = {
  put(tickets: Ticket[], dueAt: number): Promise<void>;
  /** Up to `limit` tickets due at `now`, each handed out once per retry window. */
  takeDue(now: number, limit: number): Promise<Ticket[]>;
  remove(ids: string[]): Promise<void>;
};

function memoryBox(): TicketBox {
  const tickets = new Map<string, Ticket & { dueAt: number }>();
  return {
    async put(list, dueAt) {
      for (const t of list) {
        tickets.set(t.id, { ...t, dueAt });
        if (tickets.size > MAX_TICKETS) tickets.delete(tickets.keys().next().value!);
      }
    },
    async takeDue(now, limit) {
      const due = [...tickets.values()].filter((t) => t.dueAt <= now).slice(0, limit);
      for (const t of due) t.dueAt = now + RETRY_MS;
      return due.map(({ id, token, sentAt }) => ({ id, token, sentAt }));
    },
    async remove(ids) {
      for (const id of ids) tickets.delete(id);
    },
  };
}

function storeBox(store: HubStore): TicketBox {
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    put: (list, dueAt) =>
      store.tx((t) => t.putPushTickets(list.map((x): PushTicketRecord => ({ id: x.id, token: x.token, sentAt: iso(x.sentAt) })), iso(dueAt))),
    takeDue: async (now, limit) =>
      (await store.tx((t) => t.takeDuePushTickets(iso(now), limit))).map((x) => ({ id: x.id, token: x.token, sentAt: Date.parse(x.sentAt) })),
    remove: (ids) => (ids.length === 0 ? Promise.resolve() : store.tx((t) => t.deletePushTickets(ids))),
  };
}
type ExpoResult = { status?: string; id?: string; details?: { error?: string } };

const DEFAULT_TEXT: Record<Attention['kind'], string> = {
  approval: 'Needs your attention',
  'run.failed': 'Run failed',
  'run.completed': 'Run finished',
};

/**
 * Expo push sender. Messages are content-free unless the attention carries `content` (the hub sets it
 * only with `attentionContent: true`). `collapseId` (iOS apns-collapse-id, replaces what is shown) and
 * `tag` (Android, replaces what is shown) are the session id, so a session keeps one notification;
 * `threadId` is not used because it stacks instead of replacing.
 */
export function createExpoPusher(opts: ExpoPusherOptions): ExpoPusher {
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const channelId = opts.channelId ?? 'uncage';
  const delay = opts.receiptDelayMs ?? 900_000;
  const now = opts.now ?? Date.now;
  const box = opts.store ? storeBox(opts.store) : memoryBox();
  const onError = (e: Parameters<NonNullable<ExpoPusherOptions['onError']>>[0]): void => {
    try {
      opts.onError?.(e);
    } catch {
      // a throwing callback must not stop the other batches or receipts
    }
  };

  async function post(url: string, body: unknown): Promise<unknown> {
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(opts.accessToken ? { authorization: `Bearer ${opts.accessToken}` } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Expo push API answered ${res.status}`);
    return res.json();
  }

  return {
    async send(a) {
      const tokens = [...new Set(await opts.tokensFor(a.userId))];
      if (tokens.length === 0) return;
      const title = a.content?.title ?? 'Uncage';
      const body = a.content?.text ?? DEFAULT_TEXT[a.kind];
      const messages = tokens.map((to) => ({
        to,
        title,
        body,
        channelId,
        collapseId: a.sessionId,
        tag: a.sessionId,
        priority: 'high',
        sound: 'default',
        data: { deepLink: a.deepLink, sessionId: a.sessionId, kind: a.kind },
      }));
      let failure: unknown;
      for (let i = 0; i < messages.length; i += SEND_BATCH) {
        const batch = messages.slice(i, i + SEND_BATCH);
        let res: { data?: ExpoResult[] };
        try {
          res = (await post(SEND_URL, batch)) as { data?: ExpoResult[] };
        } catch (e) {
          failure ??= e; // keep sending the other batches, then report
          onError({ stage: 'send', error: e instanceof Error ? e.message : String(e) });
          continue;
        }
        const data = Array.isArray(res.data) ? res.data : [];
        const sent: Ticket[] = [];
        const sentAt = now();
        for (const [j, t] of data.entries()) {
          const token = batch[j]?.to;
          if (token === undefined) continue;
          if (t.status === 'ok' && typeof t.id === 'string' && t.id) sent.push({ id: t.id, token, sentAt });
          else if (t.details?.error === 'DeviceNotRegistered') await opts.removeToken(token);
          else if (t.status === 'error') onError({ stage: 'send', token, error: t.details?.error ?? 'unknown' });
        }
        if (sent.length > 0) await box.put(sent, sentAt + delay);
      }
      if (failure !== undefined) throw failure;
    },

    async pollReceipts() {
      let polled = 0;
      while (polled < MAX_POLL) {
        const batch = await box.takeDue(now(), RECEIPT_BATCH);
        if (batch.length === 0) return;
        polled += batch.length;
        const res = (await post(RECEIPTS_URL, { ids: batch.map((t) => t.id) })) as { data?: Record<string, ExpoResult> };
        const receipts = res.data ?? {};
        const done: string[] = [];
        for (const t of batch) {
          const r = receipts[t.id];
          if (!r) {
            // Not ready yet: taken again later (the store moved it on); dropped once Expo has forgotten it.
            if (now() - t.sentAt >= RECEIPT_TTL_MS) done.push(t.id);
            continue;
          }
          done.push(t.id);
          if (r.status === 'error') {
            if (r.details?.error === 'DeviceNotRegistered') await opts.removeToken(t.token);
            else onError({ stage: 'receipt', token: t.token, error: r.details?.error ?? 'unknown' });
          }
        }
        await box.remove(done);
        if (batch.length < RECEIPT_BATCH) return;
      }
    },
  };
}
