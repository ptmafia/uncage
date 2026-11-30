---
title: "Customize the chat"
description: "Use the default chat or build your own UI over the same store."
---

Pass a client and platform adapters to `UncageProvider`. Render `AgentChat` for the ready-made chat. A custom interface can read sessions and streaming events with the [React hooks](/docs/reference/react/) and use the same store actions.

See [React UI](/docs/reference/react-ui/) for the component API and [Pairing UI](/docs/reference/pairing-ui/) to add a separate computer page.

```tsx
import { createUncageClient } from '@uncage/client';
import { UncageProvider } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';
import { AgentChat } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

const client = createUncageClient({ baseUrl: '/uncage' });
const adapters = webAdapters();

export function Chat() {
  return (
    <UncageProvider client={client} adapters={adapters}>
      <AgentChat starterPrompts={['Summarize this workspace']} />
    </UncageProvider>
  );
}
```
