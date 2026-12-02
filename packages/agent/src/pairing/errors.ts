import { safeText } from '../trust/confirm-text.js';

/** Why pairing with a site failed (the hub's error codes, plus `timeout` for a loopback nobody completed). */
export type PairErrorCode = 'already_bound' | 'ticket_expired' | 'ticket_used' | 'pair_code_invalid' | 'pair_rejected' | 'timeout';

export const PAIR_ERROR_CODES: ReadonlySet<string> = new Set<PairErrorCode>([
  'already_bound',
  'ticket_expired',
  'ticket_used',
  'pair_code_invalid',
  'pair_rejected',
  'timeout',
]);

/** The longest message a `PairError` carries (it may quote what a hub or site sent). */
const MAX_MESSAGE = 300;

/**
 * Text from a hub or site made safe for a terminal (review A7): control, bidi, zero-width and line
 * characters become U+FFFD (`safeText`), and it is cut at `max` characters.
 */
export function hubText(s: string, max = MAX_MESSAGE): string {
  const chars = [...safeText(s)];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

/** A pairing refused by the hub or by this agent; `message` says what to do (made safe, `hubText`). */
export class PairError extends Error {
  readonly code: PairErrorCode;
  constructor(code: PairErrorCode, message: string) {
    super(hubText(message));
    this.name = 'PairError';
    this.code = code;
  }
}
