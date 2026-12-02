/**
 * The app's link to the website and its hub, free of React Native imports so it runs under Vitest:
 * every platform piece (SecureStore, expo/fetch, the global fetch, AppState) is passed in.
 * `lib/app.tsx` wires the real ones.
 *
 * - Sign-in: the site issues an app token pair (`@uncage/hub/app-tokens`, decision D-25): a
 *   15-minute access token and a 30-day refresh token that rotates on every use. The pair lives in
 *   SecureStore; every hub request carries `Authorization: Bearer <access token>` through the
 *   client's async `headers()`, which refreshes the pair shortly before the access token expires
 *   (one refresh at a time: a refresh token used twice signs the device out).
 * - Store: `nativeAdapters` from `@uncage/react/native` semantics: `AppState` background pauses
 *   every stream, foreground resumes from the cursor; the last session and drafts are kept in
 *   SecureStore (per user); picked photos upload as `{ uri, name, type }`.
 * - Fetch: event streams need a streaming body reader (`expo/fetch`). Other requests use the global
 *   fetch, which in Expo SDK 58+ is also expo/fetch (or React Native's fetch with
 *   `EXPO_PUBLIC_USE_RN_FETCH=1`); `routedFetch` keeps the stream on expo/fetch either way.
 *
 * The site routes (`/api/app/...`) are the contract connected-demo implements (see README).
 */
import { createUncageClient, type UncageClient } from '@uncage/client';
import type { StorageAdapter, StoreAdapters } from '@uncage/react';
import { appStateVisibility, nativeFiles, type AppStateLike } from '@uncage/react/native';

/** The subset of `expo-secure-store` used here (an in-memory fake in tests). */
export interface KeyValueStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

export interface AppUser {
  id: string;
  name: string;
}

/** A signed-in device: the app token pair from the site, and who it belongs to. */
export interface StoredAuth {
  accessToken: string;
  refreshToken: string;
  /** The device login (stays the same across refreshes); the site unbinds push tokens by it. */
  tokenId: string;
  /** When the access token expires (ISO). */
  expiresAt: string;
  user: AppUser;
}

/** SecureStore keys allow only `[A-Za-z0-9._-]`. */
export const AUTH_KEY = 'uncage.auth';
const safeKey = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '_');

/** Refresh the access token when it expires within this long. */
export const REFRESH_BEFORE_MS = 60_000;

/**
 * The site's origin from `EXPO_PUBLIC_HUB_URL` (e.g. `http://192.168.1.20:3200`): trailing slashes
 * removed; `undefined` when unset or not an http(s) URL.
 */
export function normalizeSiteUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.username || url.password) return undefined;
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

/** The hub under the site (`createHub`'s default `basePath`, `/uncage`); client routes are `<base>/api/...`. */
export const hubBaseUrl = (siteUrl: string): string => `${siteUrl}/uncage`;

/** `Authorization: Bearer` for a token, or no headers when signed out. */
export function bearerHeaders(token: string | undefined | null): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

function isStoredAuth(v: unknown): v is StoredAuth {
  if (!v || typeof v !== 'object') return false;
  const a = v as Partial<StoredAuth>;
  return (
    typeof a.accessToken === 'string' &&
    a.accessToken.length > 0 &&
    typeof a.refreshToken === 'string' &&
    a.refreshToken.length > 0 &&
    typeof a.tokenId === 'string' &&
    typeof a.expiresAt === 'string' &&
    !!a.user &&
    typeof a.user.id === 'string' &&
    typeof a.user.name === 'string'
  );
}

/** Reads the saved sign-in; a corrupt entry is removed and reads as signed out. */
export async function loadAuth(store: KeyValueStore): Promise<StoredAuth | undefined> {
  let raw: string | null;
  try {
    raw = await store.getItemAsync(AUTH_KEY);
  } catch {
    return undefined; // keychain unavailable (e.g. locked device right after boot)
  }
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (!isStoredAuth(parsed)) {
    await store.deleteItemAsync(AUTH_KEY).catch(() => undefined);
    return undefined;
  }
  return parsed;
}

export const saveAuth = (store: KeyValueStore, auth: StoredAuth): Promise<void> => store.setItemAsync(AUTH_KEY, JSON.stringify(auth));

export const clearAuth = (store: KeyValueStore): Promise<void> => store.deleteItemAsync(AUTH_KEY);

/** True when the access token should be refreshed now. */
export function needsRefresh(auth: StoredAuth, now: number = Date.now()): boolean {
  const t = Date.parse(auth.expiresAt);
  return !Number.isFinite(t) || t - now < REFRESH_BEFORE_MS;
}

/** An error from the site's own routes, with the server's message when it sent one. */
export class SiteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SiteError';
  }
}

