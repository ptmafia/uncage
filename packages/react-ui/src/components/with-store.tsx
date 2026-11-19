import type { UncageClient } from '@uncage/client';
import { UncageProvider, UncageStoreContext, type StoreAdapters } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';
import { useContext, useState, type JSX } from 'react';

/**
 * `client` given: a store of the component's own (web adapters unless `adapters` is given); else the
 * surrounding `<UncageProvider>`'s. `name` is used in the error when there is neither.
 */
export function WithStore({ client, adapters, name, children }: { client?: UncageClient; adapters?: StoreAdapters; name: string; children: JSX.Element }): JSX.Element {
  const outer = useContext(UncageStoreContext);
  const [own] = useState(() => (client ? { client, adapters: adapters ?? webAdapters() } : undefined));
  if (own) {
    return (
      <UncageProvider client={own.client} adapters={own.adapters}>
        {children}
      </UncageProvider>
    );
  }
  if (!outer) throw new Error(`<${name}> needs a \`client\` prop or an enclosing <UncageProvider>.`);
  return children;
}

/** The `client` prop, else the surrounding `<UncageProvider>`'s client. */
export function useClientOf(client: UncageClient | undefined, name: string): UncageClient {
  const store = useContext(UncageStoreContext);
  const c = client ?? store?.client;
  if (!c) throw new Error(`<${name}> needs a \`client\` prop or an enclosing <UncageProvider>.`);
  return c;
}
