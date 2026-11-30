import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { createAppTokens, type IssuedAppToken } from '@uncage/hub/app-tokens';
import { pglitePool } from '@uncage/hub/node';
import { createAppRoutes } from './app-routes.ts';
import { createSiteStore } from './site-store.ts';
import { sweepRoute } from './cron.ts';

const origin = 'http://127.0.0.1:3200';
const expoToken = 'ExponentPushToken[example]';
const pool = pglitePool(new PGlite());
let store: Awaited<ReturnType<typeof createSiteStore>>;
let routes: ReturnType<typeof createAppRoutes>;

const req = (path: string, { body, bearer, method = 'POST' }: { body?: unknown; bearer?: string; method?: string } = {}) =>
  new Request(`${origin}${path}`, {
    method,
    headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...(bearer && { authorization: `Bearer ${bearer}` }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

beforeAll(async () => {
  store = await createSiteStore(pool);
  const tokens = createAppTokens({ store, onRevoke: ({ tokenId }) => store.unbindFamily(tokenId) });
  routes = createAppRoutes({ tokens, store, origin });
});
afterAll(() => pool.end());

async function signIn(username: string): Promise<IssuedAppToken> {
  return routes.signIn(req('/api/app/sign-in', { body: { username, device: 'Demo phone' } })).then((r) => r.json());
}

describe('Expo site routes', () => {
  it('sign-in issues access and refresh tokens for the normalized demo user', async () => {
    const res = await routes.signIn(req('/api/app/sign-in', { body: { username: ' Alice ', device: 'Demo phone' } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({
      accessToken: expect.stringMatching(/^uat_/),
      refreshToken: expect.stringMatching(/^urt_/),
      tokenId: expect.any(String),
      expiresAt: expect.any(String),
      user: { id: 'alice', name: 'alice' },
    });
  });

  it('refresh rotates both tokens and reuse revokes the family', async () => {
    const first = await signIn('rotate');
    const refresh = (token: string) => routes.refresh(req('/api/app/token/refresh', { body: { refreshToken: token } }));
    const res = await refresh(first.refreshToken);
    expect(res.status).toBe(200);
    const second = await res.json() as IssuedAppToken;
    expect(second.tokenId).toBe(first.tokenId);
    expect(second.accessToken).not.toBe(first.accessToken);
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect((await refresh(first.refreshToken)).status).toBe(401);
    expect((await refresh(second.refreshToken)).status).toBe(401);
    expect((await routes.revoke(req('/api/app/token/revoke', { bearer: second.accessToken }))).status).toBe(401);
  });

  it('revoke unbinds only the push tokens registered to that login', async () => {
    const first = await signIn('revoke');
    const second = await signIn('revoke');
    const otherToken = 'ExpoPushToken[other]';
    const register = (bearer: string, token: string) => routes.registerPush(req('/api/app/push-tokens', { bearer, body: { token, platform: 'ios' } }));
    expect((await register(first.accessToken, expoToken)).status).toBe(204);
    expect((await register(second.accessToken, otherToken)).status).toBe(204);
    expect(new Set(await store.tokensFor('revoke'))).toEqual(new Set([otherToken, expoToken]));
    expect((await routes.revoke(req('/api/app/token/revoke', { bearer: first.accessToken, body: {} }))).status).toBe(204);
    expect(await store.tokensFor('revoke')).toEqual([otherToken]);
    expect((await register(first.accessToken, expoToken)).status).toBe(401);
  });

  it('revokes the device family by refresh token without an access bearer', async () => {
    const pair = await signIn('expired-access');
    const registration = await routes.registerPush(req('/api/app/push-tokens', {
      bearer: pair.accessToken, body: { token: expoToken, platform: 'ios' },
    }));
    expect(registration.status).toBe(204);
    const res = await routes.revoke(req('/api/app/token/revoke', { body: { refreshToken: pair.refreshToken } }));
    expect(res.status).toBe(204);
    expect(await store.tokensFor('expired-access')).toEqual([]);
    expect((await routes.refresh(req('/api/app/token/refresh', { body: { refreshToken: pair.refreshToken } }))).status).toBe(401);
  });

  it('requires a bearer for push registration and removal', async () => {
    const encoded = encodeURIComponent(expoToken);
    const path = `/api/app/push-tokens/${encoded}`;
    expect((await routes.registerPush(req('/api/app/push-tokens', { body: { token: expoToken, platform: 'ios' } }))).status).toBe(401);
    expect((await routes.deletePush(req(path, { method: 'DELETE' }), expoToken)).status).toBe(401);
    const { accessToken } = await signIn('push');
    expect((await routes.registerPush(req('/api/app/push-tokens', { bearer: accessToken, body: { token: expoToken, platform: 'android' } }))).status).toBe(204);
    expect((await routes.deletePush(req(path, { bearer: accessToken, method: 'DELETE' }), expoToken)).status).toBe(204);
    expect(await store.tokensFor('push')).toEqual([]);
  });
});

it('cron sweep requires the secret before running the hub sweep', async () => {
  let count = 0;
  const sweep = async () => ({ pendingFiles: ++count, orphanBlobs: 0 });
  expect((await sweepRoute(req('/api/cron/sweep'), 'secret', sweep)).status).toBe(401);
  expect((await sweepRoute(req('/api/cron/sweep', { bearer: 'wrong' }), 'secret', sweep)).status).toBe(401);
  expect(count).toBe(0);
  const res = await sweepRoute(req('/api/cron/sweep', { bearer: 'secret' }), 'secret', sweep);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ pendingFiles: 1, orphanBlobs: 0 });
});
