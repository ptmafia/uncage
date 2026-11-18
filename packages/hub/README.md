# @uncage/hub

The Uncage 1.0 hub: the delivery kernel mounted in your website's backend. Users' machines (the
Uncage agent) and your browser UI both talk to it over plain HTTP; the hub keeps the only
authoritative copy of sessions, runs, approvals, tool calls and the logs that connect them.

> 1.0 is in development (`1.0.0-next`). This package does not carry the 0.x API.

## Mount it

The root entry is a Web-standard Fetch handler and runs on any platform (Node, Vercel, Workers).

```ts
import { createHub } from '@uncage/hub';
import { pgliteHubStore } from '@uncage/hub/node';

const store = await pgliteHubStore({ dataDir: './.uncage-hub' }); // single node, embedded Postgres
const hub = createHub({
  publicUrl: 'https://app.example.com',
  getUser: async (req) => sessionUser(req), // your auth: { id } or null
  store,
});

// In any Fetch-style handler: `null` means "not a hub route".
const res = (await hub.handle(request)) ?? new Response('Not found', { status: 404 });
// shutdown: await hub.close(); await store.close();
```

Several nodes share one Postgres through `postgresHubStore({ pool })` (any `pg.Pool`). A shared
store needs a shared wake-up bus: `postgresBus({ pool, listen })` (LISTEN/NOTIFY on a dedicated
connection), or `bus: 'poll'` to rely on polling alone. `createHub` refuses a shared store without
one.

## Node

On a plain Node server (or Express/Connect), `@uncage/hub/node` adapts the hub and adds the agent's
WebSocket transport (`ws` is an optional peer: install it to use `attachWebSocket`).

```ts
import { createServer } from 'node:http';
import { attachWebSocket, toNodeHandler } from '@uncage/hub/node';

const server = createServer(toNodeHandler(hub)); // or app.use(toNodeHandler(hub)) before body parsers
const detach = await attachWebSocket(hub, server); // agents connect to <base>/agent/ws
server.listen(3000);
// shutdown: await detach(); await hub.close();
```

