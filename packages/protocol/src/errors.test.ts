import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from './errors.js';

describe('ERROR_CODES', () => {
  it('includes session_busy for a run refused while another run is active', () => {
    expect(ERROR_CODES).toContain('session_busy');
  });

  it('includes the grant and runtime codes', () => {
    for (const c of ['grant_denied', 'grant_pending', 'runtime_unavailable']) expect(ERROR_CODES).toContain(c);
  });
});
