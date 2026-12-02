---
title: Deploy on Cloudflare Workers
description: Serve an HTTP Hub from a Worker with PostgreSQL through Hyperdrive.
---

Use the Web-compatible `@uncage/hub` entry point with a shared PostgreSQL store. Enable the Worker compatibility flag required by your PostgreSQL driver and bind Hyperdrive. Use `bus: 'poll'`. Configure `getUser(req)` using your own sign-in and pass the execution context's `waitUntil` for background work.

Forward matching requests through `hub.handle(req)`. Serve your site pages and static files when the Hub returns `null`. The agent connects via HTTP.

The `examples/connected-cloudflare` workspace includes a Worker fetch entry and a scheduled callback for `hub.sweep()`. Set the deployed `PUBLIC_URL`, replace the placeholder Hyperdrive binding, and use `wrangler dev` with a local PostgreSQL connection to test before deploying.
