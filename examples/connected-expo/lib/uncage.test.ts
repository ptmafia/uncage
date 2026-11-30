import { createUncageStore } from '@uncage/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_KEY,
  appAdapters,
  bearerHeaders,
  clearAuth,
  createAppClient,
  createTokenSource,
  hubBaseUrl,
  isEventStream,
  loadAuth,
  needsRefresh,
  normalizeSiteUrl,
  refreshAuth,
  routedFetch,
  saveAuth,
  secureStoreStorage,
  signIn,
  SiteError,
  type StoredAuth,
} from './uncage';
import { memoryStore } from './test-fixtures';

type FetchFn = (u: RequestInfo | URL, i?: RequestInit) => Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const NOW = Date.parse('2026-11-19T12:00:00Z');
const auth = (over: Partial<StoredAuth> = {}): StoredAuth => ({
  accessToken: 'uat_a1',
  refreshToken: 'urt_r1',
  tokenId: 'tok_1',
  expiresAt: '2026-11-19T12:15:00.000Z',
  user: { id: 'alice', name: 'alice' },
  ...over,
});
const headersOf = (init: RequestInit | undefined): Record<string, string> => (init?.headers ?? {}) as Record<string, string>;

/** A fake React Native `AppState`. */
function fakeAppState(initial = 'active') {
  const listeners = new Set<(s: string) => void>();
  const appState = {
    currentState: initial as string,
    addEventListener: (_t: 'change', l: (s: string) => void) => {
      listeners.add(l);
      return { remove: () => void listeners.delete(l) };
    },
  };
  return {
    appState,
    set(s: string) {
      appState.currentState = s;
      for (const l of [...listeners]) l(s);
    },
  };
}

