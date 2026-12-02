import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CONNECT_ATTEMPT_TIMEOUT_MS, widenConnectAttemptTimeout } from './net.js';

const before = getDefaultAutoSelectFamilyAttemptTimeout();
afterEach(() => setDefaultAutoSelectFamilyAttemptTimeout(before));

describe('widenConnectAttemptTimeout', () => {
  it('gives each connect attempt 2.5 s and keeps a larger value', () => {
    setDefaultAutoSelectFamilyAttemptTimeout(250);
    widenConnectAttemptTimeout();
    expect(getDefaultAutoSelectFamilyAttemptTimeout()).toBe(CONNECT_ATTEMPT_TIMEOUT_MS);
    setDefaultAutoSelectFamilyAttemptTimeout(5000);
    widenConnectAttemptTimeout();
    expect(getDefaultAutoSelectFamilyAttemptTimeout()).toBe(5000);
  });

  it('bin.ts sets it before running a command', () => {
    const src = readFileSync(fileURLToPath(new URL('./bin.ts', import.meta.url)), 'utf8');
    expect(src.indexOf('widenConnectAttemptTimeout();')).toBeGreaterThan(-1);
    expect(src.indexOf('widenConnectAttemptTimeout();')).toBeLessThan(src.indexOf('await main('));
  });
});
