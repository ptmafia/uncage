/**
 * Wires lib/uncage.ts and lib/push.ts to the real platform: SecureStore, `expo/fetch`, the global
 * fetch, AppState, expo-notifications. `AuthProvider` holds the sign-in (the app token pair), the
 * hub client and the store adapters of the signed-in user.
 */
import type { StoreAdapters, UncageClient } from '@uncage/react';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import * as Device from 'expo-device';
import { fetch as expoFetch } from 'expo/fetch';
import * as SecureStore from 'expo-secure-store';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type JSX, type ReactNode } from 'react';
import { AppState, Platform } from 'react-native';
import { ensurePushRegistered, signOutDevice, type PushRegistration } from './push';
import {
  appAdapters,
  createAppClient,
  createTokenSource,
  loadAuth,
  normalizeSiteUrl,
  saveAuth,
  signIn as siteSignIn,
  type KeyValueStore,
  type StoredAuth,
  type TokenSource,
} from './uncage';

/** `EXPO_PUBLIC_*` variables are inlined into the bundle at build time (set when starting Expo). */
export const SITE_URL = normalizeSiteUrl(process.env.EXPO_PUBLIC_HUB_URL);

export const secureStore: KeyValueStore = {
  getItemAsync: (k) => SecureStore.getItemAsync(k),
  setItemAsync: (k, v) => SecureStore.setItemAsync(k, v),
  deleteItemAsync: (k) => SecureStore.deleteItemAsync(k),
};

// The global fetch (uploads, JSON): expo/fetch in SDK 58+ (React Native's fetch with
// EXPO_PUBLIC_USE_RN_FETCH=1). The event stream always uses expo/fetch explicitly, which is typed
// slightly differently from the DOM's fetch but has the same call shape.
const plainFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
const streamFetch = expoFetch as unknown as typeof fetch;

export const isExpoGo = Constants.executionEnvironment === ExecutionEnvironment.StoreClient;

const projectId = (): string | undefined => {
  const extra = Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined;
  return extra?.eas?.projectId || Constants.easConfig?.projectId || undefined;
};

/** The signed-in user's hub link: one per device login. */
interface Signed {
  auth: StoredAuth;
  tokens: TokenSource;
  client: UncageClient;
  adapters: StoreAdapters;
}

interface AuthContextValue {
  siteUrl: string | undefined;
  loading: boolean;
  signed?: Signed;
  push?: PushRegistration;
  signIn(username: string): Promise<void>;
  signOut(clearLocal?: () => Promise<void>): Promise<void>;
  /** A current access token (for image requests with headers). */
  accessToken(): Promise<string | undefined>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const v = useContext(AuthContext);
  if (!v) throw new Error('useAuth must be used inside <AuthProvider>.');
  return v;
}

export function AuthProvider({ children }: { children: ReactNode }): JSX.Element {
  const [loading, setLoading] = useState(true);
  const [auth, setAuth] = useState<StoredAuth | undefined>();
  const [push, setPush] = useState<PushRegistration | undefined>();

  useEffect(() => {
    let cancelled = false;
    void loadAuth(secureStore).then((saved) => {
      if (cancelled) return;
      setAuth(saved);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // One token source, client and store per device login (tokenId): a refresh keeps them.
  const tokenId = auth?.tokenId;
  const signed = useMemo<Signed | undefined>(() => {
    if (!auth || !SITE_URL) return undefined;
    const adapters = appAdapters({ appState: AppState, store: secureStore, userId: auth.user.id });
    const tokens = createTokenSource({
      siteUrl: SITE_URL,
      fetch: plainFetch,
      store: secureStore,
      initial: auth,
      onSignedOut: () => {
        const clear = adapters.storage?.clear?.('uncage:');
        const finish = () => setAuth((current) => current?.tokenId === auth.tokenId ? undefined : current);
        void Promise.resolve(clear).then(finish, finish);
      },
    });
    const client = createAppClient({ siteUrl: SITE_URL, getToken: () => tokens.accessToken(), streamFetch, plainFetch });
    return { auth, tokens, client, adapters };
    // Keyed by the device login on purpose: a token refresh must not make a new client and store.
  }, [tokenId]);

  // Register for push once per device login (development builds on a real device only).
  useEffect(() => {
    if (!signed || !SITE_URL) return;
    let cancelled = false;
    setPush(undefined);
    const env = { isDevice: Device.isDevice, isExpoGo, platform: Platform.OS, projectId: projectId() };
    void (async () => {
      const result = env.isExpoGo
        ? ({ status: 'unsupported', reason: 'expo-go' } as const)
        : await ensurePushRegistered({
            notifications: await import('expo-notifications'),
            env,
            siteUrl: SITE_URL!,
            tokenId: signed.auth.tokenId,
            accessToken: () => signed.tokens.accessToken(),
            fetch: plainFetch,
            store: secureStore,
          });
      if (!cancelled) setPush(result);
    })();
    return () => {
      cancelled = true;
    };
  }, [signed]);

  const signIn = useCallback(async (username: string) => {
    if (!SITE_URL) throw new Error('EXPO_PUBLIC_HUB_URL is not set.');
    const device = [Device.manufacturer, Device.modelName].filter(Boolean).join(' ') || Platform.OS;
    const next = await siteSignIn(SITE_URL, plainFetch, username.trim().toLowerCase(), device);
    await saveAuth(secureStore, next);
    setAuth(next);
  }, []);

  const signOut = useCallback(async (clearLocal?: () => Promise<void>) => {
    if (SITE_URL && signed) {
      await Promise.allSettled([
        clearLocal?.() ?? signed.adapters.storage?.clear?.('uncage:'),
        signOutDevice({ siteUrl: SITE_URL, fetch: plainFetch, store: secureStore, accessToken: () => signed.tokens.accessToken() }),
      ]);
    }
    setPush(undefined);
    setAuth(undefined);
  }, [signed]);

  const accessToken = useCallback(async () => signed?.tokens.accessToken(), [signed]);

  const value = useMemo<AuthContextValue>(
    () => ({
      siteUrl: SITE_URL,
      loading,
      ...(signed ? { signed } : {}),
      ...(push ? { push } : {}),
      signIn,
      signOut,
      accessToken,
    }),
    [loading, signed, push, signIn, signOut, accessToken],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
