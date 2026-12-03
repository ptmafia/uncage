# @uncage/client

## 1.0.0

### Major Changes

- 3685c1f: Uncage 1.0 rebuilds the Hub, agent, CLI, runtime adapters and browser clients on the 1.0 protocol. The CLI supports Local Mode with `uncage serve` and connects to sites with `uncage connect`. A site can run on Node with PostgreSQL and Redis, or run the Hub over HTTP in a serverless environment.

  This major version requires a fresh installation. Uninstall the 0.x agent and service, then pair each site again. Local agent state and the 0.x protocol do not carry over.

### Patch Changes

- Updated dependencies [3685c1f]
  - @uncage/protocol@1.0.0

## 1.0.0-next.0

### Major Changes

- Uncage 1.0 rebuilds the Hub, agent, CLI, runtime adapters and browser clients on the 1.0 protocol. The CLI supports Local Mode with `uncage serve` and connects to sites with `uncage connect`. A site can run on Node with PostgreSQL and Redis, or run the Hub over HTTP in a serverless environment.

  This major version requires a fresh installation. Uninstall the 0.x agent and service, then pair each site again. Local agent state and the 0.x protocol do not carry over.

### Patch Changes

- Updated dependencies
  - @uncage/protocol@1.0.0-next.0

## 1.0.0-next.0 (unreleased)

### Major Changes

- Rebuilt on the Uncage 1.0 hub browser API (`<baseUrl>/api/...`; `baseUrl` is the hub mount, e.g. `/uncage`, and is required). New: `machines`, `revokeMachine`, `listSessions`, `createSession`, `updateSettings`, `startRun` (attachments, permission, idempotency key generated and reused on retry), `cancelRun`, `decide(approvalId, 'allow' | 'deny', machineId?)`, `uploadFile` (raw body with `x-uncage-upload`, `x-uncage-filename`, `idempotency-key`; browser `File` or React Native `{ uri, name, type }`), `fileUrl`, `pairInfo`, `approvePair`, `issueTicket`, `siteInfo`. Options: `credentials`, `transport: 'auto' | 'sse' | 'poll'`.
- One transport: SSE over a fetch stream (`Last-Event-ID`), resumed from the cursor at once when the hub ends a stream; JSON long-poll (`?after=&wait=25`) when the platform has no streaming body or SSE fails twice in a row; 401 / 403 / 404 are terminal (`failed`); network failures back off 0.5 s → 30 s with jitter and stop in `offline` after 10 in a row (`reconnect()` resumes). `subscribe` returns a `Subscription` (`close`, `pause`, `resume`, `reconnect`, `cursor`); states `connecting | live | polling | reconnecting | paused | offline | failed`.
- `UncageClientError` is `{ code, message, status?, terminal, details? }`; events are protocol 1.0 `HubEvent`s (`seq`, unknown types delivered).
- Removed (0.4 only): `health`, `runtimes`, `snapshot`, `listActiveRuns`, `installInfo`, `lookupDevice`, `decideDevice`, `uploadAttachment`, `attachmentUrl`, client-wide `reconnect`, `STREAM_RECONNECT_EVENT`, `ERROR_REASONS`, `isUncageEvent`.

## 0.4.1

### Patch Changes

- 2297f9b: Security fixes.

  **Behaviour change, check before upgrading:** `<ApproveDevice>` and `useDeviceApproval` now treat every code as coming from a link unless you pass `source: 'typed'`. For such a code, Approve stays disabled (and `approve()` does nothing, with one `console.warn`) until the user typed the code's last 4 characters. If you render your own approve screen with `useDeviceApproval`, show the warning, the request time and IP, and an input wired to `confirmation.setTyped`, or Approve will never work. Pass `source: 'typed'` only for a code the user typed on your page, never based on the URL.

  - **Device-approval phishing (high).** Anyone could run `uncage setup` against a site on their own computer and send a user the `/device?code=` link; approving it linked the sender's computer to the user's account. The hub now stores the requesting client IP (store migration 10; `null` when the hub has no trusted client IP) and `lookupDevice` / `GET /device/lookup` return `requestedAt` and `requestIp`. The approve UI warns, shows the request time and the IP as seen by the server, labels the name and OS as reported by the computer, hides the code's last 4 characters (masked from the compacted code) and enables Approve only after the user typed them. A link code that is not exactly `ABCD-EFGH` / `ABCDEFGH` is refused as "not a valid link" without a lookup. The hub drops a reported computer name or OS that contains the code's last 4 characters and strips control characters from both. Deny stays one click.
  - **Push notifications leaked conversation content (medium).** `expoPushNotifier` / `defaultPushMessage` now send generic text ("An approval needs you", "A run finished", "A run failed") plus the deep-link data. Session and approval titles (often shell commands or paths) are included only with `includeContent: true`.
- Updated dependencies [2297f9b]
  - @uncage/protocol@0.4.1

## 0.4.0

### Minor Changes

- Uncage 0.4: React Native apps and browser extensions become entry points, and one installed agent serves every Uncage site. `@uncage/client` and `@uncage/react` run in React Native (async headers, native file uploads, `reconnect()`, device approval, storage-adapter session persistence); the hub adds `trustedOrigins`, HTTP device approval routes, `onAttention` with `expoPushNotifier`, and `installInfo.connectUrl`; the CLI adds one-click connect (`uncage://` handler, `uncage connect` with a native confirmation and site identity checks), `uncage dashboard`, and a QR code in `uncage setup`. Breaking for custom implementations: `UncageClient` requires `reconnect`, `lookupDevice` and `decideDevice`; `UncageStore` requires `client`; `PersistSessionMode` accepts a storage adapter and restores asynchronously.

### Patch Changes

- Updated dependencies
  - @uncage/protocol@0.4.0

## 0.3.1

### Patch Changes

- @uncage/protocol@0.3.1

## 0.3.0

### Minor Changes

- Uncage 0.3: the hub runs anywhere (traditional mode on a Node server, FaaS mode on Vercel, Cloudflare Workers and other Fetch platforms with only Postgres), computers connect over WebSocket or HTTPS streaming (connected protocol 2), any Agent Client Protocol agent can be offered (new `@uncage/runtime-acp`, auto-detected from the ACP registry with consent), and the one-command installer supports macOS, Linux and Windows. Breaking: `@uncage/hub` root is Web-standard (`toNodeHandler`, `attachWebSocket`, `pgliteHubStore` move to `@uncage/hub/node`), `createHub` requires `store`, `hub.handler` → `hub.fetch`, `hub.attach` → `attachWebSocket`, agents must be 0.3 or newer. See https://uncage-dev.vercel.app/docs/reference/migrate-from-0-2/

### Patch Changes

- Updated dependencies
  - @uncage/protocol@0.3.0

## 0.2.0

- Local Mode fixes: protocol types are re-exported and browser validation uses a lightweight structural guard instead of zod (smaller bundle).
- `client.machines()`, `installInfo()`, `revokeMachine()` and `createSession({ machineId })`. Note: `UncageClient` gains three required methods; custom client implementations must add them.
