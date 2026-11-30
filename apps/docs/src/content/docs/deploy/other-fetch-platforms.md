---
title: "Other Fetch platforms"
description: "Host the Uncage hub behind a Fetch request handler."
---

The hub’s root export uses Web APIs. Forward requests for `/.well-known/uncage` and `/uncage/*` to `hub.handle(request)`. The hub returns `null` for other routes, including the pairing and disconnect pages that your app serves.

Use a shared PostgreSQL store and a bus, or choose `bus: 'poll'` if the platform cannot keep a listener open. Forward the platform’s request-lifetime function as `waitUntil` if it offers one. Keep the hub on the same origin as the UI.

Start from the [Cloudflare Workers example](/docs/deploy/cloudflare-workers/) for the environment bindings and maintenance schedule. Check request duration and body limits before shipping file uploads or long polling.
