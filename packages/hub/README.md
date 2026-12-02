# @uncage/hub

The Uncage 1.0 hub: the delivery kernel mounted in your website's backend. Users' machines (the
Uncage agent) and your browser UI both talk to it over plain HTTP; the hub keeps the only
authoritative copy of sessions, runs, approvals, tool calls and the logs that connect them.

> 1.0 is in development (`1.0.0-next`). This package does not carry the 0.x API.

## Mount it

The root entry is a Web-standard Fetch handler and runs on any platform (Node, Vercel, Workers).

```ts
import { createHub } from '@uncage/hub';
import { pgliteHubStore } from '@uncage/hub/node';

const store = await pgliteHubStore({ dataDir: './.uncage-hub' }); // single node, embedded Postgres
const hub = createHub({
  publicUrl: 'https://app.example.com',
  getUser: async (req) => sessionUser(req), // your auth: { id, label? } or null
  store,
});

// In any Fetch-style handler: `null` means "not a hub route".
const res = (await hub.handle(request)) ?? new Response('Not found', { status: 404 });
// shutdown: await hub.close(); await store.close();
```

Several nodes share one Postgres through `postgresHubStore({ pool })` (any `pg.Pool`). A shared
store needs a shared wake-up bus: `postgresBus({ pool, listen })` (LISTEN/NOTIFY on a dedicated
connection), `await redisBus({ url })` from `@uncage/hub/node` (Redis pub/sub; `ioredis` is an
optional peer), or `bus: 'poll'` to rely on polling alone. `createHub` refuses a shared store without
one. Every bus carries only wake-up hints (`{ k: "<kind>:<id>", s: seq }` on Redis channel
`uncage:hints`), never log data; a lost hint only delays readers until their next poll.

```ts
import { redisBus } from '@uncage/hub/node';
const bus = await redisBus({ url: process.env.REDIS_URL! }); // or { client, subscriber } (two ioredis connections you own)
const hub = createHub({ ...opts, store: await postgresHubStore({ pool }), bus });
// shutdown: await hub.close(); await bus.close();
```

Configure a caller-owned Redis publisher with `enableOfflineQueue: false`, `maxRetriesPerRequest: 0` and a short `commandTimeout` (the URL form uses 1000 ms), so Redis outages do not queue hints or stall database writes.

## Sweep

`hub.sweep({ graceMs?, now? })` removes, once older than `graceMs` (default 24 h), files whose upload
never completed (still `pending`) with their chunks, and, with an external `blobs` store (S3), blobs
no file or chunk names any more; it resolves `{ pendingFiles, orphanBlobs }`. It is safe on several
nodes at once. With external storage, choose a grace period longer than the longest upload request. `toNodeHandler` runs it every hour on an unref'd timer that stops when the hub closes
(`sweepIntervalMs`, or `false` to run it yourself). On serverless, call it from a cron route:

```ts
// e.g. app/api/cron/uncage-sweep/route.ts, scheduled hourly (check your cron secret first)
export async function GET(req: Request) {
  if (req.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) return new Response(null, { status: 401 });
  return Response.json(await (await getHub()).sweep());
}
```

## Node

On a plain Node server (or Express/Connect), `@uncage/hub/node` adapts the hub and adds the agent's
WebSocket transport (`ws` is an optional peer: install it to use `attachWebSocket`).

```ts
import { createServer } from 'node:http';
import { attachWebSocket, toNodeHandler } from '@uncage/hub/node';

const server = createServer(toNodeHandler(hub)); // or app.use(toNodeHandler(hub)) before body parsers
const detach = await attachWebSocket(hub, server); // agents connect to <base>/agent/ws
server.listen(3000);
// shutdown: await detach(); await hub.close();
```

