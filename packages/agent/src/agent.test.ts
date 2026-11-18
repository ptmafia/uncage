import { describe, expect, it, vi } from 'vitest';
import type { SiteLinkOptions } from './site-link.js';

const made = vi.hoisted(() => [] as SiteLinkOptions[]);
vi.mock('./site-link.js', () => ({
  SiteLink: class {
    constructor(o: SiteLinkOptions) {
      made.push(o);
    }
  },
}));

const { createAgent } = await import('./agent.js');
const { unrestrictedGrantGuard } = await import('./grants.js');

describe('createAgent', () => {
  it('createAgent passes fetch, outbox and logger to each link', () => {
    const fetch: typeof globalThis.fetch = async () => new Response(null);
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const outbox = { maxBytes: 4096, maxAgeMs: 1000 };
    const grants = unrestrictedGrantGuard();
    createAgent({
      home: '/tmp/uncage-agent-test',
      sites: [
        { hubUrl: 'https://a.test/uncage', token: 'ta' },
        { hubUrl: 'https://b.test/uncage', token: 'tb', transport: 'ws' },
      ],
      runtimes: [],
      grants,
      fetch,
      outbox,
      logger,
      link: { backoff: { minMs: 1, maxMs: 2 }, flushDelayMs: 3 },
    });
    expect(made).toHaveLength(2);
    for (const [i, o] of made.entries()) {
      expect(o.site.hubUrl).toBe(i === 0 ? 'https://a.test/uncage' : 'https://b.test/uncage');
      expect(o.fetch).toBe(fetch);
      expect(o.outbox).toBe(outbox);
      expect(o.logger).toBe(logger);
      expect(o.guard).toBe(grants);
      expect(o.home).toBe('/tmp/uncage-agent-test');
      expect(o.backoff).toEqual({ minMs: 1, maxMs: 2 });
      expect(o.flushDelayMs).toBe(3);
    }
    expect(made[0]!.registry).toBe(made[1]!.registry);
  });
});
