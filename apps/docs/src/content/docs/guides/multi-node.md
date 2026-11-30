---
title: "Multiple hub nodes"
description: "Share a durable event log and wake waiting requests across nodes."
---

Use a shared PostgreSQL `HubStore` on every node. Configure `postgresBus` with a persistent LISTEN connection or use `redisBus` from `@uncage/hub/node`. The bus carries wake-up hints. Readers replay ordered events from PostgreSQL by cursor, including after a missed hint.

For functions without a persistent listener, choose `bus: 'poll'`. It reads the shared store on an interval while a request waits. Use the same public URL and capability manifest on all nodes.

See [Node deployment](/docs/deploy/node/) and [Vercel deployment](/docs/deploy/vercel/) for reference configurations.