async function siteError(res: Response): Promise<SiteError> {
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string }; code?: string; message?: string };
    const e = body.error ?? body;
    if (e.message) return new SiteError(res.status, e.code ?? 'error', e.message);
  } catch {
    // not JSON
  }
  return new SiteError(res.status, 'http_error', `The site answered ${res.status}.`);
}

async function sitePost(fetchImpl: typeof fetch, siteUrl: string, path: string, body: unknown, token?: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(`${siteUrl}${path}`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', ...bearerHeaders(token) },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new SiteError(0, 'network_error', `Cannot reach ${siteUrl}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) throw await siteError(res);
  return res;
}

async function readPair(res: Response, user?: AppUser): Promise<StoredAuth> {
  const body = (await res.json().catch(() => undefined)) as Partial<StoredAuth> | undefined;
  const auth = body && { ...body, user: body.user ?? user };
  if (!isStoredAuth(auth)) throw new SiteError(res.status, 'invalid_response', 'The site sent no app token.');
  return { accessToken: auth.accessToken, refreshToken: auth.refreshToken, tokenId: auth.tokenId, expiresAt: auth.expiresAt, user: { id: auth.user.id, name: auth.user.name } };
}

/**
 * `POST <site>/api/app/sign-in { username, device }` → `{ accessToken, refreshToken, tokenId,
 * expiresAt, user }` (connected-demo's demo-only sign-in, no password; a real site uses its own).
 */
export async function signIn(siteUrl: string, fetchImpl: typeof fetch, username: string, device?: string): Promise<StoredAuth> {
  const res = await sitePost(fetchImpl, siteUrl, '/api/app/sign-in', { username, ...(device ? { device } : {}) });
  return readPair(res);
}

/** `POST <site>/api/app/token/refresh { refreshToken }` → a new pair (401 when revoked, expired or reused). */
export async function refreshAuth(siteUrl: string, fetchImpl: typeof fetch, auth: StoredAuth): Promise<StoredAuth> {
  const res = await sitePost(fetchImpl, siteUrl, '/api/app/token/refresh', { refreshToken: auth.refreshToken });
  return readPair(res, auth.user);
}

/** End this device login with its access token or, if that token is refused, its refresh token. */
export async function revokeAuth(siteUrl: string, fetchImpl: typeof fetch, accessToken?: string, refreshToken?: string): Promise<void> {
  const path = '/api/app/token/revoke';
  if (accessToken) {
    try {
      await sitePost(fetchImpl, siteUrl, path, {}, accessToken);
      return;
    } catch (error) {
      if (!refreshToken || !(error instanceof SiteError) || error.status !== 401) throw error;
    }
  }
  if (refreshToken) await sitePost(fetchImpl, siteUrl, path, { refreshToken });
}

export interface TokenSource {
  /** The current pair (as last saved), or undefined when signed out. */
  current(): StoredAuth | undefined;
  /** A valid access token, refreshing first when it is about to expire; undefined when signed out. */
  accessToken(): Promise<string | undefined>;
}

/**
 * Holds the pair and refreshes it on demand, one refresh at a time (two concurrent refreshes would
 * present the same refresh token twice, which the site treats as theft and signs the device out).
 * A refused refresh (401/403) clears the saved pair and calls `onSignedOut`; a network failure keeps
 * the pair and returns the old access token (the hub then answers 401 and the stream shows it).
 */
export function createTokenSource(o: {
  siteUrl: string;
  fetch: typeof fetch;
  store: KeyValueStore;
  initial: StoredAuth;
  onSignedOut?: () => void;
  onRefreshed?: (auth: StoredAuth) => void;
  now?: () => number;
}): TokenSource {
  let auth: StoredAuth | undefined = o.initial;
  let inflight: Promise<void> | undefined;
  const now = o.now ?? Date.now;
  const refresh = async (from: StoredAuth) => {
    try {
      const next = await refreshAuth(o.siteUrl, o.fetch, from);
      if (auth !== from) return; // signed out meanwhile
      auth = next;
      await saveAuth(o.store, next).catch(() => undefined);
      o.onRefreshed?.(next);
    } catch (err) {
      if (err instanceof SiteError && (err.status === 401 || err.status === 403) && auth === from) {
        auth = undefined;
        await clearAuth(o.store).catch(() => undefined);
        o.onSignedOut?.();
      }
    }
  };
  return {
    current: () => auth,
    async accessToken() {
      const a = auth;
      if (!a) return undefined;
      if (!needsRefresh(a, now())) return a.accessToken;
      inflight ??= refresh(a).finally(() => {
        inflight = undefined;
      });
      await inflight;
      return auth?.accessToken;
    },
  };
}

const headerValue = (headers: RequestInit['headers'], name: string): string | undefined => {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  if (Array.isArray(headers)) return headers.find(([k]) => k.toLowerCase() === name)?.[1];
  const rec = headers as Record<string, string>;
  const key = Object.keys(rec).find((k) => k.toLowerCase() === name);
  return key !== undefined ? rec[key] : undefined;
};

/** True for the hub's event stream request (`accept: text/event-stream`). */
export const isEventStream = (init?: RequestInit): boolean => (headerValue(init?.headers, 'accept') ?? '').includes('text/event-stream');

/**
 * One `fetch` for the client: event streams through `streamFetch` (`expo/fetch`, whose body is a
 * `ReadableStream`), every other request through `plainFetch` (the global fetch). Without a
 * streaming body the client falls back to long-poll by itself.
 */
export function routedFetch(streamFetch: typeof fetch, plainFetch: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => (isEventStream(init) ? streamFetch(input, init) : plainFetch(input, init))) as typeof fetch;
}

