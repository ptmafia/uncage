# @uncage/client

The Uncage 1.0 client for browsers, React Native and browser extensions: typed calls to the hub's
browser API and a resumable session event stream. One Web-standard transport (only `fetch`,
streams and `TextDecoder`, with fallbacks for Hermes), no runtime dependencies, about 12 KB
minified. Most apps use it through [`@uncage/react`](https://www.npmjs.com/package/@uncage/react);
use it directly for Vue, Svelte, vanilla JS or scripts.

> 1.0 is in development (`1.0.0-next`). This package does not carry the 0.x API: `health`,
> `runtimes`, `snapshot`, `listActiveRuns`, `installInfo` and device-code approval
> (`lookupDevice` / `decideDevice`) are gone. Computers connect by pairing (`pairInfo` /
> `approvePair`) or a connect ticket (`issueTicket`).

```sh
npm i @uncage/client
```

## Create a client

```ts
import { createUncageClient } from '@uncage/client';

// baseUrl is the hub's mount (`createHub({ basePath })`), absolute or same-origin.
const client = createUncageClient({ baseUrl: '/uncage' });
```

| Option | Default | |
| --- | --- | --- |
| `baseUrl` | (required) | The hub base, e.g. `https://site.com/uncage` or `/uncage`. Routes are `<baseUrl>/api/...`. |
| `fetch` | global `fetch` | React Native: pass `fetch` from `expo/fetch` so event streams have a readable body. |
| `headers` | none | `() => Record<string, string>` (may be async), awaited before every request and stream attempt, e.g. `{ authorization: 'Bearer <app token>' }` in a native app or extension. |
| `credentials` | the platform's | Passed to every fetch. Browsers on the site's own origin send the user's cookie by default; use `'include'` for a hub on another origin. |
| `requestTimeoutMs` | `30000` | Deadline for one-off REST calls, including header lookup and response decoding. `0` disables it. |
| `uploadTimeoutMs` | `120000` | Deadline per upload attempt. `0` disables it. |
| `transport` | `'auto'` | `'auto'`: SSE over fetch, long-poll when SSE cannot work. `'sse'` / `'poll'`: only that one. |

The hub identifies the user with your site's `getUser(req)`: a session cookie in the browser, or the
headers you pass (bearer app tokens from `@uncage/hub/app-tokens` for RN and extensions).

## API

| Method | Route (under `<baseUrl>/api`) | Returns |
| --- | --- | --- |
| `machines()` | `GET /machines` | `MachineView[]`: the user's computers (`online`, `runtimes` with `available` / `reason` / `hint`, `grant`) |
| `revokeMachine(id)` | `POST /machines/:id/revoke` | — (the computer is disconnected at once) |
| `listSessions()` | `GET /sessions` | `SessionView[]` |
| `createSession({ machineId, runtime, title? })` | `POST /sessions` | `SessionView` (`status: 'pending'` until the computer confirms; then `ready`) |
| `updateSettings(sessionId, { model?, effort?, … })` | `POST /sessions/:id/settings` | `SessionView` (a value sets, `null` clears; refused 400 when the runtime does not offer it) |
| `startRun(sessionId, { prompt, permission?, attachments?, idempotencyKey? })` | `POST /sessions/:id/runs` | `RunView` (`queued`; progress arrives as events) |
| `cancelRun(runId)` | `POST /runs/:id/cancel` | `RunView` |
| `decide(approvalId, 'allow' \| 'deny', machineId?)` | `POST /approvals/:id/decision` | `ApprovalView` |
| `uploadFile(sessionId, file, { signal?, idempotencyKey? })` | `POST /sessions/:id/files` | `FileView` (attach its `id` in `startRun({ attachments })`) |
| `fileUrl(fileId, { inline? })` | `GET /files/:id` | a URL (downloads are `attachment` unless `inline`) |
| `pairInfo({ challenge, callback, state })` | `GET /pair?challenge&callback&state` | `PairInfoResponse`: site origin, manifest, signed-in account (for the pair page) |
| `approvePair({ challenge, callback, state })` | `POST /pair/approve` | `{ redirect }`: navigate there (the agent's loopback callback) |
| `issueTicket()` | `POST /pair/tickets` | `{ ticket, issuedAt?, expiresAt, command, warning }` for a computer without a browser |
| `siteInfo()` | `GET /site` | `{ origin, manifest, manifestHash }` (cap permission tiers by `manifest.maxPermission`) |
| `subscribe(sessionId, handlers, { after? })` | `GET /sessions/:id/events` | a `Subscription` (below) |

POSTs send `content-type: application/json` (the hub's CSRF guard refuses anything else from a
browser). Uploads send the raw file instead, with `x-uncage-upload: 1`, `x-uncage-filename`
(URI-encoded), `idempotency-key` and the file's media type (`image/jpg` and an empty type are
corrected; an empty type falls back by extension). The hub limits a file to 25 MiB by default
(`413 file_too_large`) and a run to 20 attachments; it sanitizes file names.

REST calls accept a final `{ signal }` option. A caller abort rejects with the signal's reason.
A deadline rejects with `UncageClientError` with `code: 'timeout'` and `terminal: false`.
Subscriptions use their own connection and idle watchdogs.

**Retries are safe where they happen.** `startRun` and `uploadFile` carry an idempotency key
(generated with `crypto.randomUUID()` when you pass none) and retry up to 3 times, with the same
key, on a network error or 502 / 503 / 504; the hub answers a replay with the same run or file.
Nothing else is retried.

**Errors.** Request failures use `UncageClientError` with `code` (the hub's code such as
`session_busy`, `not_found`, `grant_denied`, `file_too_large`, or the client's own
`network_error`, `http_error`, `timeout`, `invalid_response`, `headers_failed`,
`stream_unsupported`, `offline`), `message`, `status` (when there was a response), `details`, and
`terminal`: true when trying again unchanged will not help (a 4xx other than 408 / 429).

## Events

```ts
const sub = client.subscribe(session.id, {
  onEvent(e) {
    if (e.type === 'message.delta') append((e.payload as { text: string }).text);
  },
  onState(s) {
    banner(s); // connecting | live | polling | reconnecting | paused | offline | failed
  },
  onError(err) {
    if (err.terminal) showRetryButton(() => sub.reconnect());
  },
}, { after: 0 });
// sub.cursor: seq of the last delivered event; sub.pause() / sub.resume() / sub.reconnect() / sub.close()
```

Each event is `{ seq, sessionId, runId?, type, v, at, payload }` (`HubEvent`). The client delivers
every event after the cursor exactly once, in `seq` order, deduplicated by `seq`. Types it does not
know (a newer hub) are delivered too; switch on `type` and ignore the rest. A malformed event is
dropped with one console warning. A throwing `onEvent` is reported (console and a rethrow on a
microtask) but does not stop the stream.

### Transport

- **SSE over fetch.** `GET …/events?after=<cursor>` with `Accept: text/event-stream` and
  `Last-Event-ID: <cursor>`; state `live`.
- **The hub ends each stream on purpose** after `streamMaxMs` (4 min by default, under platform
  response limits). The client resumes from the cursor at once, with no backoff and no state change.
- **Long-poll fallback.** When the platform has no streaming body (`res.body` null or without
  `getReader`, e.g. older React Native fetch) or SSE fails twice in a row, the client switches to
  JSON long-poll on the same endpoint: `?after=<cursor>&wait=25`; state `polling`. A hub that
  ignores `wait` and answers at once is paced to about one request a second. Once the client
  switches to long-poll, `resume()` keeps polling and `reconnect()` probes SSE again.
- **Failures** (network errors, 5xx, 429, a stream silent for 45 s, no response headers in 15 s, a
  long-poll unanswered for 45 s) back off 0.5 s doubling to 30 s with ±25% jitter; state
  `reconnecting`. The first error of a streak goes to `onError` with `terminal: false`.
- **Terminal states.** 401 / 403 / 404 stop at once in `failed` (`onError` with the hub's code,
  `terminal: true`; nothing is retried). 10 consecutive failures stop in `offline` (`onError` code
  `offline`). There is never an unbounded reconnect loop; `reconnect()` starts again from the
  cursor (failure count reset, SSE tried again).
- **`pause()`** closes the stream or poll (state `paused`); **`resume()`** continues from the
  cursor. A dropped connection mid-message resumes from the last `seq`, so text rebuilt from
  `message.delta` equals `message.completed.text`.

## React Native

The same package runs in React Native (Hermes) and browser extensions; it needs no `EventSource`,
`window.location`, `localStorage` or `crypto.randomUUID` (UTF-8 decoding and UUIDs have built-in
fallbacks).

```ts
import { fetch as expoFetch } from 'expo/fetch';

const client = createUncageClient({
  baseUrl: 'https://site.com/uncage',
  fetch: expoFetch as unknown as typeof fetch, // streaming bodies → SSE; without it the client long-polls
  headers: async () => ({ authorization: `Bearer ${await appToken()}` }),
});
```

- Call `sub.pause()` when the app goes to the background and `sub.resume()` when it returns
  (`@uncage/react/native` does this with `AppState`).
- `uploadFile` accepts a picked file reference `{ uri, name, type }` (`RNFile`, e.g. from
  expo-image-picker). It is read with the global `fetch(uri)`: `file://` works; copy `content://`
  URIs to the cache directory first.
- `fileUrl()` carries no credentials: with bearer headers, download with
  `fetch(client.fileUrl(id), { headers })` instead of handing the URL to an `<Image>`.

React Native and extension support is a preview in 1.0: not yet verified on a device.

## Types

The protocol types this API uses (`HubEvent`, `MachineView`, `SessionView`, `RunView`,
`ApprovalView`, `FileView`, `RunPermission`, `PairInfoResponse`, `TicketIssueResponse`,
`SiteInfoResponse`, `RuntimeView`, `ErrorBody`, …) are re-exported, so apps need no direct
`@uncage/protocol` dependency. `parseSSE(stream)` (an SSE parser with streaming UTF-8 decoding) and
the structural guards `isHubEvent` / `isErrorBody` are exported too.

---

Part of **Uncage** — bring Claude Code (and Codex) into your own app with approvals, streaming and
a ready-made UI. MIT licensed.
