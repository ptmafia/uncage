'use client';
import { createUncageClient } from '@uncage/client';
import { UncageProvider } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';
import { AgentChat } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

const client = createUncageClient({ baseUrl: '/uncage' });
const adapters = webAdapters();

export default function Page() {
  return (
    <UncageProvider client={client} adapters={adapters}>
      {/* Offers “Connect your computer” first */}
      <AgentChat starterPrompts={['Build a launch page']} />
    </UncageProvider>
  );
}