`toNodeHandler(hub, opts?)` returns `(req, res, next?)`. It streams responses chunk by chunk (SSE
flushes per event) and aborts the request's signal when the client disconnects. Only paths outside
`hub.basePath` go to `next()` when given, as Express/Connect middleware (else they answer 404); every
path under `basePath` is the hub's, and one it does not know gets the hub's 404, except the two site
pages the hub leaves to you (`<basePath>/pair`, `<basePath>/machines/:id/disconnect`), which go to
`next()`. `GET /.well-known/uncage` is answered by the hub too. It routes on
`req.originalUrl` when present, so a mount prefix is not a problem. Mount it before body parsers: the
hub reads the raw body itself. If a parser (e.g. `express.json()`) already consumed it, the body is
rebuilt from `req.body` as a fallback (parsed JSON is re-serialized). `opts.logger` (default: the
hub's `logger`) receives unexpected failures (answered 500).

`attachWebSocket(hub, server, opts?)` is async (it loads `ws` lazily and throws a clear error if it
is missing) and resolves to `detach()`, which stops accepting upgrades, closes its sockets with 1001
and waits (up to 2 s) for their channels to end. It upgrades `<basePath>/agent/ws` (override with
`path`), authenticates the machine token before upgrading (a refusal is a plain HTTP response, e.g.
401), pings every 30 s (`heartbeatMs`) and drops a socket that misses two pongs. An upgrade on another
path is left to the server's other `upgrade` listeners; when there is none it is answered 404.
Frames are limited to `MAX_AGENT_FRAME_BYTES`; one channel serves at most 16 requests in flight (a
frame over that is answered 429 `rate_limited`). `opts.logger` (default: the hub's `logger`) receives
unexpected upgrade failures. HTTP agents keep working without it.

Both adapters build the request URL from the Node socket: the scheme is `https` only when the socket
itself is TLS, so behind a TLS-terminating proxy it reads `http`. The hub does not depend on it
(browser origins are checked against `publicUrl`); whether to trust `x-forwarded-proto` is the
site's decision.

`hub.close()` waits (up to 5 s in all) for agent operations already in flight (a reports ingest, a
hello) and then for the site tool calls they started; a hello or reports arriving after that is
answered 503 (the agent retries).

## Delivery model

- **Session event log** (agent → hub → browser): the hub assigns each event's `seq`; browsers read
  `GET <base>/api/sessions/:id/events?after=` as SSE (`Last-Event-ID` resumes) or JSON long-poll.
  A long-poll may pass `wait=<0..25>` seconds to wait less than the hub's `longPollMs` (which stays
  the upper bound); any other value is 400. Clients without streaming bodies use this.
- **Machine command log** (hub → agent): `GET <base>/agent/commands?after=` (long-poll).
- **Agent reports** (agent → hub): `POST <base>/agent/reports { from, reports }`, each report numbered
  by the agent; the hub applies each once and answers its cursor. A report it cannot apply is
  skipped and counted, never fatal to the batch.
- The bus only carries "log X reached seq N" hints; losing one only delays a reader.

Request and response bodies are exported as Zod schemas and types from `@uncage/protocol`.

## Browser API

`GET /api/machines`, `POST /api/machines/:id/revoke`, `POST|GET /api/sessions`, `DELETE /api/sessions/:id`,
`POST /api/sessions/:id/runs`, `POST /api/sessions/:id/settings`, `POST /api/sessions/:id/files`,
`GET|DELETE /api/files/:id`, `POST /api/runs/:id/cancel`, `POST /api/approvals/:id/decision`,
`GET /api/sessions/:id/events`, `GET /api/site`, and the pairing routes below. Every route calls
`getUser`; another user's session, file, run, approval or machine is 404, like a missing one. POSTs
must be `content-type: application/json` (uploads: `x-uncage-upload: 1` instead), and a present
`Origin` must be the origin of `publicUrl`.

**Delete a session.** `DELETE /api/sessions/:id` returns 204 to the owner and removes the
session's Hub records, including history, runs, approvals, tool calls and attachments. Queued
or running work returns 409 `session_busy` with `details.runId`. Cancel the run and wait for
its terminal state before retrying. Open event streams close and subsequent reads return 404.
The Hub prunes obsolete commands from the machine's log while preserving the sequence counter and
previously queued cancellation commands. Work already delivered to the agent follows the usual
cancellation flow. Site tool handlers that have already started can finish, and the Hub discards
their results for a deleted session. Runtime-native transcripts, workspace files, and local audit
records are managed on the agent's machine.

A browser extension's side panel that uses the site's cookie sends its own `Origin`
(`chrome-extension://<id>`). Allow it explicitly with `createHub({ trustedOrigins:
['chrome-extension://<id>'] })`: exact origins only (`chrome-extension://`, `moz-extension://`,
`safari-web-extension://`, `https://host[:port]`, or `http://` on localhost); a wildcard, path or
trailing slash throws at `createHub`. List every id you ship (store and development builds). It adds
no CORS headers (extensions with host permissions need none). Native apps send no `Origin` and need
nothing here.

A run's permission defaults to the lower of `write` and the manifest's `maxPermission`; an explicit
permission above `maxPermission` is refused 403 `policy_denied`. This is a precheck only: the agent
checks every run against the grant its user confirmed on that computer. `GET /api/site` answers
`{ origin, manifest, manifestHash }` so a composer can cap its permission tiers.

`GET /api/machines` includes each machine's `runtimes` (what its agent reported at hello: availability
with `reason`/`hint`, sandbox, capabilities) and `runtimesReportedAt`; both are absent for an agent
that never reported them. `POST /api/sessions/:id/settings { settings: { model?, effort? } }` merges
into the session's settings (`null` clears a key), appends `session.updated` and an `updateSettings`
command, and answers `{ session }`. A `model` outside the runtime's list is refused 400 when the
agent declared the list authoritative; an `effort` outside a non-empty `efforts` list likewise.
Without a report the hub accepts and the agent decides. The hub ignores unknown settings keys. The
merged settings are at most 16 KiB of JSON (413 `invalid_request` otherwise; clear keys with `null`).

