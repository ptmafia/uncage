import { createUncageClient } from '@uncage/client';
import { createRoot } from 'react-dom/client';
import type { JSX } from 'react';
import { AgentChat, ConnectHeadless, MachineList, PairPage } from '../src/index.js';

const params = new URLSearchParams(location.search);
const user = params.get('user') ?? 'u1';
/** The demo hub's test sign-in: every request carries the harness user header. */
const client = createUncageClient({ baseUrl: '/uncage', headers: async () => ({ 'x-uncage-test-user': user }) });
const theme = (params.get('theme') ?? 'light') as 'light' | 'dark';

/** A site page around a standalone component (the chat fills the window on its own). */
const Page = ({ children }: { children: JSX.Element }) => (
  <div className="uc-root" data-theme={theme} style={{ minHeight: '100%', padding: '48px 16px' }}>
    <div style={{ maxWidth: 640, margin: '0 auto' }}>{children}</div>
  </div>
);

function App(): JSX.Element {
  const path = location.pathname;
  if (path === '/uncage/pair') {
    return <PairPage client={client} theme={theme} params={Object.fromEntries(params)} switchAccountHref="/?signout" />;
  }
  const disconnect = /^\/uncage\/machines\/([^/]+)\/disconnect$/.exec(path)?.[1];
  if (path === '/machines' || disconnect) {
    const highlight = disconnect ? decodeURIComponent(disconnect) : (params.get('disconnect') ?? undefined);
    return (
      <Page>
        <MachineList client={client} {...(highlight ? { highlight } : {})} />
      </Page>
    );
  }
  if (path === '/headless') {
    return (
      <Page>
        <ConnectHeadless client={client} />
      </Page>
    );
  }
  return <AgentChat client={client} theme={theme} starterPrompts={['Summarize this repo', 'Find flaky tests', 'Write a changelog entry', 'Explain the build']} />;
}

createRoot(document.getElementById('root')!).render(<App />);
