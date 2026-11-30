---
title: "Security"
description: "Deploy the hub without bypassing pairing, authentication or local grants."
---

- Authenticate requests with the site’s session or app bearer token. The hub uses `getUser(req)` to scope browser resources to the signed-in account.
- Serve the browser UI, the pair page and the hub on the same origin. Serve the pair page only after sign-in and refuse framing. Restrict extension access to exact trusted origins.
- Request the smallest grant that supports the workflow. Document every extra network destination and tell users when OS isolation is weaker.
- Send a notice with a disconnect link through `onMachineConnected`. Verify authorization and ownership in every site tool handler.

Read the [trust model](/docs/concepts/trust-model/) and [sandbox reference](/docs/reference/sandbox/) before letting a site run tools against a user’s computer.
