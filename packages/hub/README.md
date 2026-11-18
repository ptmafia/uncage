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

const server = createServer(toNodeHandler(hub)); // or app.use(toNodeHandler(hub)): non-hub paths go to next()
const detach = await attachWebSocket(hub, server); // agents connect to <base>/agent/ws
server.listen(3000);
// shutdown: await detach(); await hub.close();
```

`toNodeHandler(hub)` returns `(req, res, next?)`. It streams responses chunk by chunk (SSE flushes
per event) and aborts the request's signal when the client disconnects. Paths outside `hub.basePath`
(and paths the hub does not own) go to `next()` when given, as Express/Connect middleware, else
answer 404. It routes on `req.originalUrl` when present, so a mount prefix is not a problem.

`attachWebSocket(hub, server, opts?)` is async (it loads `ws` lazily and throws a clear error if it
is missing) and resolves to `detach()`, which stops accepting upgrades and closes its sockets with
1001. It upgrades `<basePath>/agent/ws` (override with `path`), authenticates the machine token
before upgrading (a refusal is a plain HTTP response, e.g. 401), pings every 30 s (`heartbeatMs`) and
drops a socket that misses two pongs. Frames are limited to `MAX_AGENT_FRAME_BYTES`. HTTP agents keep
working without it.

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

`GET /api/machines`, `POST|GET /api/sessions`, `POST /api/sessions/:id/runs`,
`POST /api/runs/:id/cancel`, `POST /api/approvals/:id/decision`, `GET /api/sessions/:id/events`.
Every route calls `getUser`. POSTs must be `content-type: application/json`, and a present `Origin`
must be the origin of `publicUrl`.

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
