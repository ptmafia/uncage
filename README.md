# Uncage

[![CI](https://github.com/ptmafia/uncage/actions/workflows/ci.yml/badge.svg)](https://github.com/ptmafia/uncage/actions/workflows/ci.yml)

Uncage lets people use the coding agents on their own computers through your website. Your site
stores conversations and approvals in the Hub. Each user's agent connects outbound to the Hub and
runs under the permissions they accept on their computer.

The 1.0 CLI supports two entry points:

- **Local Mode.** Run `uncage serve --workspace /path/to/project` to open a local chat with an
  embedded Hub and a one-time sign-in link.
- **Connected Mode.** Run `uncage connect https://your.site` and approve pairing in the browser.
  Start the agent with `uncage agent` or install its per-user background service with
  `uncage service install`.

Use the [CLI reference](packages/cli/README.md) for pairing, grants and runtime configuration. See
the [compatibility matrix](docs/compatibility.md#uncage-10-candidate) for what has been tested. 1.0 requires a fresh
installation and re-pairing of sites from 0.x.

<!-- claim:connected-v1-fake --> The 1.0 Connected Mode browser flow was verified against a fake runtime. <!-- /claim -->

## Try the 1.0 examples

From this repository, with Node.js 22.18+ and pnpm:

```sh
pnpm install --frozen-lockfile
pnpm build
node packages/cli/dist/bin.js serve --workspace /path/to/project
```

Install and sign in to a supported runtime on the computer first. To try a separate website, start
the [Connected Mode demo](examples/connected-demo) with `pnpm --filter connected-demo start`. Sign in
at its local URL and connect with the CLI from a second terminal.

## Add it to your website

```sh
npm i @uncage/hub@next @uncage/client@next @uncage/react-ui@next zod express @electric-sql/pglite ws
```

In Node, mount the Hub alongside your app. Supply your own sign-in through `getUser`. The complete example lives in [web-chat](examples/web-chat).

```ts
// server.ts — mount the hub in your Node server (Express here; Fastify, Hono, Next.js custom servers work too)
import { createServer } from 'node:http';
import { createHub, defineTool } from '@uncage/hub';
import { attachWebSocket, pgliteHubStore, toNodeHandler } from '@uncage/hub/node';
import express from 'express';
import { z } from 'zod';
import { getSessionUser } from './auth.ts'; // your sign-in: (req: Request) => Promise<{ id: string } | null>

const notes = new Map<string, Array<{ title: string; text: string }>>(); // stand-in for your database

const saveNote = defineTool({
  name: 'save_note',
  description: 'Save a note to the signed-in user’s notes on the website.',
  input: z.object({ title: z.string(), text: z.string() }),
  // Runs in your backend, as the signed-in user.
  handler: async ({ title, text }, ctx) => {
    notes.set(ctx.user.id, [...(notes.get(ctx.user.id) ?? []), { title, text }]);
    return { saved: title };
  },
});

const hub = await createHub({
  publicUrl: 'https://your.site',
  getUser: getSessionUser,
  store: await pgliteHubStore({ dataDir: './.uncage-hub' }), // embedded Postgres in a folder
  tools: [saveNote],
});
const app = express();
app.use(toNodeHandler(hub)); // before body parsers
const server = createServer(app);
attachWebSocket(hub, server); // computers connect here (WebSocket)
server.listen(3000);
```

```tsx
// a page on the same origin
import { createUncageClient } from '@uncage/client';
import { AgentChat } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

const client = createUncageClient({ baseUrl: '/uncage' });

export default function Page() {
  return <AgentChat client={client} />;
}
```

Use `<PairPage>` at the Hub's `/uncage/pair` page for signed-in browser pairing, and
`<ConnectHeadless>` for short-lived connection tickets. See the [reference app](examples/web-chat).

## Documentation

- [CLI and Local Mode](packages/cli/README.md)
- [Hub API, deployment and storage](packages/hub/README.md)
- [Node and Next.js example](examples/connected-demo) and [Cloudflare Workers example](examples/connected-cloudflare)
- [1.0 system design](docs/superpowers/specs/2026-11-16-uncage-1.0-system-design.md) and [compatibility](docs/compatibility.md)

## Packages

| Package | What it is |
| --- | --- |
| [`@uncage/hub`](packages/hub) | Connected Mode hub for your website: a Fetch handler for any platform, Node parts in `@uncage/hub/node` |
| [`@uncage/agent`](packages/agent) | The daemon on the user’s computer (run by `uncage agent`) |
| [`@uncage/cli`](packages/cli) | Pairing, agent management and Local Mode |
| [`@uncage/react-ui`](packages/react-ui) | `<AgentChat>`, `<PairPage>`, `<ConnectHeadless>`, `<MachineList>` |
| [`@uncage/react`](packages/react) | Headless store and hooks |
| [`@uncage/client`](packages/client) | Browser transport with resumable SSE |
| [`@uncage/protocol`](packages/protocol) | Wire types, Zod schemas, error catalog |
| [`@uncage/runtime-claude`](packages/runtime-claude) | Claude Code adapter (Claude Agent SDK) |
| [`@uncage/runtime-codex`](packages/runtime-codex) | Codex adapter (app-server JSON-RPC) |
| [`@uncage/runtime-acp`](packages/runtime-acp) | Any Agent Client Protocol agent over stdio (Gemini CLI, OpenCode, Claude Code’s ACP adapter, …) |
| [`@uncage/testkit`](packages/testkit) | Fake runtime adapter and adapter contract tests (private) |

## Development

```sh
pnpm install
pnpm build && pnpm typecheck && pnpm lint && pnpm test
pnpm --filter @uncage/e2e exec playwright install chromium
pnpm e2e                        # Playwright against a fake runtime
UNCAGE_LIVE=1 pnpm e2e:live      # against REAL Claude Code (uses a little Claude usage)
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for CI, releases and the help site. MIT licensed.
