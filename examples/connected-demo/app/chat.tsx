'use client';

import { createUncageClient } from '@uncage/client';
import { UncageProvider, useUncageStore } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';
import { AgentChat, ConnectHeadless, MachineList, PairPage, type PairParams } from '@uncage/react-ui';
import type { ReactNode } from 'react';

const client = createUncageClient({ baseUrl: '/uncage' });
const adapters = webAdapters();

export function DemoClient({ userId, children }: { userId?: string; children: ReactNode }) {
  return <UncageProvider client={client} adapters={adapters} userId={userId}>{children}</UncageProvider>;
}

export function SignOut({ name }: { name: string }) {
  const store = useUncageStore();
  return (
    <form action="/auth/logout" method="post" className="demo-user" onSubmit={(event) => {
      event.preventDefault();
      const form = event.currentTarget;
      void store.actions.clearLocal().then(() => form.submit(), () => form.submit());
    }}>
      <span data-testid="demo-user">{name}</span>
      <button type="submit">Sign out</button>
    </form>
  );
}

export function Chat() {
  return <AgentChat starterPrompts={['Summarize this folder', 'List the files here', 'Write a README']} />;
}

export function Pair({ params, switchAccountHref }: { params: PairParams; switchAccountHref?: string }) {
  return <PairPage params={params} switchAccountHref={switchAccountHref} />;
}

export function Computers({ highlight }: { highlight?: string }) {
  return (
    <div className="uc-root demo-panel">
      <MachineList highlight={highlight} />
      <ConnectHeadless />
    </div>
  );
}
