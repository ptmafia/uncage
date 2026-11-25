import { createUncageClient } from '@uncage/client';
import { AgentChat } from '@uncage/react-ui';
import type { JSX } from 'react';

/**
 * The page `uncage serve` opens: the default Uncage chat (the same `<AgentChat>` examples/web-chat
 * uses) over the local hub on this origin. The sign-in cookie `GET /login?token=` set signs every
 * call; this computer is already connected, so the chat starts on it.
 */
const client = createUncageClient({ baseUrl: '/uncage' });

export function App(): JSX.Element {
  return (
    <div className="ul-shell">
      <header className="ul-bar">
        <span className="ul-brand">Uncage</span>
        <span className="ul-mode">Local Mode · this computer only</span>
      </header>
      <main className="ul-main">
        <AgentChat client={client} starterPrompts={['Summarize this folder', 'List the files here', 'Write a README']} />
      </main>
    </div>
  );
}
