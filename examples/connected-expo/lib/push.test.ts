import { describe, expect, it, vi } from 'vitest';
import {
  PUSH_KEY,
  describePush,
  ensurePushRegistered,
  sessionIdFromNotification,
  signOutDevice,
  type NotificationsApi,
  type PushEnv,
} from './push';
import { memoryStore } from './test-fixtures';
import { AUTH_KEY, type StoredAuth } from './uncage';

type FetchFn = (u: RequestInfo | URL, i?: RequestInit) => Promise<Response>;

const env = (over: Partial<PushEnv> = {}): PushEnv => ({ isDevice: true, isExpoGo: false, platform: 'android', projectId: 'proj-1', ...over });
const auth = (over: Partial<StoredAuth> = {}): StoredAuth => ({
  accessToken: 'uat_a1',
  refreshToken: 'urt_r1',
  tokenId: 'tok_1',
  expiresAt: '2026-11-19T12:15:00.000Z',
  user: { id: 'alice', name: 'alice' },
  ...over,
});

function fakeNotifications(o: { granted?: boolean; grantOnAsk?: boolean; token?: string } = {}) {
  return {
    getPermissionsAsync: vi.fn(async () => ({ granted: o.granted ?? false })),
    requestPermissionsAsync: vi.fn(async () => ({ granted: o.grantOnAsk ?? true })),
    getExpoPushTokenAsync: vi.fn<NotificationsApi['getExpoPushTokenAsync']>(async () => ({ data: o.token ?? 'ExponentPushToken[abc]' })),
    setNotificationChannelAsync: vi.fn(async () => null),
  } satisfies NotificationsApi;
}

const ok = () => vi.fn<FetchFn>(async () => new Response(null, { status: 204 }));
const headersOf = (init: RequestInit | undefined): Record<string, string> => (init?.headers ?? {}) as Record<string, string>;

