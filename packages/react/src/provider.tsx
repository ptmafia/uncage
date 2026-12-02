import { createUncageClient, type UncageClient } from '@uncage/client';
import { useEffect, useState, type JSX, type ReactNode } from 'react';
import type { StoreAdapters } from './adapters.js';
import { UncageStoreContext } from './context.js';
import { createUncageStore, type UncageStore } from './store.js';

export interface UncageProviderProps {
  /** A store you created (and dispose yourself); takes precedence over `client` and `baseUrl`. */
  store?: UncageStore;
  /** A ready client; takes precedence over `baseUrl`. */
  client?: UncageClient;
  /** The hub mount for a default client, e.g. `/uncage`. */
  baseUrl?: string;
  /** Platform adapters: `@uncage/react/web` or `@uncage/react/native`. Read once. */
  adapters?: StoreAdapters;
  /** Stable account ID, used to scope persisted drafts and the last session. Changing it opens a new store. */
  userId?: string;
  children: ReactNode;
}

/**
 * Provides one store to the hooks. Props are read once. A store the provider created is disposed
 * on unmount (and recreated if React remounts it, as StrictMode does).
 */
export function UncageProvider({ store, ...props }: UncageProviderProps): JSX.Element {
  if (store) return <UncageStoreContext.Provider value={store}>{props.children}</UncageStoreContext.Provider>;
  return <OwnedProvider key={props.userId} {...props} />;
}

function OwnedProvider({ client, baseUrl, adapters, userId, children }: Omit<UncageProviderProps, 'store'>): JSX.Element {
  const make = () => {
    if (!client && baseUrl === undefined) throw new Error('UncageProvider needs a store, a client or a baseUrl.');
    return createUncageStore(client ?? createUncageClient({ baseUrl: baseUrl! }), adapters, userId === undefined ? {} : { userId });
  };
  const [owned, setOwned] = useState(make);
  useEffect(() => {
    if (owned.disposed) {
      setOwned(make());
      return undefined;
    }
    return () => owned.dispose();
  }, [owned]);
  return <UncageStoreContext.Provider value={owned}>{children}</UncageStoreContext.Provider>;
}
