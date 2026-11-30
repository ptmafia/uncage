import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from './errors.js';

describe('ERROR_CODES', () => {
  it('includes session_busy for a run refused while another run is active', () => {
    expect(ERROR_CODES).toContain('session_busy');
  });

  it('includes the grant and runtime codes', () => {
    for (const c of ['grant_denied', 'grant_pending', 'runtime_unavailable']) expect(ERROR_CODES).toContain(c);
  });

  it('registers the client deadline code', () => {
    expect(ERROR_CODES).toContain('timeout');
  });
});

describe('pairing error codes', () => {
  it('are registered', async () => {
    const { ERROR_CODES } = await import('./errors.js');
    for (const c of ['already_bound', 'ticket_expired', 'ticket_used', 'pair_code_invalid', 'pair_rejected', 'machine_revoked']) {
      expect(ERROR_CODES).toContain(c);
    }
  });
});