### Files and attachments

- **Upload.** `POST /api/sessions/:id/files` with the raw file as the body: `content-type` is its media
  type, `x-uncage-filename` its URI-encoded name, `x-uncage-upload: 1` the CSRF guard, and an optional
  `idempotency-key` (replaying the key answers 200 with the same file). 201 `{ file }`. The body is
  counted as it streams; over `maxFileBytes` (default 25 MiB) is 413 `file_too_large`. The stored name
  is the last path segment with control and bidi characters removed, at most 255 UTF-8 bytes.
- **Download.** `GET /api/files/:id` sends `content-disposition: attachment`,
  `x-content-type-options: nosniff` and `content-security-policy: sandbox`; `?inline=1` shows PNG,
  JPEG, GIF and WebP inline (other types still download).
- **Attach.** `POST /api/sessions/:id/runs { attachments: [fileId…] }` takes up to 20 distinct ids of
  ready files of that session (anything else is 400); the `startRun` command and `run.queued` carry
  them as `AttachmentRef { fileId, name, mediaType, bytes, sha256 }`.
- **Agent.** `POST /agent/files` announces a file (`fileId`, `sessionId`, optional `runId`, size, SHA-256,
  1 MiB chunk count; idempotent on `fileId`, a `fileId` already used otherwise is 409);
  `PUT /agent/files/:id/chunks/:index` stores one chunk (replays and any order are fine);
  `POST /agent/files/:id/complete` checks every chunk, the size and the SHA-256 (400 otherwise, and
  nothing becomes readable), then marks the file ready. `GET /agent/files/:id` serves only files
  attached to a run of a session on the calling machine. Agents on the WebSocket transport use these
  HTTP routes for file bytes too.

Bytes live in a content-addressed `BlobStore`: by default a `bytea` table in the hub's database,
written in the same transaction as the file row. `createHub({ blobs: createS3BlobStore(...) })` (from
`@uncage/hub/s3`) keeps them in S3/R2/MinIO instead: bytes are written before the metadata
transaction (each hash is recorded as an orphan candidate first, so bytes of a failed transaction are
swept too). Blobs are shared by hash across files and
users. In the default table a blob is deleted (a replaced chunk, the chunks after `complete`, the
bytes of a lost idempotent-upload race) only when no file or chunk still names its hash, checked
under the blob's row lock: a put of the same bytes locks that row too, so a concurrent upload of
identical bytes is never left pointing at deleted bytes. An external store cannot be locked that way,
so the hub never deletes from it inline: unused blobs are recorded and `hub.sweep()` deletes them after
the grace period, re-checking references under a lock on their record (an upload of the same bytes
records the hash before writing them, so it is never left pointing at deleted bytes).

`DELETE /api/files/:id` (the owner, 204) deletes a file and lets go of its bytes the same way; an
agent can no longer download it.

Limits you own today:

- **Quota and rate limits.** The hub has no per-user file quota. Rate limit or quota
  `POST /api/sessions/:id/files` and the `/agent/files` routes at your edge. Files are kept until
  deleted individually or with their session. The sweep also removes expired pending uploads.
- **Memory.** A browser upload is buffered whole (up to `maxFileBytes`), and `complete` holds the
  chunks plus their concatenation (about twice that; Web Crypto has no incremental SHA-256). On Cloudflare Workers (128 MB per isolate) set
  `maxFileBytes` to 8 MiB or less.