/** The hub client: the bearer from `getToken()` is read before every request and stream attempt. */
export function createAppClient(o: {
  siteUrl: string;
  getToken: () => string | undefined | Promise<string | undefined>;
  streamFetch: typeof fetch;
  plainFetch: typeof fetch;
}): UncageClient {
  return createUncageClient({
    baseUrl: hubBaseUrl(o.siteUrl),
    fetch: routedFetch(o.streamFetch, o.plainFetch),
    headers: async () => bearerHeaders(await o.getToken()),
  });
}

/** SecureStore has no key enumeration. Keep an index of draft keys so sign-out can delete them. */
export function secureStoreStorage(store: KeyValueStore, userId: string): StorageAdapter {
  const accountPrefix = `uncage:user:${encodeURIComponent(userId)}:`;
  const logicalKey = (k: string) => k.startsWith(accountPrefix) ? `uncage:${k.slice(accountPrefix.length)}` : k;
  const encodeKey = (k: string) => encodeURIComponent(k).replace(/[!'()*~_]/g, (c) => `%${c.charCodeAt(0).toString(16)}`).replaceAll('%', '_');
  const prefix = `uncage.v2.${encodeKey(userId)}.`;
  const key = (k: string) => `${prefix}value.${encodeKey(k)}`;
  const oldKey = (k: string) => `uncage.${safeKey(userId)}.${safeKey(k)}`;
  const index = `${prefix}index`;
  const skipLegacy = `${prefix}signed-out`;
  let queue = Promise.resolve();
  let signedOut = false;

  function inOrder<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
    const next = queue.then(fn).catch(() => fallback);
    queue = next.then(() => undefined);
    return next;
  }

  async function keys(): Promise<string[]> {
    const raw = await store.getItemAsync(index);
    if (!raw) return [];
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((k): k is string => typeof k === 'string') : [];
  }

  async function save(k: string, value: string): Promise<void> {
    const known = await keys();
    if (value) {
      if (!known.includes(k)) await store.setItemAsync(index, JSON.stringify([...known, k]));
      await store.setItemAsync(key(k), value);
    } else {
      await store.deleteItemAsync(key(k));
      if (known.includes(k)) await store.setItemAsync(index, JSON.stringify(known.filter((entry) => entry !== k)));
    }
    await store.deleteItemAsync(oldKey(k));
  }

  return {
    get: (raw) => inOrder(async () => {
      if (signedOut) return null;
      const k = logicalKey(raw);
      const value = await store.getItemAsync(key(k));
      if (value !== null || await store.getItemAsync(skipLegacy)) return value;
      const old = await store.getItemAsync(oldKey(k));
      if (old !== null) await save(k, old);
      return old;
    }, null),
    set: (raw, value) => inOrder(async () => {
      if (!signedOut) await save(logicalKey(raw), value);
    }, undefined),
    clear: (raw) => {
      const match = logicalKey(raw);
      if (match === 'uncage:') signedOut = true;
      return inOrder(async () => {
        const known = await keys();
        if (match === 'uncage:') {
          // Pre-index drafts cannot be enumerated. Never reopen any of them after sign-out.
          await store.setItemAsync(skipLegacy, '1');
          await store.deleteItemAsync(oldKey('uncage:lastSession'));
        }
        for (const k of known.filter((entry) => entry.startsWith(match))) {
          await store.deleteItemAsync(key(k));
          await store.deleteItemAsync(oldKey(k));
        }
        await store.setItemAsync(index, JSON.stringify(known.filter((entry) => !entry.startsWith(match))));
      }, undefined);
    },
  };
}

/** The store's adapters in the app: AppState visibility, SecureStore per user, picked files as `{ uri, name, type }`. */
export function appAdapters(o: { appState: AppStateLike; store: KeyValueStore; userId: string }): StoreAdapters {
  return { visibility: appStateVisibility(o.appState), storage: secureStoreStorage(o.store, o.userId), files: nativeFiles() };
}
