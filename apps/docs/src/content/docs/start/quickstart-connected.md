---
title: Connected Mode quickstart
description: Run the Next.js reference site, pair a computer and mount the Hub in your own app.
---

In Connected Mode, your site runs the Hub and your users run their own coding agents. Start with the Next.js reference app. The [deployment comparison](/docs/start/choose-deployment-mode/) covers Node.js, Vercel and Cloudflare Workers.

## Copy prompt for your coding agent

> Add Uncage 1.0 Connected Mode using the integration of `examples/connected-demo` at https://github.com/ptmafia/uncage. Read https://uncage-dev.vercel.app/docs/skills/uncage/SKILL.md and this quickstart. Use the app’s existing sign-in for `getUser`, mount the Hub and its discovery route, and add signed-in chat and pairing pages. Verify that discovery works, a computer can pair and confirm the grant, and a prompt streams in chat. Report the files changed and which checks ran with a real runtime.

## Before you start

Use Node.js 22.18 or later and pnpm for the reference app. Install the 1.0 CLI on the computer you want to connect and sign in to a supported runtime. [Install on your computer](/docs/start/install-on-your-computer/).

## 1. Install

Run these from the root of the [Uncage repository](https://github.com/ptmafia/uncage). Building the CLI alongside the example lets you use the same version on both sides.

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter='connected-demo...' --filter='@uncage/cli...'
pnpm --filter connected-demo start
```

Open `http://127.0.0.1:3200` and sign in with a demo username. The demo login lets anyone who can reach the site claim any demo username. Use it on loopback for this walkthrough.

## 2. Who is signed in

In your app, pass `getUser(req)` the same authentication logic you use for your site. It returns a stable account `id` and optional display `label`, or `null` for a signed-out request. Render the same account in the pairing flow so the user can tell which account the computer will connect to. The reference app wires this in [its Hub configuration](https://github.com/ptmafia/uncage/blob/main/examples/connected-demo/lib/hub.ts).

## 3. Define a tool

If your chat needs to call your app’s backend, use `defineTool` and pass the tools to `createHub`. Scope requests to the session owner, and confirm actions that need review. Start with [Define site tools](/docs/guides/define-tools/).

## 4. Create the hub

For a long-running Node.js app, use a PGlite store on persistent disk. When the 1.0 candidate is available on npm, install its packages together.

```sh
npm install @uncage/hub@next @uncage/client@next @uncage/react-ui@next @electric-sql/pglite ws
```

This helper puts the Hub and your app on the same HTTP server. Pass your existing authentication callback and app handler to it.

```ts title="server.ts"
import { createServer, type RequestListener } from 'node:http';
import { createHub } from '@uncage/hub';
import { attachWebSocket, pgliteHubStore, toNodeHandler } from '@uncage/hub/node';

export async function createSiteServer(
  publicUrl: string,
  getUser: (req: Request) => Promise<{ id: string; label?: string } | null>,
  app: RequestListener,
) {
  const store = await pgliteHubStore({ dataDir: './.uncage-hub' });
  const hub = createHub({ publicUrl, getUser, store });
  const handler = toNodeHandler(hub);
  const server = createServer((req, res) => handler(req, res, () => app(req, res)));
  const detach = await attachWebSocket(hub, server);
  return { server, hub, store, detach };
}
```

## 5. The custom server

Use the exact origin users open as `publicUrl`, and listen on your app’s port. The handler serves `/.well-known/uncage` for discovery and Hub API routes under `/uncage`. Mount it before body parsers. On shutdown, detach the agent WebSocket, close the HTTP server, then close the Hub and store. The [Next.js custom server](https://github.com/ptmafia/uncage/blob/main/examples/connected-demo/server.ts) shows routing, shutdown and development upgrades.

## 6. The chat page

Create a client on the same origin. Use it in your chat and pairing pages.

```tsx title="chat.tsx"
'use client';

import { createUncageClient } from '@uncage/client';
import { AgentChat, PairPage, type PairParams } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

const client = createUncageClient({ baseUrl: '/uncage' });

export function Chat() {
  return <AgentChat client={client} />;
}

export function Pairing({ params }: { params: PairParams }) {
  return <PairPage client={client} params={params} />;
}
```

Give the chat container a height so its conversation and composer can lay out. Render the chat behind your own sign-in.

## 7. The approval page

Serve the pairing component at `/uncage/pair` behind sign-in. Pass `challenge`, `callback` and `state` from the URL as `params`, and keep the complete pairing URL through sign-in. Set `Content-Security-Policy: frame-ancestors 'none'` on that page. On approval, `<PairPage>` calls the Hub and follows the returned loopback redirect. See the [Next.js pairing page](https://github.com/ptmafia/uncage/blob/main/examples/connected-demo/app/uncage/pair/page.tsx) and [pairing UI reference](/docs/reference/pairing-ui/).

## 8. Run the website

When starting your own app, open the chat page and sign in. Fetch `/.well-known/uncage` on the same origin and verify that it advertises the correct Hub and pairing URLs.

## 9. Connect your computer (the user’s side)

Run the CLI on the computer that will run the coding agent. Use the site origin from step 1, or replace it with the origin of your own app.

```sh
uncage connect http://127.0.0.1:3200
uncage agent
```

For a source build, replace `uncage` with `node packages/cli/dist/bin.js` when running from the repository root. Approve pairing in the browser and review the capability grant on the computer before starting the agent. If the background service is already running, use that agent. For headless pairing, issue a short-lived ticket from the demo’s **Computers** page. [Pairing](/docs/concepts/pairing/).

## 10. Send a task

Return to chat, select the connected computer and an available runtime, then send “List the files in this workspace.” Watch the reply stream. Reload the chat to check history. The **Computers** page shows runtime availability and lets you disconnect a machine.

## Next

- [Define site tools](/docs/guides/define-tools/) to let the runtime call your app’s backend.
- [Deploy on Node.js](/docs/deploy/node/), [Vercel](/docs/deploy/vercel/) or [Cloudflare Workers](/docs/deploy/cloudflare-workers/).
- [Try the smaller Node.js and React reference app](/docs/start/quickstart-web-chat/).