/** An SSE body that stays open until the request is aborted; `push` sends one event. */
function sseResponse(signal: AbortSignal | null | undefined) {
  const enc = new TextEncoder();
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctrl = c) });
  signal?.addEventListener('abort', () => {
    try {
      ctrl.error(new DOMException('aborted', 'AbortError'));
    } catch {
      // already closed
    }
  });
  return {
    res: new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    push: (seq: number, type: string, payload: unknown) =>
      ctrl.enqueue(enc.encode(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, sessionId: 'ses_1', type, v: 1, at: '2026-11-19T12:00:00.000Z', payload })}\n\n`)),
  };
}

describe('site URL', () => {
  it('normalizes EXPO_PUBLIC_HUB_URL and refuses non-http or credentialed URLs', () => {
    expect(normalizeSiteUrl(' http://192.168.1.20:3200/ ')).toBe('http://192.168.1.20:3200');
    expect(normalizeSiteUrl('https://demo.example.com/app//')).toBe('https://demo.example.com/app');
    expect(normalizeSiteUrl(undefined)).toBeUndefined();
    expect(normalizeSiteUrl('javascript:alert(1)')).toBeUndefined();
    expect(normalizeSiteUrl('https://user:pw@x.example')).toBeUndefined();
    expect(normalizeSiteUrl('not a url')).toBeUndefined();
    expect(hubBaseUrl('https://demo.example.com')).toBe('https://demo.example.com/uncage');
  });
});

describe('client created with bearer headers', () => {
  it('sends the current access token on requests and event streams; only streams use the streaming fetch', async () => {
    let token: string | undefined = 'first';
    const plain = vi.fn<FetchFn>(async () => json({ sessions: [] }));
    const stream = vi.fn<FetchFn>(async () => new Response(new ReadableStream({ start: (c) => c.close() }), { headers: { 'content-type': 'text/event-stream' } }));
    const client = createAppClient({
      siteUrl: 'http://192.168.1.20:3200',
      getToken: async () => token,
      streamFetch: stream as unknown as typeof fetch,
      plainFetch: plain as unknown as typeof fetch,
    });

    await client.listSessions();
    expect(String(plain.mock.calls[0]![0])).toBe('http://192.168.1.20:3200/uncage/api/sessions');
    expect(new Headers(plain.mock.calls[0]![1]!.headers).get('authorization')).toBe('Bearer first');

    token = 'renewed';
    await client.listSessions();
    expect(new Headers(plain.mock.calls[1]![1]!.headers).get('authorization')).toBe('Bearer renewed');

    const sub = client.subscribe('ses_1', { onEvent: () => undefined }, { after: 0 });
    await vi.waitFor(() => expect(stream).toHaveBeenCalled());
    const [url, init] = stream.mock.calls[0]!;
    expect(String(url)).toContain('/uncage/api/sessions/ses_1/events');
    expect(new Headers(init!.headers).get('authorization')).toBe('Bearer renewed');
    sub.close();
  });

  it('routedFetch sends only text/event-stream requests to the streaming fetch', async () => {
    const stream = vi.fn(async () => new Response('s'));
    const plain = vi.fn(async () => new Response('p'));
    const f = routedFetch(stream as unknown as typeof fetch, plain as unknown as typeof fetch);
    await f('u', { headers: { Accept: 'text/event-stream' } });
    await f('u', { headers: new Headers({ accept: 'text/event-stream' }) });
    await f('u', { headers: [['accept', 'application/json']] });
    await f('u');
    expect(stream).toHaveBeenCalledTimes(2);
    expect(plain).toHaveBeenCalledTimes(2);
    expect(isEventStream({ headers: { accept: 'application/json' } })).toBe(false);
    expect(bearerHeaders('')).toEqual({});
  });
});

describe('store wiring', () => {
  afterEach(() => vi.useRealTimers());

  it('AppState background pauses the stream; foreground resumes from the cursor', async () => {
    const calls: Array<{ url: string; push: ReturnType<typeof sseResponse>['push']; signal: AbortSignal }> = [];
    const stream = vi.fn<FetchFn>(async (u, init) => {
      const s = sseResponse(init?.signal);
      calls.push({ url: String(u), push: s.push, signal: init!.signal! });
      return s.res;
    });
    const plain = vi.fn<FetchFn>(async () => json({ sessions: [] }));
    const client = createAppClient({ siteUrl: 'https://s.example', getToken: () => 'tok', streamFetch: stream as unknown as typeof fetch, plainFetch: plain as unknown as typeof fetch });
    const app = fakeAppState('active');
    const store = createUncageStore(client, appAdapters({ appState: app.appState, store: memoryStore(), userId: 'alice' }));

    const stop = store.actions.watchSession('ses_1');
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.push(1, 'run.queued', { runId: 'run_1', prompt: 'hi' });
    await vi.waitFor(() => expect(store.getState().live.ses_1?.cursor).toBe(1));
    expect(store.getState().live.ses_1?.connection).toBe('live');

    // iOS `inactive` (Control Center) keeps the stream.
    app.set('inactive');
    expect(store.getState().visible).toBe(true);
    expect(calls[0]!.signal.aborted).toBe(false);

    app.set('background');
    expect(store.getState().visible).toBe(false);
    await vi.waitFor(() => expect(store.getState().live.ses_1?.connection).toBe('paused'));
    expect(calls[0]!.signal.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toHaveLength(1); // no reconnect while in the background

    app.set('active');
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.url).toContain('after=1');
    stop();
    store.dispose();
  });

  it('restores an account draft across stores and clears it on sign-out without touching another account', async () => {
    const app = fakeAppState();
    const kv = memoryStore({ 'uncage.alice.uncage_lastSession': 'ses_legacy', 'uncage.alice.uncage_draft_ses_old': 'old draft' });
    const fetch = vi.fn<FetchFn>(async () => new Response('{}'));
    const client = createAppClient({ siteUrl: 'https://s.example', getToken: async () => 'uat', streamFetch: fetch as unknown as typeof globalThis.fetch, plainFetch: fetch as unknown as typeof globalThis.fetch });
    const open = (userId: string) => createUncageStore(client, appAdapters({ appState: app.appState, store: kv, userId }), { userId });
    const alice = open('alice');
    const bob = open('bob');
    await alice.ready;
    expect(alice.getState().currentSessionId).toBe('ses_legacy');
    alice.actions.setDraft('ses_current', 'private draft');
    bob.actions.setDraft('ses_current', 'another draft');
    await Promise.all([alice.flushDrafts(), bob.flushDrafts()]);
    alice.dispose();
    const restarted = open('alice');
    await restarted.ready;
    restarted.actions.loadDraft('ses_current');
    await vi.waitFor(() => expect(restarted.getState().composers.ses_current?.draft).toBe('private draft'));
    await restarted.actions.clearLocal();
    restarted.dispose();
    const after = open('alice');
    await after.ready;
    expect(after.getState().currentSessionId).toBeUndefined();
    const reloaded = secureStoreStorage(kv, 'alice');
    expect(await reloaded.get('uncage:user:alice:draft:ses_current')).toBeNull();
    expect(await reloaded.get('uncage:user:alice:draft:ses_old')).toBeNull();
    expect(await secureStoreStorage(kv, 'bob').get('uncage:user:bob:draft:ses_current')).toBe('another draft');
    after.dispose();
    bob.dispose();
  });

  it('keeps the last session and drafts in SecureStore, namespaced per user with valid keys', async () => {
    const kv = memoryStore();
    const alice = secureStoreStorage(kv, 'alice@example.com');
    const bob = secureStoreStorage(kv, 'bob');
    await alice.set('uncage:lastSession', 'ses_1');
    await alice.set('uncage:draft:ses_1', 'half a thought');
    expect(await alice.get('uncage:lastSession')).toBe('ses_1');
    expect(await bob.get('uncage:lastSession')).toBeNull();
    for (const k of kv.data.keys()) expect(k).toMatch(/^[A-Za-z0-9._-]+$/);
    await alice.set('uncage:draft:ses_1', '');
    expect(await alice.get('uncage:draft:ses_1')).toBeNull();
    const broken = secureStoreStorage({ ...kv, getItemAsync: () => Promise.reject(new Error('locked')) }, 'a');
    expect(await broken.get('x')).toBeNull();
  });
});

describe('sign-in persistence (SecureStore)', () => {
  it('saves, loads and clears the app token pair; drops corrupt entries', async () => {
    const store = memoryStore();
    expect(await loadAuth(store)).toBeUndefined();
    await saveAuth(store, auth());
    expect(await loadAuth(store)).toEqual(auth());
    await clearAuth(store);
    expect(store.data.has(AUTH_KEY)).toBe(false);

    const corrupt = memoryStore({ [AUTH_KEY]: '{not json' });
    expect(await loadAuth(corrupt)).toBeUndefined();
    expect(corrupt.data.has(AUTH_KEY)).toBe(false);
    const old04 = memoryStore({ [AUTH_KEY]: JSON.stringify({ token: 'uat1.x', user: { id: 'a', name: 'a' } }) });
    expect(await loadAuth(old04)).toBeUndefined();
    const locked = { ...memoryStore(), getItemAsync: async () => Promise.reject(new Error('locked')) };
    expect(await loadAuth(locked)).toBeUndefined();
  });

  it('refreshes within a minute of expiry', () => {
    expect(needsRefresh(auth(), NOW)).toBe(false);
    expect(needsRefresh(auth({ expiresAt: '2026-11-19T12:00:30Z' }), NOW)).toBe(true);
    expect(needsRefresh(auth({ expiresAt: 'garbage' }), NOW)).toBe(true);
  });
});

describe('site app-token routes', () => {
  it('signs in with POST /api/app/sign-in { username }', async () => {
    const f = vi.fn<FetchFn>(async () => json({ accessToken: 'a', refreshToken: 'r', tokenId: 't', expiresAt: '2026-11-19T12:15:00Z', user: { id: 'bob', name: 'bob' } }));
    const got = await signIn('http://h:3200', f as unknown as typeof fetch, 'bob', 'Pixel 9');
    expect(got).toEqual({ accessToken: 'a', refreshToken: 'r', tokenId: 't', expiresAt: '2026-11-19T12:15:00Z', user: { id: 'bob', name: 'bob' } });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('http://h:3200/api/app/sign-in');
    expect(init!.method).toBe('POST');
    expect(JSON.parse(String(init!.body))).toEqual({ username: 'bob', device: 'Pixel 9' });
    expect(headersOf(init).authorization).toBeUndefined();
  });

  it('refreshes with POST /api/app/token/refresh { refreshToken }; the user carries over', async () => {
    const f = vi.fn<FetchFn>(async () => json({ accessToken: 'a2', refreshToken: 'r2', tokenId: 'tok_1', expiresAt: '2026-11-19T12:30:00Z' }));
    const next = await refreshAuth('http://h', f as unknown as typeof fetch, auth());
    expect(next).toMatchObject({ accessToken: 'a2', refreshToken: 'r2', user: { id: 'alice' } });
    expect(f.mock.calls[0]![0]).toBe('http://h/api/app/token/refresh');
    expect(JSON.parse(String(f.mock.calls[0]![1]!.body))).toEqual({ refreshToken: 'urt_r1' });
  });

  it('surfaces the site error message and status, and network failures', async () => {
    const refuse = async () => json({ error: { code: 'unauthorized', message: 'Sign in again.' } }, 401);
    await expect(refreshAuth('http://h', refuse as unknown as typeof fetch, auth())).rejects.toMatchObject({ status: 401, code: 'unauthorized', message: 'Sign in again.' });
    const down = async () => Promise.reject(new TypeError('Network request failed'));
    const err = await signIn('http://h', down as unknown as typeof fetch, 'a').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SiteError);
    expect((err as SiteError).code).toBe('network_error');
    await expect(signIn('http://h', (async () => json({ ok: true })) as unknown as typeof fetch, 'a')).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('token source', () => {
  it('refreshes once for concurrent callers, saves the new pair, then serves it', async () => {
    const kv = memoryStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = vi.fn<FetchFn>(async () => {
      await gate;
      return json({ accessToken: 'a2', refreshToken: 'r2', tokenId: 'tok_1', expiresAt: '2026-11-19T12:30:00.000Z' });
    });
    const tokens = createTokenSource({ siteUrl: 'http://h', fetch: f as unknown as typeof fetch, store: kv, initial: auth({ expiresAt: '2026-11-19T12:00:10Z' }), now: () => NOW });
    const both = Promise.all([tokens.accessToken(), tokens.accessToken()]);
    release();
    expect(await both).toEqual(['a2', 'a2']);
    expect(f).toHaveBeenCalledTimes(1);
    expect(JSON.parse(kv.data.get(AUTH_KEY)!).refreshToken).toBe('r2');
    expect(await tokens.accessToken()).toBe('a2');
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('a refused refresh signs out; a network failure keeps the pair', async () => {
    const kv = memoryStore({ [AUTH_KEY]: JSON.stringify(auth()) });
    const onSignedOut = vi.fn();
    const expiring = auth({ expiresAt: '2026-11-19T12:00:10Z' });
    const refused = createTokenSource({ siteUrl: 'http://h', fetch: (async () => json({ code: 'unauthorized', message: 'no' }, 401)) as unknown as typeof fetch, store: kv, initial: expiring, onSignedOut, now: () => NOW });
    expect(await refused.accessToken()).toBeUndefined();
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(kv.data.has(AUTH_KEY)).toBe(false);

    const offline = createTokenSource({ siteUrl: 'http://h', fetch: (async () => Promise.reject(new TypeError('offline'))) as unknown as typeof fetch, store: kv, initial: expiring, now: () => NOW });
    expect(await offline.accessToken()).toBe('uat_a1');
  });
});
