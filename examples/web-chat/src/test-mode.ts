import type { ConnectionState, UncageClient } from '@uncage/client';

/**
 * One `client.subscribe` call, as the UI saw it: every event delivered (in order) and every
 * connection state, with `at` = how many events had been delivered when it changed.
 */
export type SubscriptionLog = { sessionId: string; after: number; seqs: number[]; types: string[]; states: Array<{ state: ConnectionState; at: number }> };

declare global {
  interface Window {
    /** Test mode only: what each event subscription of this page delivered. */
    __webChat?: { subscriptions: SubscriptionLog[] };
  }
}

/**
 * Test mode (the server marks the page): records what each subscription hands to the UI, so the e2e
 * suite can prove the transport delivered every `seq` exactly once and in order across a dropped
 * stream, not only that the final text is right.
 */
export function withSubscriptionLog(client: UncageClient): UncageClient {
  const log = { subscriptions: [] as SubscriptionLog[] };
  window.__webChat = log;
  const subscribe: UncageClient['subscribe'] = (sessionId, h, o) => {
    const entry: SubscriptionLog = { sessionId, after: o?.after ?? 0, seqs: [], types: [], states: [] };
    log.subscriptions.push(entry);
    return client.subscribe(
      sessionId,
      {
        ...h,
        onEvent: (e) => {
          entry.seqs.push(e.seq);
          entry.types.push(e.type);
          h.onEvent(e);
        },
        onState: (s) => {
          entry.states.push({ state: s, at: entry.seqs.length });
          h.onState?.(s);
        },
      },
      o,
    );
  };
  return { ...client, subscribe };
}
