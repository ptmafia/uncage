import { describe, expect, it } from 'vitest';
import { DEFAULT_MANIFEST } from './manifest.js';
import {
  GrantStatusSchema,
  PAIR_CODE_TTL_MS,
  PairExchangeResponseSchema,
  PairInfoResponseSchema,
  SiteInfoResponseSchema,
  SiteDiscoverySchema,
  TICKET_TTL_MS,
  TICKET_WARNING,
  TicketIssueResponseSchema,
  isLoopbackCallback,
} from './pairing.js';

describe('isLoopbackCallback', () => {
  it.each(['http://127.0.0.1:53111/cb', 'http://127.0.0.1:1024/cb', 'http://127.0.0.1:65535/cb'])('accepts %s', (u) =>
    expect(isLoopbackCallback(u)).toBe(true),
  );
  it.each([
    'https://127.0.0.1:1/cb',
    'https://127.0.0.1:5000/cb',
    'http://localhost:5000/cb',
    'http://[::1]:5000/cb',
    'http://127.0.0.1.evil.test:80/cb',
    'http://127.0.0.1.evil.test:5000/cb',
    'http://user@127.0.0.1:5000/cb',
    'http://user:pw@127.0.0.1:5000/cb',
    'http://127.0.0.1:5000/cb?x=1',
    'http://127.0.0.1:5000/cb#f',
    'http://127.0.0.1:80/cb',
    'http://127.0.0.1:1023/cb',
    'http://127.0.0.1:65536/cb',
    'http://127.0.0.1:099999/cb',
    'http://127.0.0.1/cb',
    'http://127.0.0.1:5000/cb/',
    'http://127.0.0.1:5000/other',
    'http://127.0.0.1:5000/cb\n',
    ' http://127.0.0.1:5000/cb',
    'HTTP://127.0.0.1:5000/cb',
    '',
  ])('rejects %j', (u) => expect(isLoopbackCallback(u)).toBe(false));
});

describe('pairing wire types', () => {
  it('exports the documented constants', () => {
    expect(TICKET_WARNING).toBe('Do not send this command to anyone, including support.');
    expect(TICKET_TTL_MS).toBe(600_000);
    expect(PAIR_CODE_TTL_MS).toBe(120_000);
  });
  it('parse the documented bodies and keep unknown fields', () => {
    expect(GrantStatusSchema.parse({ state: 'none', version: null, hash: null, x: 1 })).toMatchObject({ x: 1 });
    expect(SiteDiscoverySchema.safeParse({ hub: 'https://h', pairPage: 'https://h/pair' }).success).toBe(true);
    expect(
      PairExchangeResponseSchema.safeParse({
        machineId: 'm', token: 't', origin: 'o', hubUrl: 'h', manifest: DEFAULT_MANIFEST, manifestHash: 'sha256:0',
      }).success,
    ).toBe(true);
    expect(TicketIssueResponseSchema.safeParse({ ticket: 't', expiresAt: 'x', command: 'c', warning: TICKET_WARNING }).success).toBe(true);
  });
  it('maps a grant state it does not know to unknown (I5)', () => {
    expect(GrantStatusSchema.parse({ state: 'revoked', version: null, hash: null }).state).toBe('unknown');
    expect(GrantStatusSchema.parse({ state: 'pending', version: 1, hash: 'h' }).state).toBe('pending');
    expect(GrantStatusSchema.safeParse({ version: null, hash: null }).success).toBe(false);
  });
});

describe('phase 5 additions', () => {
  const info = { origin: 'https://x', manifest: DEFAULT_MANIFEST, manifestHash: 'h' };
  it('PairInfoResponse without account parses', () => {
    expect(PairInfoResponseSchema.safeParse(info).success).toBe(true);
    expect(PairInfoResponseSchema.parse({ ...info, account: { id: 'u', label: 'Ann' } }).account).toEqual({ id: 'u', label: 'Ann' });
    expect(PairInfoResponseSchema.parse({ ...info, account: 5 }).account).toBeUndefined();
  });
  it('SiteInfoResponse parses', () => {
    expect(SiteInfoResponseSchema.safeParse(info).success).toBe(true);
  });
});