## Capabilities, pairing and revoke

`createHub({ capabilities })` declares what the site may do on a user's computer (spec §6.1). The
default is `DEFAULT_MANIFEST` (read-only, no shell, no network beyond the site) with `tools` set to
the names of your site tools. Agents get it at pairing and from `GET <base>/agent/manifest`, show it
to the user, and enforce only what was confirmed locally. Hello answers the served `{ version, hash }`;
when an agent reports a grant with another hash (`hello.grant` or `POST <base>/agent/grant`), the hub
queues one `grantUpdate` command per (reported, served) hash pair, and again when a rolling deploy
flips the served manifest back and forth. `GET /api/machines` shows each machine's
reported grant, how it paired (`connectedVia`) and its source IP.

Pairing is started by a signed-in user and completed on the computer (spec §6.5):

- **Loopback.** `uncage connect https://your.site` opens your pair page (`pairPageUrl`, default
  `<origin><basePath>/pair`) with `challenge`, `callback` (`http://127.0.0.1:<port>/cb` only) and
  `state`. The page calls `GET <base>/api/pair?…` (origin and manifest to show) and, on the user's
  click, `POST <base>/api/pair/approve`, then navigates to the returned `redirect`. The agent
  exchanges the one-time code with its PKCE verifier at `POST <base>/agent/pair/exchange`.
- **Headless.** `POST <base>/api/pair/tickets` returns a single-use ticket (10 minutes, bound to the
  user) and the command `uncage connect <origin> --ticket uct_…`, with the warning to show next to it.
  The computer redeems it at `POST <base>/agent/pair/ticket`.

Codes, tickets and machine tokens are 256-bit random values stored only as SHA-256 hashes. After
either exchange `onMachineConnected({ userId, machine: { id, name, os, ip }, via, at, disconnectUrl })`
runs in the background: notify the user there. `clientIp(req)` supplies the IP (the hub never reads
`X-Forwarded-For` by itself); when it returns one, the two exchange routes allow 10 attempts per
minute per IP. `GET /.well-known/uncage` (at the site root, and under `basePath`) answers
`{ hub, pairPage }`; agents use it to find the hub and refuse a hub on another origin.

The pair page and the disconnect page are yours: `hub.handle` returns `null` for
`<basePath>/pair` and `<basePath>/machines/:id/disconnect` so they can live at the defaults
(`disconnectUrl(machineId)` changes the notice link). On the pair page, show which account is
signed in next to the manifest summary, so a user signed in to the wrong account notices before
connecting: `GET /api/pair` answers `account: { id, label? }`, where `label` is the one your
`getUser` returned (control and bidi characters removed). The hub strips control and bidi
characters from `machine.name` and `machine.os` and keeps at most 128 characters, before storing them
and before `onMachineConnected`; still escape them in HTML, they come from the computer. The PKCE
verifier must be 43-128 unreserved characters (RFC 7636); a malformed one is 400 and does not spend
the code.
A pairing code is valid for 2 minutes and is spent by any exchange attempt, right or wrong. The
hub does not decide which account a computer belongs to beyond that: the agent refuses a second
account for a site it is already paired with (`already_bound`).

`POST <base>/api/machines/:id/revoke` (the owner) and `POST <base>/agent/revoke` (the agent itself)
revoke a machine: a `revoke` command reaches a waiting agent, and its token is then refused 401
`machine_revoked` (the WebSocket closes 4401).

More: the [grants](../../apps/docs/src/content/docs/concepts/grants.md) and
[pairing](../../apps/docs/src/content/docs/concepts/pairing.md) pages, and the
[agent protocol reference](../../apps/docs/src/content/docs/reference/agent-protocol.md).

## Site tools

```ts
import { defineTool } from '@uncage/hub';
import { z } from 'zod';

const lookup = defineTool({
  name: 'lookup_order',
  description: 'Look up an order',
  input: z.object({ orderId: z.string() }),
  handler: async ({ orderId }, ctx) => db.orders.find(ctx.user.id, orderId),
});
createHub({ ...opts, tools: [lookup] });
```

Each call runs once per claim (a 60 s lease; another node takes over an expired one), and only the
first completion reaches the agent. Watch `ctx.signal`, and pass your platform's `waitUntil` on
serverless hosts.

## Attention and push

