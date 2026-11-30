import type { UncageClient } from '@uncage/client';
import { UncageProvider, UncageStoreContext, type StoreAdapters } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';
import { useContext, useState, type JSX } from 'react';

const objectKeys = new WeakMap<object, number>();
let nextKey = 0;
const keyOf = (value: object): number => {
  let k = objectKeys.get(value);
  if (k === undefined) objectKeys.set(value, (k = ++nextKey));
  return k;
};

/**
 * `client` given: a store of the component's own (web adapters unless `adapters` is given), made
 * again when its client or adapters change; else the surrounding `<UncageProvider>`'s. `name` is used in the error
 * when there is neither.
 */
export function WithStore({ client, adapters, userId, name, children }: { client?: UncageClient; adapters?: StoreAdapters; userId?: string; name: string; children: JSX.Element }): JSX.Element {
  const outer = useContext(UncageStoreContext);
  const [defaultAdapters] = useState(webAdapters);
  if (client) {
    const activeAdapters = adapters ?? defaultAdapters;
    return (
      <UncageProvider key={`${keyOf(client)}:${keyOf(activeAdapters)}`} client={client} adapters={activeAdapters} {...(userId !== undefined ? { userId } : {})}>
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
