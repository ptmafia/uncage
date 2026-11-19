import type { Attention } from './attention.js';

const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const SEND_BATCH = 100;
const RECEIPT_BATCH = 1000;
/** Expo clears receipts after 24 h: a ticket still unanswered then is dropped. */
/** In-memory ticket cap: the oldest tickets are dropped beyond it (state is per process). */
const MAX_TICKETS = 10_000;
const RECEIPT_TTL_MS = 24 * 3_600_000;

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
  /** Sees every failure Expo reports (ticket/receipt errors other than DeviceNotRegistered, failed batches). */
  onError?(e: { stage: 'send' | 'receipt'; token?: string; error: string }): void;
};

export type ExpoPusher = {
  /** Pass as `createHub({ onAttention: pusher.send })`. */
  send(a: Attention): Promise<void>;
  /** Fetches the receipts of tickets older than `receiptDelayMs`; call it from a cron or timer. */
  pollReceipts(): Promise<void>;
};

type Ticket = { token: string; sentAt: number };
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
  const tickets = new Map<string, Ticket>();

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
          opts.onError?.({ stage: 'send', error: e instanceof Error ? e.message : String(e) });
          continue;
        }
        const data = Array.isArray(res.data) ? res.data : [];
        for (const [j, t] of data.entries()) {
          const token = batch[j]?.to;
          if (token === undefined) continue;
          if (t.status === 'ok' && t.id) {
            tickets.set(t.id, { token, sentAt: now() });
            if (tickets.size > MAX_TICKETS) tickets.delete(tickets.keys().next().value!);
          } else if (t.details?.error === 'DeviceNotRegistered') await opts.removeToken(token);
          else if (t.status === 'error') opts.onError?.({ stage: 'send', token, error: t.details?.error ?? 'unknown' });
        }
      }
      if (failure !== undefined) throw failure;
    },

    async pollReceipts() {
      const due = [...tickets].filter(([, t]) => now() - t.sentAt >= delay);
      for (let i = 0; i < due.length; i += RECEIPT_BATCH) {
        const batch = due.slice(i, i + RECEIPT_BATCH);
        const res = (await post(RECEIPTS_URL, { ids: batch.map(([id]) => id) })) as { data?: Record<string, ExpoResult> };
        const receipts = res.data ?? {};
        for (const [id, t] of batch) {
          const r = receipts[id];
          if (!r) {
            if (now() - t.sentAt >= RECEIPT_TTL_MS) tickets.delete(id);
            continue;
          }
          tickets.delete(id);
          if (r.status === 'error') {
            if (r.details?.error === 'DeviceNotRegistered') await opts.removeToken(t.token);
            else opts.onError?.({ stage: 'receipt', token: t.token, error: r.details?.error ?? 'unknown' });
          }
        }
      }
    },
  };
}
