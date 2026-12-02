import { checkNotBound, finishConnect, type ConnectOptions, type ConnectResult } from './connect.js';
import { hubCall } from './hub-api.js';
import { discoverSite } from './discovery.js';

/**
 * Pairs a computer without a browser (SSH, CI) with a one-time ticket the signed-in user issued on
 * the site (spec §6.5): discovers the hub, exchanges the ticket for a machine token
 * (`POST /agent/pair/ticket`), then asks the user to accept the grant (`finishConnect`; without a
 * terminal only a matching `acceptHash` accepts it, else it stays pending).
 *
 * Rejects with `PairError`: `already_bound`, `ticket_expired`, `ticket_used`, `pair_code_invalid`
 * (unknown ticket), `pair_rejected`.
 */
export async function connectTicket(o: ConnectOptions & { ticket: string }): Promise<ConnectResult> {
  const fetchFn = o.fetch ?? fetch;
  await checkNotBound(o);
  const site = await discoverSite(o.url, fetchFn);
  const body = await hubCall(fetchFn, `${site.hubUrl}/agent/pair/ticket`, {
    method: 'POST',
    body: { ticket: o.ticket.trim(), name: o.name, os: o.os },
  });
  return finishConnect(o, site, body);
}
