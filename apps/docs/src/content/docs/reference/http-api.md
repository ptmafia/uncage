---
title: "HTTP API"
description: "Routes for a 1.0 browser client and links to pairing and agent endpoints."
---

Paths below are relative to the hub base path, `/uncage` by default. Local Mode exposes the same API on loopback. Browser requests authenticate through your application’s `getUser`. Writes with an `Origin` are limited to the site or configured exact trusted origins. Use JSON for POST bodies except file uploads.

## Browser API

| Method and path | Purpose |
| --- | --- |
| `GET /api/site` | Site origin, served manifest and tool metadata |
| `GET /api/machines` | List the signed-in user’s computers |
| `POST /api/machines/:id/revoke` | Disconnect a computer |
| `GET /api/sessions`, `POST /api/sessions` | List sessions or create one on a specified computer and runtime |
| `DELETE /api/sessions/:id` | Delete a session with no active run |
| `POST /api/sessions/:id/runs` | Start a run |
| `POST /api/sessions/:id/settings` | Update session settings |
| `POST /api/runs/:id/cancel` | Cancel a run |
| `POST /api/approvals/:id/decision` | Allow or deny an approval request |
| `GET /api/sessions/:id/events` | Subscribe to or replay ordered events |
| `POST /api/sessions/:id/files` | Upload an attachment |
| `GET /api/files/:id`, `DELETE /api/files/:id` | Read or remove a file |

Subscribe with `Accept: text/event-stream` and resume with `Last-Event-ID`. A client can request JSON with `?after=<seq>&wait=25` instead. See [Browser client](/docs/reference/client/) for reconnect behavior and [Attachments](/docs/reference/attachments/) for file limits.

See [Pairing](/docs/concepts/pairing/) for discovery and account linking, [Agent protocol](/docs/reference/agent-protocol/) for agent requests, and the [error reference](/docs/reference/errors/) for response bodies.
