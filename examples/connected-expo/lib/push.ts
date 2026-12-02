/**
 * Push notifications. The Expo push token is registered with the site once per device login
 * (`POST <site>/api/app/push-tokens`) and removed on sign-out (`DELETE
 * <site>/api/app/push-tokens/:token`). The site sends pushes from the hub's `onAttention` with
 * `@uncage/hub/push-expo` ("Needs your attention" / "Run finished" / "Run failed", no content by
 * default, `data: { deepLink, sessionId, kind }`); a tap opens that chat.
 *
 * No React Native imports here: `expo-notifications` and the device facts are passed in, so this
 * runs under Vitest. Remote push needs a development build: Expo Go has none on Android (SDK 53+).
 */
import { bearerHeaders, clearAuth, loadAuth, revokeAuth, type KeyValueStore } from './uncage';

/** The subset of `expo-notifications` used here. */
export interface NotificationsApi {
  getPermissionsAsync(): Promise<{ granted: boolean; canAskAgain?: boolean }>;
  requestPermissionsAsync(): Promise<{ granted: boolean }>;
  getExpoPushTokenAsync(o: { projectId: string }): Promise<{ data: string }>;
  setNotificationChannelAsync?(id: string, channel: { name: string; importance: number }): Promise<unknown>;
}

export interface PushEnv {
  /** `expo-device`'s `isDevice` (simulators and emulators get no push token). */
  isDevice: boolean;
  /** `expo-constants`' `executionEnvironment === 'storeClient'`: running inside Expo Go. */
  isExpoGo: boolean;
  platform: 'ios' | 'android' | string;
  /** The EAS project id (`extra.eas.projectId`, from `EAS_PROJECT_ID`). */
  projectId: string | undefined;
}

export type PushRegistration =
  | { status: 'registered'; token: string }
  | { status: 'unsupported'; reason: 'expo-go' | 'simulator' | 'no-project-id' }
  | { status: 'denied' }
  | { status: 'failed'; message: string };

/** `AndroidImportance.HIGH` (kept as a number so this file needs no expo import). */
export const ANDROID_IMPORTANCE_HIGH = 4;
/** The Android channel `@uncage/hub/push-expo` sends to by default (`channelId: 'uncage'`). */
export const ANDROID_CHANNEL_ID = 'uncage';
/** SecureStore key: which push token was registered for which device login (`{ tokenId, token }`). */
export const PUSH_KEY = 'uncage.push';

interface PushRecord {
  tokenId: string;
  token: string;
}

async function readRecord(store: KeyValueStore): Promise<PushRecord | undefined> {
  try {
    const raw = await store.getItemAsync(PUSH_KEY);
    const r = raw ? (JSON.parse(raw) as Partial<PushRecord>) : undefined;
    return r && typeof r.tokenId === 'string' && typeof r.token === 'string' ? { tokenId: r.tokenId, token: r.token } : undefined;
  } catch {
    return undefined;
  }
}

const pushTokensUrl = (siteUrl: string, token?: string) => `${siteUrl}/api/app/push-tokens${token ? `/${encodeURIComponent(token)}` : ''}`;

/**
 * Asks for permission, gets the Expo push token and registers it with the site, unless this
 * device login already registered this token (then nothing is sent). Only a successful
 * registration is remembered, so a failed one is tried again on the next launch.
 */
export async function ensurePushRegistered(o: {
  notifications: NotificationsApi;
  env: PushEnv;
  siteUrl: string;
  /** The device login (`StoredAuth.tokenId`). */
  tokenId: string;
  accessToken: () => Promise<string | undefined>;
  fetch: typeof fetch;
  store: KeyValueStore;
}): Promise<PushRegistration> {
  const { notifications: n, env } = o;
  if (env.isExpoGo) return { status: 'unsupported', reason: 'expo-go' };
  if (!env.isDevice) return { status: 'unsupported', reason: 'simulator' };
  if (!env.projectId) return { status: 'unsupported', reason: 'no-project-id' };
  try {
    if (env.platform === 'android' && n.setNotificationChannelAsync) {
      // Android 13+ shows the permission prompt only once a channel exists.
      await n.setNotificationChannelAsync(ANDROID_CHANNEL_ID, { name: 'Agent updates', importance: ANDROID_IMPORTANCE_HIGH });
    }
    let { granted } = await n.getPermissionsAsync();
    if (!granted) granted = (await n.requestPermissionsAsync()).granted;
    if (!granted) return { status: 'denied' };
    const { data: token } = await n.getExpoPushTokenAsync({ projectId: env.projectId });
    const known = await readRecord(o.store);
    if (known && known.tokenId === o.tokenId && known.token === token) return { status: 'registered', token };
    const headers = bearerHeaders(await o.accessToken());
    const res = await o.fetch(pushTokensUrl(o.siteUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ token, platform: env.platform }),
    });
    if (!res.ok) throw new Error(`The site refused the push token (${res.status}).`);
    if (known?.tokenId === o.tokenId) {
      const removed = await o.fetch(pushTokensUrl(o.siteUrl, known.token), { method: 'DELETE', headers });
      if (!removed.ok) throw new Error(`The site could not remove the previous push token (${removed.status}).`);
    }
    await o.store.setItemAsync(PUSH_KEY, JSON.stringify({ tokenId: o.tokenId, token } satisfies PushRecord)).catch(() => undefined);
    return { status: 'registered', token };
  } catch (err) {
    return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Signs this device out: removes its push token from the site, revokes the app token (the site's
 * `onRevoke` also unbinds push tokens of the login, should the DELETE not arrive), and forgets both
 * locally. Site failures (offline) do not keep the user signed in.
 */
export async function signOutDevice(o: { siteUrl: string; fetch: typeof fetch; store: KeyValueStore; accessToken: () => Promise<string | undefined> }): Promise<void> {
  const token = await o.accessToken().catch(() => undefined);
  const known = await readRecord(o.store);
  if (known && token) {
    await o
      .fetch(pushTokensUrl(o.siteUrl, known.token), { method: 'DELETE', headers: bearerHeaders(token) })
      .catch(() => undefined);
  }
  const saved = await loadAuth(o.store);
  await revokeAuth(o.siteUrl, o.fetch, token, saved?.refreshToken).catch(() => undefined);
  await o.store.deleteItemAsync(PUSH_KEY).catch(() => undefined);
  await clearAuth(o.store).catch(() => undefined);
}

/** The chat a tapped notification belongs to (`data.sessionId` from `@uncage/hub/push-expo`). */
export function sessionIdFromNotification(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const id = (data as { sessionId?: unknown }).sessionId;
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : undefined;
}

/** A line for the settings area about why push is off. */
export function describePush(r: PushRegistration | undefined): string {
  if (!r) return 'Push notifications: checking…';
  switch (r.status) {
    case 'registered':
      return 'Push notifications: on';
    case 'denied':
      return 'Push notifications: permission denied (allow them in Settings)';
    case 'failed':
      return `Push notifications: failed (${r.message})`;
    case 'unsupported':
      return r.reason === 'expo-go'
        ? 'Push notifications: need a development build (not available in Expo Go)'
        : r.reason === 'simulator'
          ? 'Push notifications: need a real device'
          : 'Push notifications: set EAS_PROJECT_ID to enable';
  }
}
