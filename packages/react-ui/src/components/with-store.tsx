import type { UncageClient } from '@uncage/client';
import { UncageProvider, UncageStoreContext, type StoreAdapters } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';
import { useContext, useState, type JSX } from 'react';

const clientKeys = new WeakMap<UncageClient, number>();
let nextClientKey = 0;
/** A stable key per client object, so a new `client` prop gets a new store (the old one is disposed). */
const keyOf = (c: UncageClient): number => {
  let k = clientKeys.get(c);
  if (k === undefined) clientKeys.set(c, (k = ++nextClientKey));
  return k;
};

/**
 * `client` given: a store of the component's own (web adapters unless `adapters` is given), made
 * again when `client` changes; else the surrounding `<UncageProvider>`'s. `name` is used in the error
 * when there is neither.
 */
export function WithStore({ client, adapters, name, children }: { client?: UncageClient; adapters?: StoreAdapters; name: string; children: JSX.Element }): JSX.Element {
  const outer = useContext(UncageStoreContext);
  const [defaultAdapters] = useState(() => adapters ?? webAdapters());
  if (client) {
    return (
      <UncageProvider key={keyOf(client)} client={client} adapters={adapters ?? defaultAdapters}>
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
