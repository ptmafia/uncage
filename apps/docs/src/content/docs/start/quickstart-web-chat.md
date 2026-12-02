---
title: Web chat reference app
description: Run the Uncage 1.0 Node.js and React example and connect a computer.
---

The [`web-chat` example](https://github.com/ptmafia/uncage/tree/main/examples/web-chat) serves a Vite and React UI and a Hub from one Node.js server. The chat, pairing and computer management pages use the same browser client.

## Run it

From a checkout of the repository, with Node.js 22.18 or later and pnpm:

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter='web-chat...' --filter='@uncage/cli...'
pnpm --filter web-chat start
```

Open `http://127.0.0.1:3000/login?user=ada&label=ada@example.com` for the development sign-in. In a second terminal at the repository root run:

```sh
node packages/cli/dist/bin.js connect http://127.0.0.1:3000
node packages/cli/dist/bin.js agent
```

Approve in the browser, confirm the capabilities on this computer, then return to chat. You need a supported runtime installed and signed in before sending a prompt.

## What you copy into your own site

- [`server.ts`](https://github.com/ptmafia/uncage/blob/main/examples/web-chat/server.ts) mounts discovery, the Hub API and agent WebSocket. Replace the development login with your app’s authentication.
- [`src/App.tsx`](https://github.com/ptmafia/uncage/blob/main/examples/web-chat/src/App.tsx) renders `AgentChat`, `PairPage`, `MachineList` and `ConnectHeadless`.
- Follow the [Connected Mode quickstart](/docs/start/quickstart-connected/) for a Next.js reference integration.
