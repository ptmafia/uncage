import { createUncageClient } from '@uncage/client';
import { AgentChat, ConnectHeadless, MachineList, PairPage } from '@uncage/react-ui';
import { useEffect, useState, type JSX, type ReactNode } from 'react';
import { withSubscriptionLog } from './test-mode';

/** The hub is mounted at `/uncage` on this origin; the browser's cookie signs every call. */
const hubClient = createUncageClient({ baseUrl: '/uncage' });
/** The e2e suite's server marks the page; then the UI also logs what its subscriptions delivered. */
const client = document.querySelector('meta[name="web-chat-test-mode"]') ? withSubscriptionLog(hubClient) : hubClient;

type Me = { id: string; label?: string };

/** The signed-in user (the server's `/me`), for the top bar. */
function useMe(): Me | null {
  const [me, setMe] = useState<Me | null>(null);
  useEffect(() => {
    let live = true;
    void fetch('/me')
      .then((r) => (r.ok ? (r.json() as Promise<Me>) : null))
      .then((m) => live && setMe(m))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return me;
}

function TopBar({ current }: { current: 'chat' | 'machines' }): JSX.Element {
  const me = useMe();
  return (
    <header className="wc-bar">
      <span className="wc-brand">web-chat</span>
      <nav aria-label="Site">
        <a href="/" aria-current={current === 'chat' ? 'page' : undefined}>
          Chat
        </a>
        <a href="/machines" aria-current={current === 'machines' ? 'page' : undefined}>
          Computers
        </a>
      </nav>
      <span className="wc-me">{me ? (me.label ?? me.id) : ''}</span>
      <a href="/logout">Sign out</a>
    </header>
  );
}

const Shell = ({ current, children }: { current: 'chat' | 'machines'; children: ReactNode }) => (
  <div className="wc-shell">
    <TopBar current={current} />
    <main className="wc-main">{children}</main>
  </div>
);

export function App(): JSX.Element {
  const path = location.pathname;
  const params = new URLSearchParams(location.search);

  // `uncage connect <this site>` opens this page in the computer's browser.
  if (path === '/uncage/pair') {
    const back = `${path}${location.search}`;
    const get = (key: string) => params.getAll(key).length === 1 ? params.get(key) : null;
    const pair = { challenge: get('challenge'), callback: get('callback'), state: get('state') };
    return <PairPage client={client} params={pair} switchAccountHref={`/logout?next=${encodeURIComponent(back)}`} />;
  }

  // Settings → Computers; also the target of the hub's "Not you? Disconnect" link.
  const disconnect = /^\/uncage\/machines\/([^/]+)\/disconnect$/.exec(path)?.[1];
  if (path === '/machines' || disconnect) {
    const highlight = disconnect ? decodeURIComponent(disconnect) : (params.get('disconnect') ?? undefined);
    return (
      <Shell current="machines">
        <div className="uc-root wc-page">
          <MachineList client={client} {...(highlight ? { highlight } : {})} />
          <ConnectHeadless client={client} />
        </div>
      </Shell>
    );
  }

  return (
    <Shell current="chat">
      <AgentChat client={client} starterPrompts={['Summarize this folder', 'List the files here', 'Write a README']} />
    </Shell>
  );
}
