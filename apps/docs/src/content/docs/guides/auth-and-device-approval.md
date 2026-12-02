---
title: "Sign-in and pairing approval"
description: "Use your site’s authentication and approve pairing on a signed-in page."
---

Set `getUser(req)` to return `{ id, label? }` for a verified session and `null` otherwise. Render the hosted pair page for that account and prevent framing, for example with `Content-Security-Policy: frame-ancestors 'none'`.

The pair page reads `GET /uncage/api/pair` and approves via a same-origin JSON request to `POST /uncage/api/pair/approve`. The agent verifies the loopback response and asks the person at the computer to confirm the site’s grant. Keep any account-switch and sign-in redirects on your origin.

See [Pairing](/docs/concepts/pairing/) and [Pairing UI](/docs/reference/pairing-ui/).
