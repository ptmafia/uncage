---
title: Deploy on Node.js
description: Mount the Uncage Hub on Node with PostgreSQL and Redis or PostgreSQL LISTEN.
---

Mount `toNodeHandler(hub)` from `@uncage/hub/node` before any body parser. It serves the Hub's HTTP endpoints, SSE and discovery under the site's origin. Attach the agent WebSocket to the same HTTP server with `await attachWebSocket(hub, server)`. Route other WebSocket paths to your app separately.

For a single local process you can use `pgliteHubStore({ dataDir })`. For multiple nodes use `postgresHubStore({ pool })` and one of these buses:

| Bus | Use |
| --- | --- |
| `await redisBus({ url })` from `@uncage/hub/node` | Redis pub/sub. Install `ioredis` next to the Hub. |
| `await postgresBus({ pool, listen })` from `@uncage/hub` | PostgreSQL LISTEN/NOTIFY. Supply a dedicated listener connection. |
| `bus: 'poll'` | Periodic reads from the shared store when the platform has no notification channel. |

Set `publicUrl` to the externally reachable site origin. `getUser(req)` should resolve your own authenticated account from every browser request. Use `PairPage` for the signed-in browser pairing page. Configure the load balancer for SSE streaming and upgrade requests on `/uncage/agent/ws`.

The Connected Demo in the repository shows a Next.js custom Node server, PostgreSQL and Redis configuration, and Docker/Railway deployment. The Node adapter runs `hub.sweep()` hourly. Use a shared external blob store if you want attachment bytes stored outside PostgreSQL.
