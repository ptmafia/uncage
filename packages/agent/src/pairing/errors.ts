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

/** A pairing refused by the hub or by this agent; `message` says what to do. */
export class PairError extends Error {
  readonly code: PairErrorCode;
  constructor(code: PairErrorCode, message: string) {
    super(message);
    this.name = 'PairError';
    this.code = code;
  }
}
