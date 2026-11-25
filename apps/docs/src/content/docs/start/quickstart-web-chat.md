---
title: "Quickstart: a chat site in 10 minutes (1.0)"
description: "Run examples/web-chat, the Uncage 1.0 reference site: a hub, the chat UI, the pair page and the computer list on one Node origin; pair a computer through @uncage/agent (the uncage connect CLI arrives in phase 6) and send a prompt."
---

> This page describes Uncage **1.0** (`1.0.0-next`). The 0.x quickstarts remain in the sidebar until the rebuild lands.

[`examples/web-chat`](https://github.com/ptmafia/uncage/tree/design/1.0/examples/web-chat) is the smallest complete 1.0 site: one Node process serves the hub (`@uncage/hub`, embedded Postgres) and a Vite + React UI built from `@uncage/react-ui`. It is also the app the browser end-to-end tests drive, with a real Claude Code.

## Run it

> **The 1.0 `uncage` CLI is not released yet.** The `uncage connect` command that pairs a computer arrives with it in phase 6 of the rebuild, and the 0.x CLI on npm cannot pair with a 1.0 site. Until then a computer pairs through the `@uncage/agent` library, the way this example's end-to-end suite does.

```sh
pnpm install && pnpm build          # the workspace packages
pnpm --filter web-chat build        # the UI
pnpm --filter web-chat start        # http://127.0.0.1:3000
```

1. Open `http://127.0.0.1:3000/login?user=ada&label=ada@example.com`. This development sign-in sets a cookie; it is the one thing to replace with your auth.
2. The chat says **Connect your computer** and shows `uncage connect http://127.0.0.1:3000`, the command the 1.0 CLI will run on the computer. Today the same flow is two library calls from `@uncage/agent`: `connectLoopback({ url, openBrowser, confirm, … })` opens the pair page and waits for its callback, and `createAgent({ sites: await loadSiteOptions(home, secrets), runtimes, … })` runs the agent. [`e2e/stack.ts`](https://github.com/ptmafia/uncage/blob/design/1.0/examples/web-chat/e2e/stack.ts) (`connectComputer`) is the working example.
3. The pair page says **Signed in as ada@example.com** and lists what the site may ask of the computer. **Connect this computer** finishes the pairing, and the computer confirms the same list (the CLI will ask in the terminal; the library takes a `confirm` callback).
4. Back in the chat the computer appears. Pick its runtime, type a prompt, approve what it asks for.

To see the whole flow run, use the browser suite: it signs in, pairs a fresh agent home through the real loopback page, chats, approves, attaches, cancels and reconnects.

```sh
pnpm --filter web-chat e2e                       # the testkit's fake runtime: runs anywhere
UNCAGE_LIVE=1 pnpm --filter web-chat e2e:live    # the real Claude Code in the OS sandbox
```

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
