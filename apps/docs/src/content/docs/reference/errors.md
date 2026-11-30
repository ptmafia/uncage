---
title: "Errors"
description: "Read the hub error response and use the code to diagnose failures."
---

The hub returns JSON with `code`, `message` and optionally `details`. Clients should handle an unfamiliar code and still show the supplied message.

- `unauthorized` and `not_found`: sign in or check that the account owns the requested object.
- `grant_pending` and `grant_denied`: review the site’s grant on the computer before retrying.
- `runtime_unavailable` and `auth_required`: check `uncage runtimes`, the runtime login and the sandbox.
- `session_busy` and `approval_already_decided`: the session or approval changed elsewhere. Refresh the state before retrying.
- `incompatible_protocol`: align the hub and agent versions. See [Migrate from 0.x](/docs/reference/migrate-from-0x/).
- `ticket_expired` and `ticket_used`: issue another ticket from the signed-in site. See [Pairing](/docs/concepts/pairing/).
- `file_too_large`: reduce the attachment size or review the site’s [file limits](/docs/reference/attachments/).
