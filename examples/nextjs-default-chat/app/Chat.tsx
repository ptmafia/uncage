'use client';

import { createUncageClient } from '@uncage/client';
import { AgentChat } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

/** The hub, through this app's proxy route (`app/uncage/[...path]/route.ts`), which adds the token. */
const client = createUncageClient({ baseUrl: '/uncage' });

// <AgentChat> lists your sessions, starts new ones on your computer, streams answers, shows tool steps
// and asks you to approve what the agent wants to do.
export function Chat() {
  return <AgentChat client={client} starterPrompts={['Summarize this folder', 'List the files here', 'Write a README']} />;
}