`createHub({ onAttention, attentionContent })` calls `onAttention` once per approval request and once
per run that ends `completed` or `failed`, in the background after the commit (failures are logged and
never fail an agent report; `waitUntil` is honoured). An `Attention` is
`{ kind, userId, sessionId, runId?, approvalId?, deepLink: '/sessions/<id>' }` and carries
`content: { title?, text? }` only when you set `attentionContent: true`; the default is content-free.

`@uncage/hub/push-expo` is a ready `onAttention` for Expo push:

```ts
import { createExpoPusher } from '@uncage/hub/push-expo';
const pusher = createExpoPusher({
  tokensFor: (userId) => db.pushTokens(userId),
  removeToken: (t) => db.removePushToken(t),
  accessToken: process.env.EXPO_ACCESS_TOKEN, // optional
  store, // the hub's store: tickets survive a restart and any node may poll
});
createHub({ ...opts, onAttention: pusher.send });
// every few minutes (cron): removes tokens Expo reports DeviceNotRegistered
await pusher.pollReceipts();
```

Store push tokens unique by token: when a device registers a token another user or login already
has, move it (upsert by token). The token belongs to the device, so a sign-out that never reached
your site would otherwise send the previous user's attentions to whoever signs in next.

Schedule `pollReceipts` regularly to prune persisted tickets. With `store` (the hub's `HubStore`), tickets waiting for their receipts are stored in the hub's
database (`<prefix>push_receipts`): a restart or another node still fetches them and removes
`DeviceNotRegistered` tokens, and nodes polling at once never ask for one ticket twice. Without it they
live in the pusher's process memory (capped at 10 000, lost on restart), so call `pollReceipts` from
the same instance that sends. A receipt that is not ready is asked for again 5 minutes later, until
Expo forgets it (24 h). `onError` reports Expo failures other than `DeviceNotRegistered`; a throwing
`onError` never stops the other batches or receipts. A rotated pair's previous access token stays valid until it expires (15 min);
`revoke` ends the whole device login at once, and `AppTokenStore.rotate` must be atomic.

Messages say "Uncage" / "Needs your attention" (or "Run finished" / "Run failed") with
`data: { deepLink, sessionId, kind }`, Android `channelId` (default `uncage`), and `collapseId` + `tag`
set to the session id so a session keeps one notification. Batches of 100; tickets are kept and their
receipts fetched after `receiptDelayMs` (default 15 min).

## App tokens (React Native, extension)

`@uncage/hub/app-tokens` is a reference for bearer auth where cookies do not work: Web Crypto only,
random 256-bit tokens stored as SHA-256, 15 min access / 30 day refresh. Refresh rotates; a refresh
token presented twice revokes the whole device login.

```ts
import { createAppTokens, memoryAppTokenStore } from '@uncage/hub/app-tokens';
const tokens = createAppTokens({ store: memoryAppTokenStore(), onRevoke: ({ tokenId }) => unbindPush(tokenId) });
createHub({ ...opts, getUser: async (req) => (await cookieUser(req)) ?? (await tokens.verify(req)) });
// your sign-in route: const pair = await tokens.issue(user.id, { name: 'Pixel' });
// POST /token/refresh: await tokens.refresh(body.refreshToken)
// POST /token/revoke: with a valid access token, await tokens.revoke(user.tokenId, { userId: user.id });
//   with only { refreshToken } (the access token expired offline), await tokens.revokeByRefreshToken(body.refreshToken)
```

`revoke(tokenId, { userId })` touches only that user's login (`AppTokenStore.revokeFamily` gets the
user and must honour it); `revokeByRefreshToken` ends the login a refresh token belongs to, rotated or
expired included, so a sign-out still works when the access token has expired.

Implement `AppTokenStore` on your database for production; `memoryAppTokenStore` is for tests and a
single process.

## Entries

- `@uncage/hub`: `createHub`, `postgresHubStore`, `memoryBus`, `pollBus`, `postgresBus`,
  `defineTool`, store types. Web-standard only (checked at build).
- `@uncage/hub/s3`, `@uncage/hub/push-expo`, `@uncage/hub/app-tokens`: Web-standard only (checked at build).
- `@uncage/hub/node`: `toNodeHandler`, `attachWebSocket`, `redisBus`, `startSweeping`,
  `pgliteHubStore`, `pglitePool`, `pgliteListen`. `ws`, `ioredis`, `@electric-sql/pglite` and `pg` are
  optional peers, loaded only when used.

MIT licensed. Docs: https://uncage-dev.vercel.app/docs/
