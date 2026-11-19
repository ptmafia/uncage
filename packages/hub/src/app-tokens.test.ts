import { describe, expect, it } from 'vitest';
import { createAppTokens, memoryAppTokenStore } from './app-tokens.js';

const req = (token: string | null) => new Request('https://site.test/x', { headers: token ? { authorization: `Bearer ${token}` } : {} });

function setup(extra: Parameters<typeof createAppTokens>[0] extends infer O ? Partial<O> : never = {}) {
  let now = Date.parse('2026-11-19T00:00:00Z');
  const store = memoryAppTokenStore();
  const tokens = createAppTokens({ store, now: () => new Date(now), ...extra });
  return { store, tokens, advance: (ms: number) => void (now += ms) };
}

describe('app tokens', () => {
  it('issues random tokens and stores only hashes', async () => {
    const { tokens, store } = setup();
    const t = await tokens.issue('u1', { name: 'Pixel' });
    expect(t.accessToken).not.toBe(t.refreshToken);
    expect(t.accessToken.length).toBeGreaterThanOrEqual(43);
    expect(JSON.stringify(store.dump())).not.toContain(t.accessToken);
    expect(JSON.stringify(store.dump())).not.toContain(t.refreshToken);
    expect(new Date(t.expiresAt).getTime()).toBe(Date.parse('2026-11-19T00:15:00Z'));
  });

  it('verify accepts a fresh access token and refuses after revoke', async () => {
    const { tokens } = setup();
    const t = await tokens.issue('u1');
    expect(await tokens.verify(req(t.accessToken))).toEqual({ id: 'u1', tokenId: t.tokenId });
    expect(await tokens.verify(req(null))).toBeNull();
    expect(await tokens.verify(req('garbage'))).toBeNull();
    expect(await tokens.verify(req(t.refreshToken))).toBeNull(); // a refresh token is not an access token
    await tokens.revoke(t.tokenId);
    expect(await tokens.verify(req(t.accessToken))).toBeNull();
    expect(await tokens.refresh(t.refreshToken)).toBeNull();
  });

  it('expired access token is refused', async () => {
    const { tokens, advance } = setup();
    const t = await tokens.issue('u1');
    advance(900_001);
    expect(await tokens.verify(req(t.accessToken))).toBeNull();
    const r = await tokens.refresh(t.refreshToken);
    expect(r && (await tokens.verify(req(r.accessToken)))).toEqual({ id: 'u1', tokenId: t.tokenId });
  });

  it('refresh rotates and a reused refresh token revokes the family', async () => {
    const revoked: unknown[] = [];
    const { tokens } = setup({ onRevoke: async (r) => void revoked.push(r) });
    const t1 = await tokens.issue('u1');
    const t2 = await tokens.refresh(t1.refreshToken);
    expect(t2).not.toBeNull();
    expect(t2!.tokenId).toBe(t1.tokenId);
    expect(t2!.refreshToken).not.toBe(t1.refreshToken);
    // the old refresh token is replayed (stolen): the whole family dies
    expect(await tokens.refresh(t1.refreshToken)).toBeNull();
    expect(await tokens.verify(req(t2!.accessToken))).toBeNull();
    expect(await tokens.refresh(t2!.refreshToken)).toBeNull();
    expect(revoked).toEqual([{ tokenId: t1.tokenId, userId: 'u1' }]);
  });

  it('refuses an expired refresh token and unknown ones', async () => {
    const { tokens, advance } = setup();
    const t = await tokens.issue('u1');
    expect(await tokens.refresh('nope')).toBeNull();
    advance(2_592_000_001);
    expect(await tokens.refresh(t.refreshToken)).toBeNull();
  });

  it('onRevoke is called (push unbind) once, and a second revoke is a no-op', async () => {
    const revoked: unknown[] = [];
    const { tokens } = setup({ onRevoke: async (r) => void revoked.push(r) });
    const t = await tokens.issue('u1');
    await tokens.revoke(t.tokenId);
    await tokens.revoke(t.tokenId);
    await tokens.revoke('unknown');
    expect(revoked).toEqual([{ tokenId: t.tokenId, userId: 'u1' }]);
  });

  it('concurrent refreshes with one token: exactly one wins', async () => {
    const { tokens } = setup();
    const t = await tokens.issue('u1');
    const results = await Promise.all([tokens.refresh(t.refreshToken), tokens.refresh(t.refreshToken)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
