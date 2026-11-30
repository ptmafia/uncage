---
title: "Mount the hub"
description: "Add the hub to a same-origin site and persist the event log."
---

Create the hub with the public site URL, a `HubStore` and a `getUser` function that returns the authenticated account’s ID and optional label. Mount the handler on the same origin as the chat and pairing pages, including `/.well-known/uncage`.

On Node, `toNodeHandler` adapts the HTTP handler and `attachWebSocket` registers the agent’s WebSocket endpoint. On a Fetch platform, call `hub.handle(request)` and handle other routes when it returns `null`.

- [Node deployment](/docs/deploy/node/)
- [Other Fetch platforms](/docs/deploy/other-fetch-platforms/)
- [Pairing and the site routes](/docs/concepts/pairing/)
