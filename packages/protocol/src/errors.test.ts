import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from './errors.js';

describe('ERROR_CODES', () => {
  it('includes session_busy for a run refused while another run is active', () => {
    expect(ERROR_CODES).toContain('session_busy');
  });
});