describe('push token registered once and removed on sign-out', () => {
  it('POSTs the Expo token once per device login; later launches send nothing', async () => {
    const kv = memoryStore();
    const f = ok();
    const n = fakeNotifications();
    const o = { notifications: n, env: env(), siteUrl: 'https://s.example', tokenId: 'tok_1', accessToken: async () => 'uat_a1', fetch: f as unknown as typeof fetch, store: kv };

    expect(await ensurePushRegistered(o)).toEqual({ status: 'registered', token: 'ExponentPushToken[abc]' });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://s.example/api/app/push-tokens');
    expect(init!.method).toBe('POST');
    expect(headersOf(init).authorization).toBe('Bearer uat_a1');
    expect(JSON.parse(String(init!.body))).toEqual({ token: 'ExponentPushToken[abc]', platform: 'android' });
    // The Android channel matches @uncage/hub/push-expo's default `channelId`.
    expect(n.setNotificationChannelAsync).toHaveBeenCalledWith('uncage', expect.objectContaining({ importance: 4 }));

    // The next launch (same login, same token): already registered.
    expect(await ensurePushRegistered(o)).toEqual({ status: 'registered', token: 'ExponentPushToken[abc]' });
    expect(f).toHaveBeenCalledTimes(1);

    // A new device login (signed in again) or a rotated Expo token registers again.
    await ensurePushRegistered({ ...o, tokenId: 'tok_2' });
    expect(f).toHaveBeenCalledTimes(2);
    await ensurePushRegistered({ ...o, tokenId: 'tok_2', notifications: fakeNotifications({ token: 'ExponentPushToken[new]' }) });
    expect(f).toHaveBeenCalledTimes(4);
    const [previous, removal] = f.mock.calls[3]!;
    expect(previous).toBe('https://s.example/api/app/push-tokens/ExponentPushToken%5Babc%5D');
    expect(removal?.method).toBe('DELETE');
    expect(headersOf(removal).authorization).toBe('Bearer uat_a1');
  });

  it('a refused registration is not remembered, so the next launch tries again', async () => {
    const kv = memoryStore();
    const refuse = vi.fn<FetchFn>(async () => new Response('{}', { status: 500 }));
    const o = { notifications: fakeNotifications(), env: env(), siteUrl: 'https://s', tokenId: 'tok_1', accessToken: async () => 't', store: kv };
    expect(await ensurePushRegistered({ ...o, fetch: refuse as unknown as typeof fetch })).toEqual({ status: 'failed', message: 'The site refused the push token (500).' });
    expect(kv.data.has(PUSH_KEY)).toBe(false);
    const f = ok();
    await ensurePushRegistered({ ...o, fetch: f as unknown as typeof fetch });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('sign-out DELETEs the push token, revokes the app token and forgets both', async () => {
    const kv = memoryStore();
    const f = ok();
    await ensurePushRegistered({ notifications: fakeNotifications(), env: env(), siteUrl: 'https://s.example', tokenId: 'tok_1', accessToken: async () => 'uat_a1', fetch: f as unknown as typeof fetch, store: kv });
    kv.data.set(AUTH_KEY, JSON.stringify(auth()));
    f.mockClear();

    await signOutDevice({ siteUrl: 'https://s.example', fetch: f as unknown as typeof fetch, store: kv, accessToken: async () => 'uat_a1' });
    const calls = f.mock.calls.map(([u, i]) => `${i!.method} ${String(u)}`);
    expect(calls).toEqual([
      'DELETE https://s.example/api/app/push-tokens/ExponentPushToken%5Babc%5D',
      'POST https://s.example/api/app/token/revoke',
    ]);
    for (const [, init] of f.mock.calls) expect(headersOf(init).authorization).toBe('Bearer uat_a1');
    expect(kv.data.has(PUSH_KEY)).toBe(false);
    expect(kv.data.has(AUTH_KEY)).toBe(false);
  });

  it('uses the saved refresh token to revoke when the access token was rejected', async () => {
    const kv = memoryStore({ [AUTH_KEY]: JSON.stringify(auth()) });
    const f = vi.fn<FetchFn>(async (_url, options) => new Response(null, { status: headersOf(options).authorization ? 401 : 204 }));
    await signOutDevice({ siteUrl: 'https://s.example', fetch: f as unknown as typeof fetch, store: kv, accessToken: async () => 'uat_a1' });
    const calls = f.mock.calls.map(([url, options]) => [String(url), options?.body]);
    expect(calls).toEqual([
      ['https://s.example/api/app/token/revoke', '{}'],
      ['https://s.example/api/app/token/revoke', '{"refreshToken":"urt_r1"}'],
    ]);
    expect(kv.data.has(AUTH_KEY)).toBe(false);
  });

  it('sign-out still signs out locally when the site cannot be reached', async () => {
    const kv = memoryStore({ [AUTH_KEY]: JSON.stringify(auth()), [PUSH_KEY]: JSON.stringify({ tokenId: 'tok_1', token: 'ExponentPushToken[abc]' }) });
    const down = vi.fn<FetchFn>(async () => Promise.reject(new TypeError('offline')));
    await signOutDevice({ siteUrl: 'https://s', fetch: down as unknown as typeof fetch, store: kv, accessToken: async () => 'a' });
    expect(kv.data.size).toBe(0);
  });
});

describe('ensurePushRegistered', () => {
  it('does not ask again when already granted; no Android channel on iOS', async () => {
    const n = fakeNotifications({ granted: true });
    await ensurePushRegistered({ notifications: n, env: env({ platform: 'ios' }), siteUrl: 'https://s', tokenId: 't', accessToken: async () => 'a', fetch: ok() as unknown as typeof fetch, store: memoryStore() });
    expect(n.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(n.setNotificationChannelAsync).not.toHaveBeenCalled();
  });

  it('is unsupported in Expo Go, on simulators and without an EAS project id (nothing sent)', async () => {
    for (const [e, reason] of [
      [env({ isExpoGo: true }), 'expo-go'],
      [env({ isDevice: false }), 'simulator'],
      [env({ projectId: undefined }), 'no-project-id'],
    ] as const) {
      const n = fakeNotifications();
      const f = ok();
      expect(await ensurePushRegistered({ notifications: n, env: e, siteUrl: 'https://s', tokenId: 't', accessToken: async () => 'a', fetch: f as unknown as typeof fetch, store: memoryStore() })).toEqual({
        status: 'unsupported',
        reason,
      });
      expect(n.getPermissionsAsync).not.toHaveBeenCalled();
      expect(f).not.toHaveBeenCalled();
    }
  });

  it('reports a denied permission (nothing sent)', async () => {
    const f = ok();
    const r = await ensurePushRegistered({ notifications: fakeNotifications({ grantOnAsk: false }), env: env(), siteUrl: 'https://s', tokenId: 't', accessToken: async () => 'a', fetch: f as unknown as typeof fetch, store: memoryStore() });
    expect(r).toEqual({ status: 'denied' });
    expect(f).not.toHaveBeenCalled();
  });
});

describe('push helpers', () => {
  it('sessionIdFromNotification reads data.sessionId from @uncage/hub/push-expo and rejects anything else', () => {
    expect(sessionIdFromNotification({ deepLink: '/sessions/ses_01J', sessionId: 'ses_01J', kind: 'approval' })).toBe('ses_01J');
    expect(sessionIdFromNotification({ sessionId: '../../x' })).toBeUndefined();
    expect(sessionIdFromNotification({ sessionId: 1 })).toBeUndefined();
    expect(sessionIdFromNotification(null)).toBeUndefined();
  });

  it('describePush explains each state', () => {
    expect(describePush({ status: 'registered', token: 'x' })).toMatch(/on$/);
    expect(describePush({ status: 'unsupported', reason: 'expo-go' })).toMatch(/development build/);
    expect(describePush(undefined)).toMatch(/checking/);
  });
});
