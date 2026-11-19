import { createUncageClient } from '@uncage/client';
import { createRoot } from 'react-dom/client';
import { AgentChat } from '../src/index.js';

/** The demo hub's test sign-in: every request carries the harness user header. */
const client = createUncageClient({ baseUrl: '/uncage', headers: async () => ({ 'x-uncage-test-user': 'u1' }) });
const params = new URLSearchParams(location.search);
const theme = (params.get('theme') ?? 'light') as 'light' | 'dark';

createRoot(document.getElementById('root')!).render(
  <AgentChat client={client} theme={theme} starterPrompts={['Summarize this repo', 'Find flaky tests', 'Write a changelog entry', 'Explain the build']} />,
);
