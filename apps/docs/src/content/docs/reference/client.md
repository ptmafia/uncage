---
title: Browser client (1.0)
description: "@uncage/client in Uncage 1.0: the hub's browser API from a web page, React Native app or extension, and how the session event stream resumes, falls back to long-poll and stops."
---

> This page describes Uncage **1.0** (`1.0.0-next`). The package README has the full method table: [`@uncage/client`](https://github.com/ptmafia/uncage/blob/main/packages/client/README.md).

`@uncage/client` is the only transport your UI needs. It calls the hub's browser API under the hub's mount (`<baseUrl>/api/...`) and follows a session's event log. It uses only Web-standard APIs, so the same package runs in browsers, React Native (Hermes) and browser extensions.

```ts nocheck
import { createUncageClient } from '@uncage/client';

const client = createUncageClient({ baseUrl: '/uncage' }); // createHub({ basePath: '/uncage' })

const [computer] = await client.machines();
const session = await client.createSession({ machineId: computer.id, runtime: 'claude' });
const sub = client.subscribe(session.id, {
  onEvent: (e) => render(e),
  onState: (s) => setConnection(s),
  onError: (err) => err.terminal && showRetry(() => sub.reconnect()),
});
const file = await client.uploadFile(session.id, picked); // a File, or { uri, name, type } in React Native
await client.startRun(session.id, { prompt: 'Summarise this', attachments: [file.id] });
```

## Who the user is

The hub asks your site's `getUser(req)`. In the browser that is usually your session cookie: same-origin requests send it by default (pass `credentials: 'include'` for a hub on another origin). React Native apps and extensions pass a bearer app token with `headers: async () => ({ authorization: 'Bearer …' })`; it is awaited before every request and every stream attempt, so it can refresh.

## What it calls

| Area | Methods |
| --- | --- |
| Computers | `machines()`, `revokeMachine(id)` |
| Sessions and runs | `listSessions()`, `createSession()`, `updateSettings()` (model, effort; `null` clears), `startRun()`, `cancelRun()`, `decide(approvalId, 'allow' \| 'deny')` |
| Files | `uploadFile()` (25 MiB per file by default, at most 20 per run), `fileUrl(id, { inline? })` |
| Pairing | `pairInfo()` and `approvePair()` for the pair page, `issueTicket()` for a computer without a browser, `siteInfo()` |

`startRun` and `uploadFile` send an idempotency key (generated when you pass none) and retry a lost request with the same key, so a flaky network never starts a run or stores a file twice. Every failure is an `UncageClientError` with the hub's `code`, the HTTP `status` and `terminal` (true when retrying unchanged cannot help).

## How the event stream behaves

Events are delivered once each, in `seq` order, after the cursor you start from (`{ after }`, default 0). Event types the client does not know are delivered too.

| Situation | What the client does | State |
| --- | --- | --- |
| Normal | SSE over `fetch` with `Last-Event-ID` | `live` |
| The hub ends the stream on schedule (`streamMaxMs`, 4 min by default) | Reopens at once from the cursor | `live` |
| No streaming response body (older React Native, a buffering proxy), or SSE fails twice in a row | Long-polls the same endpoint with `?after=<seq>&wait=25` | `polling` |
| Network error, 5xx, 429, a stream silent for 45 s | Retries from the cursor after 0.5 s, doubling to 30 s, with jitter | `reconnecting` |
| 10 failures in a row | Stops; `onError` with code `offline` | `offline` |
| 401, 403 or 404 | Stops at once; `onError` with the hub's code | `failed` |
| `pause()` (app in the background) | Closes the stream or poll; `resume()` continues from the cursor | `paused` |

It never reconnects in an unbounded loop: `offline` and `failed` stay put until you call `reconnect()`, which starts again from the cursor and tries SSE again. Because resuming is by `seq`, a connection dropped in the middle of a reply loses nothing and repeats nothing: the text rebuilt from `message.delta` events equals `message.completed`'s text.

## React Native

Pass `fetch` from `expo/fetch` so event streams have a readable body (without it the client long-polls), pause the subscription when the app goes to the background and resume it in the foreground. A picked file `{ uri, name, type }` is read with the global `fetch(uri)`: `file://` works, copy `content://` URIs to the cache first. React Native remains a preview pending physical-device verification. The Chrome extension was verified in Chromium against a fake runtime. See [compatibility](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate).
