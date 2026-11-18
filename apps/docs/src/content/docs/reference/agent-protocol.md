---
title: Agent protocol (1.0)
description: The 1.0 protocol between the Uncage agent and the hub: the three HTTP endpoints, the WebSocket frames that carry the same bodies, the command and report cursors, error mapping, close codes and limits.
---

> This page describes Uncage **1.0** (`1.0.0-next`). It does not apply to 0.x agents or hubs. The generated typedoc `api/` pages are regenerated in phase 7 of the rebuild; until then the types in `@uncage/protocol` (`api.ts`, `agent-frames.ts`) are the source of truth.

The agent only makes outbound requests. It authenticates with its machine token (`Authorization: Bearer <token>`). Both transports carry the same bodies: a WebSocket frame is `{ v, t, id?, ...body }` where `body` is exactly the HTTP body of the same operation.

## HTTP endpoints

Paths are relative to the hub's base path (default `/uncage`).

| Request | Body / query | 200 answer |
| --- | --- | --- |
| `POST /agent/hello` | `{ protocol, agentVersion, name, os, runtimes }` (the hub keeps at most 256 characters of `agentVersion`, `name`, `os`; over HTTP the body is at most 64 KiB, over WebSocket the frame limit applies) | `{ protocol, reportCursor, commandCursorHint }` |
| `GET /agent/commands?after=N` | `after`: non-negative integer in plain digits | `{ commands: Command[] }`, `seq > N`, ascending, at most 100 per answer (ask again with the new cursor). Long-poll: waits until a command exists, the hub's long-poll time passes (then `[]`), or the request is aborted |
| `POST /agent/reports` | `{ from, reports }` | `{ cursor, skipped }` |

`hello` negotiates the protocol version. If agent and hub share none: `409 incompatible_protocol` with `details: { hub, agent }`.

## WebSocket

`GET <base>/agent/ws` upgrades after the token is checked; a refused upgrade is a plain HTTP response (`401 unauthorized`, `503` with `retry-after` while the hub is closing). A server that does not offer WebSocket answers 404, 405, 426 or 501, which is the only case in which the agent's `auto` transport falls back to HTTP.

Agent to hub (every one has a required correlation `id`):

| `t` | Body | Reply |
| --- | --- | --- |
| `hello` | the hello body | `welcome` (the hello answer) |
| `pull` | `{ after }` | `commands` (`{ commands }`, at most 100), once available |
| `reports` | `{ from, reports }` | `ack` (`{ cursor, skipped }`) |

Hub to agent: `welcome`, `commands`, `ack` (each echoes the request `id`) and `error`: `{ v, t: "error", id?, status, error }` where `status` is the HTTP status the same request would have got and `error` is `{ code, message, details? }`. `id` is absent when the request id was unknown.

The first request must be `hello`: before a successful hello, a frame that is not valid JSON, a known frame type that fails its schema, or a known frame other than `hello` is answered `error` and closes the socket with 1008, and so does a failed hello. A frame of an unknown type is logged and ignored (no reply, no close), before or after hello. Frames sent right behind a hello wait for its outcome. Requests may be in flight concurrently (a `pull` waits while `reports` are posted), up to 16 per connection: a frame over that is answered `error` with status 429 and code `rate_limited`, and the connection stays open. Unknown fields and unknown command ops, event types and fields are tolerated everywhere (readers never disconnect or reject a batch for them).

### Close codes

| Code | Meaning |
| --- | --- |
| 1000 | normal close |
| 1001 | going away (the hub or the Node adapter is shutting down; reconnect) |
| 1008 | policy: a request before hello was not a valid hello, or hello failed |
| 1009 | frame too big |
| 4401 | the machine token was revoked while connected; do not reconnect |

### Liveness

The Node adapter pings every 30 s and drops a socket after two missed pongs. The agent terminates a connection that has received nothing (frame, ping or pong) for 75 s, and pings every 25 s itself.

## Cursors

