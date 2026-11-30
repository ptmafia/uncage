# @uncage/react

## 1.0.0-next.0

### Major Changes

- Uncage 1.0 rebuilds the Hub, agent, CLI, runtime adapters and browser clients on the 1.0 protocol. The CLI supports Local Mode with `uncage serve` and connects to sites with `uncage connect`. A site can run on Node with PostgreSQL and Redis, or run the Hub over HTTP in a serverless environment.

  This major version requires a fresh installation. Uninstall the 0.x agent and service, then pair each site again. Local agent state and the 0.x protocol do not carry over.

### Patch Changes

- Updated dependencies
  - @uncage/client@1.0.0-next.0
  - @uncage/protocol@1.0.0-next.0

## 1.0.0-next.0 (unreleased)

### Major Changes

- Rebuilt on `@uncage/client` 1.0 and protocol 1.0. `createUncageStore(client, { visibility?, storage?, files?, now? })`: the session log is replayed from `after=0` and then followed by cursor (no snapshot or active-run polling); streams are counted per session and paused while the visibility adapter says hidden, resumed from the cursor when visible; the storage adapter keeps the last session id and composer drafts; the file adapter turns picker results into uploads.
- Hooks: `useMachines`, `useSessions`, `useSession(id)` (`session`, `runs`, `items` in `seq` order, `activeRun`, `connection`, `error`), `useComposer(id)` (draft, attachments uploaded on add, model / effort via `updateSettings`, permission tier capped by the site, `send`, `stop`, `canSend`), `useApprovals(id)`, `useConnection`, `useUncageError`.
- Event reduction: `message.delta` chunks keyed by `messageId` + `chunkIndex` (duplicates ignored), `message.completed.text` replaces the text, spilled fields expose `file: FileRef` on the item, unknown types ignored.
- New subpaths: `@uncage/react/web` (`webVisibility`, `webStorage`, `webFiles`, `webAdapters`, `useSpeechInput`) and `@uncage/react/native` (`appStateVisibility(AppState)`, `asyncStorage`, `nativeFiles`, `nativeAdapters`; no `react-native` dependency). The main entry uses no DOM globals (enforced by ESLint).
- Removed (0.4 only): `useRuntimes`, `useRun`, `useMessages`, `useRuntimeCapabilities`, `useSessionSettings`, `useAttachments`, `useAttachmentUrl`, `useRunningSessions`, `usePersistSession`, `useDeviceApproval`, `useReconnect`, draft sessions (`openDraft` / `commitDraft`); `useSpeechInput` moved to `@uncage/react/web`.

## 0.4.0

### Minor Changes

- Uncage 0.4: React Native apps and browser extensions become entry points, and one installed agent serves every Uncage site. `@uncage/client` and `@uncage/react` run in React Native (async headers, native file uploads, `reconnect()`, device approval, storage-adapter session persistence); the hub adds `trustedOrigins`, HTTP device approval routes, `onAttention` with `expoPushNotifier`, and `installInfo.connectUrl`; the CLI adds one-click connect (`uncage://` handler, `uncage connect` with a native confirmation and site identity checks), `uncage dashboard`, and a QR code in `uncage setup`. Breaking for custom implementations: `UncageClient` requires `reconnect`, `lookupDevice` and `decideDevice`; `UncageStore` requires `client`; `PersistSessionMode` accepts a storage adapter and restores asynchronously.

### Patch Changes

- Updated dependencies
  - @uncage/client@0.4.0
  - @uncage/protocol@0.4.0

## 0.3.1

### Patch Changes

- @uncage/client@0.3.1
  - @uncage/protocol@0.3.1

## 0.3.0

### Minor Changes

- Uncage 0.3: the hub runs anywhere (traditional mode on a Node server, FaaS mode on Vercel, Cloudflare Workers and other Fetch platforms with only Postgres), computers connect over WebSocket or HTTPS streaming (connected protocol 2), any Agent Client Protocol agent can be offered (new `@uncage/runtime-acp`, auto-detected from the ACP registry with consent), and the one-command installer supports macOS, Linux and Windows. Breaking: `@uncage/hub` root is Web-standard (`toNodeHandler`, `attachWebSocket`, `pgliteHubStore` move to `@uncage/hub/node`), `createHub` requires `store`, `hub.handler` → `hub.fetch`, `hub.attach` → `attachWebSocket`, agents must be 0.3 or newer. See https://uncage-dev.vercel.app/docs/reference/migrate-from-0-2/

### Patch Changes

- Updated dependencies
  - @uncage/client@0.3.0
  - @uncage/protocol@0.3.0

## 0.2.0

- Local Mode fix: `<AgentChat>`-level hooks restore the last active session on reload (`?session=`).
- `useMachines()` auto-detects a hub; a local daemon's 404 keeps Local Mode unchanged.
