import { SSE_HEARTBEAT_MS, SSE_IDLE_TIMEOUT_MS } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { STREAM_IDLE_MS } from './client.js';

describe('SSE watchdog', () => {
  it('is the protocol idle timeout, at least twice the hub heartbeat', () => {
    expect(STREAM_IDLE_MS).toBe(SSE_IDLE_TIMEOUT_MS);
    expect(SSE_HEARTBEAT_MS).toBeLessThanOrEqual(STREAM_IDLE_MS / 2);
  });
});
