---
title: Choose a deployment mode
description: Choose between a long-running Node server and an HTTP Hub on a Fetch platform.
---

The Hub runs in your website’s backend. Choose how to mount it based on where your site runs. The browser and the user’s computer use the Hub on your site’s origin.

## Compare

| | Long-running Node server | Serverless or Fetch platform |
| --- | --- | --- |
| Mount | `toNodeHandler(hub)` and `await attachWebSocket(hub, server)` | Forward API and discovery requests to `hub.handle(req)` |
| Agent transport | WebSocket at `/uncage/agent/ws`, with HTTP available | HTTP long-poll for commands and POST for reports |
| Storage | PGlite on persistent disk for one process, or shared PostgreSQL | Shared PostgreSQL |
| Shared wake-ups | A PostgreSQL LISTEN connection, Redis or polling | Polling or a compatible shared bus |
| Cleanup | The Node adapter schedules `hub.sweep()` | Call `hub.sweep()` from scheduled work |

## Decide

- If your app runs in a Node.js process or container that stays up, follow [Deploy on Node.js](/docs/deploy/node/).
- If you use Next.js on Vercel, follow [Deploy on Vercel](/docs/deploy/vercel/).
- If you use Cloudflare Workers, follow [Deploy on Cloudflare Workers](/docs/deploy/cloudflare-workers/).
- For a different Fetch runtime, see [Other Fetch platforms](/docs/deploy/other-fetch-platforms/).

## What FaaS mode costs

Online agents keep renewing HTTP long-polls for commands. The Hub also reads its store for browser event streams and command delivery. Account for open requests, database queries, and your platform’s limits on request duration and body size. Set the Hub’s wait and file size limits to fit your deployment.

### When to switch to traditional mode or add Redis

A Node service with agent WebSockets can reduce the HTTP polling load when many computers stay online. A shared PostgreSQL or Redis bus can wake up readers promptly when a message is committed. Choose a bus supported by your host.

## What is the same in both modes

Use the same `createHub` authentication callback, capability manifest, and Hub client. Your site serves the signed-in pairing page at `/uncage/pair` and discovery at `/.well-known/uncage`.

## Switching later

Keep the public origin and shared Hub database to preserve pairings and history. Moving to an empty store means pairing again. For a shared PostgreSQL store, configure a supported bus and make each Hub instance use the same options.
