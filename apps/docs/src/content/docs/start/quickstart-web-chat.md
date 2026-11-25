---
title: "Quickstart: a chat site in 10 minutes (1.0)"
description: "Run examples/web-chat, the Uncage 1.0 reference site: a hub, the chat UI, the pair page and the computer list on one Node origin, then connect your computer and send a prompt."
---

> This page describes Uncage **1.0** (`1.0.0-next`). The 0.x quickstarts remain in the sidebar until the rebuild lands.

[`examples/web-chat`](https://github.com/ptmafia/uncage/tree/design/1.0/examples/web-chat) is the smallest complete 1.0 site: one Node process serves the hub (`@uncage/hub`, embedded Postgres) and a Vite + React UI built from `@uncage/react-ui`. It is also the app the browser end-to-end tests drive, with a real Claude Code.

## Run it

```sh
pnpm install && pnpm build          # the workspace packages
pnpm --filter web-chat build        # the UI
pnpm --filter web-chat start        # http://127.0.0.1:3000
```

1. Open `http://127.0.0.1:3000/login?user=ada&label=ada@example.com`. This development sign-in sets a cookie; it is the one thing to replace with your auth.
2. The chat says **Connect your computer**. On the computer that has Claude Code, run `uncage connect http://127.0.0.1:3000`.
3. Its browser opens the pair page: it says **Signed in as ada@example.com** and lists what the site may ask of the computer. Click **Connect this computer**, then confirm the same list in the terminal.
4. Back in the chat the computer appears. Pick Claude Code, type a prompt, approve what it asks for.

For a computer with no browser, open **Computers** and use **Connect a headless computer**. See [Pairing screens](/docs/reference/pairing-ui/).

## What you copy into your own site

```ts
import { createHub } from '@uncage/hub';
import { pgliteHubStore, toNodeHandler } from '@uncage/hub/node';
import type { CapabilityManifest } from '@uncage/protocol';

// What this site may ask of a connected computer. The user sees and confirms it on the computer.
const capabilities: CapabilityManifest = {
  version: 1,
  files: 'workspace',
  network: { allow: [] },
  shell: 'workspace',
  tools: [],
  skills: [],
  maxPermission: 'write',
};

const hub = createHub({
  publicUrl: 'https://app.example.com',
  store: await pgliteHubStore({ dataDir: './.uncage-hub' }),
  getUser: async (req) => {
    const user = await sessionUser(req); // your auth
    return user ? { id: user.id, label: user.email } : null;
  },
  capabilities,
});

export const handler = toNodeHandler(hub); // mount at /uncage and /.well-known/uncage

declare function sessionUser(req: Request): Promise<{ id: string; email: string } | null>;
```

```tsx
import { createUncageClient } from '@uncage/client';
import { AgentChat } from '@uncage/react-ui';

const client = createUncageClient({ baseUrl: '/uncage' }); // the browser's cookie signs every call

export const Chat = () => <AgentChat client={client} />;
```

Add the pair page and the computer list from [Pairing screens](/docs/reference/pairing-ui/), and `attachWebSocket(hub, server)` from `@uncage/hub/node` on a Node server for the agent's WebSocket transport (the agent falls back to HTTP without it). Serverless hosts run the same `hub.handle`; see [Deploy](/docs/deploy/node/).

## Next

- [Browser client](/docs/reference/client/) and [React hooks](/docs/reference/react/) for your own UI, [Chat UI](/docs/reference/react-ui/) for the ready-made one.
- [Attachments and large-output files](/docs/reference/attachments/), [Push notifications and app tokens](/docs/reference/push-and-app-tokens/).
- [Trust model](/docs/concepts/trust-model/): what the computer enforces whatever your site says.
