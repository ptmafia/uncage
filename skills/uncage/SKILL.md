---
name: uncage
description: Use when adding Uncage 1.0, an agent chat, "connect your computer", or site tools to a website, or running a coding agent in a local project with Uncage.
---

# Integrate Uncage 1.0

Use the [current guides](https://uncage-dev.vercel.app/docs/llms.txt) and keep the CLI, Hub and clients on the 1.0 release line. During the prerelease, use the npm `next` tag when available or build from the same checkout. For a 0.x deployment, follow [Migrate from 0.x](https://uncage-dev.vercel.app/docs/reference/migrate-from-0x.md) and pair again.

## Choose a mode

| Need | Start with |
| --- | --- |
| One person runs a coding agent in a local project | [Local Mode quickstart](https://uncage-dev.vercel.app/docs/start/quickstart-local.md) |
| Your signed-in users connect their own computers | [Connected Mode quickstart](https://uncage-dev.vercel.app/docs/start/quickstart-connected.md) |
| You need to mount the Hub on an existing host | [Deployment comparison](https://uncage-dev.vercel.app/docs/start/choose-deployment-mode.md) |

## Local Mode

Start `uncage serve --workspace /path/to/project --only-local` with a supported runtime installed and signed in. Stop the foreground agent or background service first if one is running. Open the one-time sign-in link and send a prompt in the built-in chat. Press Enter for a new link.

For an app on the same machine, use `--print-token --no-open`. Follow the [Next.js proxy example](https://github.com/ptmafia/uncage/tree/main/examples/nextjs-default-chat). The loopback-bound server validates Host and Origin and forwards `/uncage/*` to the local Hub, adding its bearer token on the server.

## Connected Mode

1. Ask where the app is deployed if its configuration and hosting docs leave that unclear. Use [Node.js](https://uncage-dev.vercel.app/docs/deploy/node.md), [Vercel](https://uncage-dev.vercel.app/docs/deploy/vercel.md), [Cloudflare Workers](https://uncage-dev.vercel.app/docs/deploy/cloudflare-workers.md) or [another Fetch platform](https://uncage-dev.vercel.app/docs/deploy/other-fetch-platforms.md).
2. Set `publicUrl` to the site’s public origin. Wire `getUser(req)` to its existing authentication. Return the stable account `id` and optional display `label`, or `null` when signed out. A single Node process can use persistent PGlite. A shared PostgreSQL store needs a bus such as `bus: 'poll'`, PostgreSQL LISTEN/NOTIFY or Redis.
3. Serve discovery at `/.well-known/uncage` and the Hub under `/uncage`. On Node, mount `toNodeHandler(hub)` before body parsers and attach agent WebSockets with `await attachWebSocket(hub, server)`. On Fetch hosts, forward Hub requests to `hub.handle(req)`, use the host’s background-work hook where available, and schedule `hub.sweep()`.
4. Use one same-origin `createUncageClient({ baseUrl: '/uncage' })` for `<AgentChat client={client} />` and `<PairPage client={client} params={params} />`. The site serves the pairing page behind sign-in, passes through `challenge`, `callback` and `state`, and sets `Content-Security-Policy: frame-ancestors 'none'`. The [Next.js example](https://github.com/ptmafia/uncage/tree/main/examples/connected-demo) shows the signed-in chat and pairing routes. Use `<MachineList>` to inspect or revoke connected computers and `<ConnectHeadless>` to issue a short-lived, single-use ticket.
5. Declare the access the site needs in its [capability manifest](https://uncage-dev.vercel.app/docs/concepts/grants.md). The user approves pairing in the browser and confirms the grant on their computer. Use `defineTool` for [backend tools](https://uncage-dev.vercel.app/docs/guides/define-tools.md), scope each read or write to `ctx.user.id`, and use `requiresConfirmation` for actions that need review. Design handlers for retries after a lease expires.

## Verify

- Run `uncage version`, `uncage doctor --sandbox` and the project’s type checks. For a Connected site check that `GET /.well-known/uncage` advertises the correct Hub and pairing URLs.
- Run `uncage connect <site>`, approve the intended account in the browser, and review and accept the grant locally. Start with `uncage agent` or use an existing background service. On a headless computer use `uncage connect <site> --ticket -` and paste the ticket privately.
- In chat, select the connected computer and a ready runtime. Send a prompt, confirm it streams, and reload to verify history. Exercise any tools and approval prompts you added. If you used a fake runtime or could run only part of the flow, report which checks ran.
