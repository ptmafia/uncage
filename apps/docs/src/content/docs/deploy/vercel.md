---
title: Deploy on Vercel
description: Serve the Hub over HTTP from Next.js with a shared PostgreSQL store.
---

Use `createHub` with `postgresHubStore({ pool })`, your site origin, and your authentication callback. Register route handlers for the methods used by the Hub and forward the request through `hub.handle(req)`. Also forward `/.well-known/uncage` for discovery. Keep all Hub instances on the same database and use `bus: 'poll'` or a shared Redis bus.

The agent uses HTTP on Vercel. Tune the Hub's stream duration to stay within the platform's request deadline. Clients resume from their last event cursor. Set the Hub's file size to fit your function's request body limit.

Schedule an authenticated route to call `hub.sweep()` for expired uploads and unreferenced external blobs. The repository's Connected Demo provides `/api/cron/sweep` and the Next.js handlers. Its FaaS mode uses `UNCAGE_FAAS=1`, a `DATABASE_URL`, and a `DEMO_SECRET` of at least 32 bytes. Use your own sign-in in production.