`toNodeHandler(hub, opts?)` returns `(req, res, next?)`. It streams responses chunk by chunk (SSE
flushes per event) and aborts the request's signal when the client disconnects. Only paths outside
`hub.basePath` go to `next()` when given, as Express/Connect middleware (else they answer 404); every
path under `basePath` is the hub's, and one it does not know gets the hub's 404, except the two site
pages the hub leaves to you (`<basePath>/pair`, `<basePath>/machines/:id/disconnect`), which go to
`next()`. `GET /.well-known/uncage` is answered by the hub too. It routes on
`req.originalUrl` when present, so a mount prefix is not a problem. Mount it before body parsers: the
hub reads the raw body itself. If a parser (e.g. `express.json()`) already consumed it, the body is
rebuilt from `req.body` as a fallback (parsed JSON is re-serialized). `opts.logger` (default: the
hub's `logger`) receives unexpected failures (answered 500).

`attachWebSocket(hub, server, opts?)` is async (it loads `ws` lazily and throws a clear error if it
is missing) and resolves to `detach()`, which stops accepting upgrades, closes its sockets with 1001
and waits (up to 2 s) for their channels to end. It upgrades `<basePath>/agent/ws` (override with
`path`), authenticates the machine token before upgrading (a refusal is a plain HTTP response, e.g.
401), pings every 30 s (`heartbeatMs`) and drops a socket that misses two pongs. An upgrade on another
path is left to the server's other `upgrade` listeners; when there is none it is answered 404.
Frames are limited to `MAX_AGENT_FRAME_BYTES`; one channel serves at most 16 requests in flight (a
frame over that is answered 429 `rate_limited`). `opts.logger` (default: the hub's `logger`) receives
unexpected upgrade failures. HTTP agents keep working without it.

Both adapters build the request URL from the Node socket: the scheme is `https` only when the socket
itself is TLS, so behind a TLS-terminating proxy it reads `http`. The hub does not depend on it
(browser origins are checked against `publicUrl`); whether to trust `x-forwarded-proto` is the
site's decision.

`hub.close()` waits (up to 5 s in all) for agent operations already in flight (a reports ingest, a
hello) and then for the site tool calls they started; a hello or reports arriving after that is
answered 503 (the agent retries).

## Delivery model

- **Session event log** (agent → hub → browser): the hub assigns each event's `seq`; browsers read
  `GET <base>/api/sessions/:id/events?after=` as SSE (`Last-Event-ID` resumes) or JSON long-poll.
- **Machine command log** (hub → agent): `GET <base>/agent/commands?after=` (long-poll).
- **Agent reports** (agent → hub): `POST <base>/agent/reports { from, reports }`, each report numbered
  by the agent; the hub applies each once and answers its cursor. A report it cannot apply is
  skipped and counted, never fatal to the batch.
- The bus only carries "log X reached seq N" hints; losing one only delays a reader.

Request and response bodies are exported as Zod schemas and types from `@uncage/protocol`.

## Browser API

`GET /api/machines`, `POST /api/machines/:id/revoke`, `POST|GET /api/sessions`,
`POST /api/sessions/:id/runs`, `POST /api/runs/:id/cancel`, `POST /api/approvals/:id/decision`,
`GET /api/sessions/:id/events`, and the pairing routes below. Every route calls `getUser`. POSTs must
be `content-type: application/json`, and a present `Origin` must be the origin of `publicUrl`.

A run's permission defaults to the lower of `write` and the manifest's `maxPermission`; an explicit
permission above `maxPermission` is refused 403 `grant_denied`. This is a precheck only: the agent
checks every run against the grant its user confirmed on that computer.

## Capabilities, pairing and revoke

`createHub({ capabilities })` declares what the site may do on a user's computer (spec §6.1). The
default is `DEFAULT_MANIFEST` (read-only, no shell, no network beyond the site) with `tools` set to
the names of your site tools. Agents get it at pairing and from `GET <base>/agent/manifest`, show it
to the user, and enforce only what was confirmed locally. Hello answers the served `{ version, hash }`;
when an agent reports a grant with another hash (`hello.grant` or `POST <base>/agent/grant`), the hub
queues one `grantUpdate` command per manifest hash. `GET /api/machines` shows each machine's
reported grant, how it paired (`connectedVia`) and its source IP.

Pairing is started by a signed-in user and completed on the computer (spec §6.5):

- **Loopback.** `uncage connect https://your.site` opens your pair page (`pairPageUrl`, default
  `<origin><basePath>/pair`) with `challenge`, `callback` (`http://127.0.0.1:<port>/cb` only) and
  `state`. The page calls `GET <base>/api/pair?…` (origin and manifest to show) and, on the user's
  click, `POST <base>/api/pair/approve`, then navigates to the returned `redirect`. The agent
  exchanges the one-time code with its PKCE verifier at `POST <base>/agent/pair/exchange`.
- **Headless.** `POST <base>/api/pair/tickets` returns a single-use ticket (10 minutes, bound to the
  user) and the command `uncage connect <origin> --ticket uct_…`, with the warning to show next to it.
  The computer redeems it at `POST <base>/agent/pair/ticket`.

Codes, tickets and machine tokens are 256-bit random values stored only as SHA-256 hashes. After
either exchange `onMachineConnected({ userId, machine: { id, name, os, ip }, via, at, disconnectUrl })`
runs in the background: notify the user there. `clientIp(req)` supplies the IP (the hub never reads
`X-Forwarded-For` by itself); when it returns one, the two exchange routes allow 10 attempts per
minute per IP. `GET /.well-known/uncage` (at the site root, and under `basePath`) answers
`{ hub, pairPage }`; agents use it to find the hub and refuse a hub on another origin.

The pair page and the disconnect page are yours: `hub.handle` returns `null` for
`<basePath>/pair` and `<basePath>/machines/:id/disconnect` so they can live at the defaults
(`disconnectUrl(machineId)` changes the notice link). On the pair page, show which account is
signed in next to the manifest summary, so a user signed in to the wrong account notices before
connecting. In the notice, escape `machine.name` and `machine.os`: they come from the computer.
A pairing code is valid for 2 minutes and is spent by any exchange attempt, right or wrong. The
hub does not decide which account a computer belongs to beyond that: the agent refuses a second
account for a site it is already paired with (`already_bound`).

`POST <base>/api/machines/:id/revoke` (the owner) and `POST <base>/agent/revoke` (the agent itself)
revoke a machine: a `revoke` command reaches a waiting agent, and its token is then refused 401
`machine_revoked` (the WebSocket closes 4401).

More: the [grants](../../apps/docs/src/content/docs/concepts/grants.md) and
[pairing](../../apps/docs/src/content/docs/concepts/pairing.md) pages, and the
[agent protocol reference](../../apps/docs/src/content/docs/reference/agent-protocol.md).

## Site tools

```ts
import { defineTool } from '@uncage/hub';
import { z } from 'zod';

const lookup = defineTool({
  name: 'lookup_order',
  description: 'Look up an order',
  input: z.object({ orderId: z.string() }),
  handler: async ({ orderId }, ctx) => db.orders.find(ctx.user.id, orderId),
});
createHub({ ...opts, tools: [lookup] });
```

Each call runs once per claim (a 60 s lease; another node takes over an expired one), and only the
first completion reaches the agent. Watch `ctx.signal`, and pass your platform's `waitUntil` on
serverless hosts.

## Entries

- `@uncage/hub`: `createHub`, `postgresHubStore`, `memoryBus`, `pollBus`, `postgresBus`,
  `defineTool`, store types. Web-standard only (checked at build).
- `@uncage/hub/node`: `toNodeHandler`, `attachWebSocket`, `pgliteHubStore`, `pglitePool`,
  `pgliteListen`. `ws`, `@electric-sql/pglite` and `pg` are optional peers, loaded only when used.

MIT licensed. Docs: https://uncage-dev.vercel.app/docs/