**Command cursor (hub to agent).** The hub keeps a machine command log with a `seq` per command. The agent keeps the highest `seq` it has processed (`commandCursor`, persisted) and pulls `after` it. `hello` returns `commandCursorHint`, the last `seq` in the log. Commands carry open `op` strings (`revoke` ends the link). The ids in command args (`sessionId`, `runId`, `approvalId`, `toolCallId`) are letters, digits, `_` and `-`, 1–128 characters (`ID_PATTERN`); a command with any other id is answered `commandResult { ok: false, error: { code: "invalid_request" } }`. The agent skips ids it has seen (it keeps the last 4096) so redelivery is harmless. An agent that lost its state while the hub has its reports, or that finds `commandCursorHint` below its own cursor (the hub lost its log), reads the log again but never launches a `startRun` at or below that hello's `commandCursorHint`: it answers `commandResult { ok: false, error: { code: "invalid_request" } }` and the hub fails the run if it is still queued. The hub also marks every `startRun` whose run is no longer `queued` when the command is read `stale: true`; the agent records such a command (cursor and audit) and never launches it.

**Report cursor (agent to hub).** Each report the agent sends carries a `seq >= 1`, assigned by the agent from a contiguous sequence. The hub stores the highest applied `seq` per machine (`reportCursor`, returned by `hello`).

- `from` is the cursor the agent last saw confirmed. A `from` above the hub's cursor is a gap.
- Reports with `seq <=` the cursor were applied before and are ignored (idempotent resend).
- The remaining reports must continue the cursor with no gap (`cursor + 1, cursor + 2, ...`), otherwise `409` with `details: { cursor }` and nothing applied. The agent resends from that cursor.
- A report with no integer `seq >= 1` rejects the batch: `400 invalid_request`, `details: { index }`.
- A report the hub cannot apply (unknown kind, malformed, another machine's session, ...) still advances the cursor and is counted in `skipped`; it never fails the batch.
- Concurrent POSTs from one machine: one wins the cursor; the other is retried once against the new cursor, then answered with the stored cursor and nothing applied.

## Error mapping

The body of every error is `{ code, message, details? }`. The agent classifies a failure the same way over both transports:

| Status | Body | Agent kind | Agent behavior |
| --- | --- | --- | --- |
| 401 | `code: unauthorized` | `unauthorized` | the link ends (`revoked`); pair again |
| 401 | anything else (a proxy) | `unavailable` | retry with backoff |
| 409 | `code: incompatible_protocol` | `incompatible` | the link ends; upgrade the older side |
| 409 | `details.cursor` is a non-negative integer | `gap` | resend from that cursor |
| 408, 429 | any | `unavailable` | retry with backoff |
| other 4xx (400, 404, 413, ...) | any | `rejected` | this request will not succeed unchanged |
| 5xx, network error, timeout, closed socket, non-hub answer | any | `unavailable` | reconnect with exponential backoff (default 250 ms to 30 s, full jitter) |

## Limits

| Limit | Value |
| --- | --- |
| Reports per POST or `reports` frame (`MAX_REPORTS`) | 1000 (more: `413 invalid_request`) |
| Reports body (`MAX_REPORTS_BODY_BYTES`) | 4 MiB |
| WebSocket frame (`MAX_AGENT_FRAME_BYTES`) | the reports body limit plus 64 KiB (larger: close 1009) |
| Hello body | 64 KiB over HTTP; over WebSocket the frame limit applies |
| Commands per answer | 100 |
| Requests in flight per WebSocket | 16 (more: `error` 429 `rate_limited`) |
| Single report | a report over the reports body limit minus 64 KiB is truncated by the agent (`truncated: true`, `originalBytes`; the run ends `run.incomplete`) |
| Agent outbox | 64 MiB and 24 h by default for droppable events; over a bound, never-sent `message.delta` and `tool.updated` events are dropped and the run ends `run.incomplete` with reason `outbox_overflow`; other reports are always kept |
