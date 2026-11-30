# @uncage/react

Headless React 19 hooks and a framework-agnostic store for Uncage 1.0, on top of
[`@uncage/client`](https://www.npmjs.com/package/@uncage/client). Use them to build your own agent
UI; [`@uncage/react-ui`](https://www.npmjs.com/package/@uncage/react-ui) is built on them. The main
entry touches no DOM or React Native globals (a lint rule enforces it): platform behaviour comes
from injected adapters, with ready-made ones in `@uncage/react/web` and `@uncage/react/native`.

> 1.0 is in development (`1.0.0-next`). The 0.x hooks (`useRun`, `useMessages`, `useRuntimes`,
> `useAttachments`, `usePersistSession`, `useDeviceApproval`, drafts via `openDraft` /
> `commitDraft`, …) are gone; see [Changes from 0.4](#changes-from-04).

```sh
npm i @uncage/react
```

```tsx
import { UncageProvider, useSession, useComposer, useApprovals } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';

export default function App() {
  return (
    <UncageProvider baseUrl="/uncage" adapters={webAdapters()}>
      <Chat sessionId="ses_…" />
    </UncageProvider>
  );
}

function Chat({ sessionId }: { sessionId: string }) {
  const { items, activeRun, connection } = useSession(sessionId);
  const composer = useComposer(sessionId);
  const { pending, decide } = useApprovals(sessionId);
  // render items; composer.setDraft / addFiles / send / stop; decide(id, 'allow' | 'deny')
}
```

## Provider and store

`<UncageProvider>` takes one of `store` (yours; you dispose it), `client` (an `@uncage/client`
instance) or `baseUrl` (the hub mount, e.g. `/uncage`), plus `adapters`. Set `userId` to the
authenticated account's stable ID to persist drafts and the last session. Changing `userId`
creates a fresh store. The provider reads `client`, `baseUrl` and `adapters` when it creates a store.

`createUncageStore(client, adapters?, { userId }?)` is the same store without React: `getState()`,
`subscribe(fn)` (called once per burst of changes), `actions`, `ready` (the last session id has been
read from storage), `flushDrafts()`, `dispose()`.

| Adapter | Shape | Default |
| --- | --- | --- |
| `visibility` | `{ visible(): boolean; subscribe(cb: (visible) => void): () => void }` | always visible |
| `storage` | `{ get(k): Promise<string \| null>; set(k, v): Promise<void>; clear?(prefix): Promise<void> }` for drafts and the last session | in memory |
| `files` | `{ toUploadable(ref): Promise<File \| { uri, name, type }>; preview?(file) }` | `File`s and `{ uri, name, type }` as given |
| `now` | `() => number` | `Date.now` |

While `visibility` says hidden, every session stream is paused (the stream or long-poll is closed)
and machine polling stops; when visible again each stream resumes from its cursor.

Call `await store.actions.clearLocal()` in the sign-out handler before discarding the store. It
clears the composer and selected session and waits for outstanding draft saves before deleting
stored values. `webStorage()` and `asyncStorage(AsyncStorage)` remove keys by account prefix.
Custom persistence adapters should implement `clear(prefix)` to remove values from prior visits.
Without `userId`, drafts and the selected session stay in memory.

## Hooks

| Hook | Returns |
| --- | --- |
| `useMachines({ poll? })` | `{ machines, loading, loaded, refresh, revoke(id) }`: the user's computers (`online`, `runtimes` with `available` / `reason` / `hint`, `outerSandbox`). `poll` (ms) refreshes while visible. |
| `useSessions()` | `{ sessions, loading, loaded, current, select(id), create({ machineId, runtime, title? }), refresh }`. `current` is restored from storage; `create` selects the new session. |
| `useSession(id)` | `{ session, runs, items, activeRun, connection, error, lastWarning, reconnect }`. Follows the session's event log while mounted (from the start of the log, then from the cursor). |
| `useComposer(id)` | `{ draft, setDraft, attachments, addFiles, removeAttachment, model, effort, permission, models, efforts, permissions, setModel, setEffort, setPermission, send, stop, canSend, canStop, uploading, sending, error }` |
| `useApprovals(id)` | `{ pending, deciding, decide(approvalId, 'allow' \| 'deny') }` |
| `useConnection(id?)` | `{ state, error, visible, reconnect }` (default: the selected session) |
| `useUncageError()` | `{ error, dismiss }`: the last failed action |
| `useUncageStore()`, `useStoreSelector(fn)` | the store, or one stable slice of its state |

**Items** are in `seq` order: `user` (the run's prompt, `permission`, `attachments`), `assistant`
(`text`, `streaming`), `tool` (`name`, `title`, `input`, `status`: `running` / `completed` /
`failed` / `declined`, `output`, `error`) and `approval` (`title`, `detail`, `state`: `pending`,
`allow`, `deny`, or `expired` when its run ended undecided). A field the agent spilled to a file
(more than 256 KB) keeps a preview, and the item carries `spilled` and `file: FileRef`: download it
with `client.fileUrl(file.fileId)`.

How events become state:

- `message.delta` chunks are keyed by `messageId` + `chunkIndex`: a repeated chunk is ignored and
  out-of-order chunks are put in order; `message.completed.text` replaces the accumulated text.
- A run that ends settles its streaming messages, running tools and pending approvals.
- Unknown event types and unreadable payloads are ignored (a newer hub is fine).

**Composer.** `addFiles(refs)` turns picker results into uploads with the file adapter and starts
uploading at once (at most 20 per run; the hub refuses files over its limit, 25 MiB by default, and
the attachment shows `status: 'error'`). `send()` waits for running uploads, then starts a run with
the draft, the files' ids and the chosen `permission`; it resolves `false` and sets `error` when
nothing was sent (an upload failed, a run is active, or the hub refused). `permissions` are the
tiers up to the site's `maxPermission`; `permission` defaults to `write` within that. `setModel` /
`setEffort` call `updateSettings` (`null` clears); `models` and `efforts` are what the session's
runtime reports (empty from an agent that has not reported them).

## Web: `@uncage/react/web`

`webAdapters()` = `webVisibility()` (`document.visibilityState`; a hidden tab pauses streams),
`webStorage(storage = localStorage)` (storage errors are ignored), `webFiles()` (`File`s; images
get an object-URL preview, revoked when the attachment goes). Also `useSpeechInput({ lang, onText })`
(browser dictation with the Web Speech API).

## React Native: `@uncage/react/native`

```tsx
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { fetch as expoFetch } from 'expo/fetch';
import { createUncageClient } from '@uncage/client';
import { UncageProvider } from '@uncage/react';
import { nativeAdapters } from '@uncage/react/native';

const client = createUncageClient({
  baseUrl: 'https://site.com/uncage',
  fetch: expoFetch as unknown as typeof fetch,
  headers: async () => ({ authorization: `Bearer ${await appToken()}` }),
});

<UncageProvider client={client} userId={account.id} adapters={nativeAdapters({ appState: AppState, storage: AsyncStorage })}>…</UncageProvider>;
```

- `appStateVisibility(AppState)`: `background` closes every stream and stops polling; returning to
  `active` resumes from each cursor. `inactive` (an iOS glance at Control Center) keeps streams.
- `asyncStorage(AsyncStorage)` keeps the last session and drafts.
- `nativeFiles()` takes expo-image-picker / expo-document-picker assets (`{ uri, fileName | name,
  mimeType | type }`); an image's `uri` is its preview. Copy `content://` URIs to the cache first.
- The package does not depend on `react-native`: you pass `AppState` and AsyncStorage in.
- React Native support is a preview in 1.0: not yet verified on a device.

## Changes from 0.4

- Built on the 1.0 client and protocol: sessions run on a computer (`machineId`, `runtime`), the log
  is read by `seq` cursor from the start (no snapshot, no active-run polling).
- Removed: `useRuntimes`, `useRun`, `useMessages`, `useRuntimeCapabilities` (see
  `useComposer().models` / `efforts` and `useMachines`), `useSessionSettings`, `useAttachments`,
  `useAttachmentUrl`, `useRunningSessions`, `usePersistSession` (use a storage adapter),
  `useDeviceApproval` (computers pair instead), `useReconnect` (`useConnection().reconnect`),
  drafts without a session.
- `useSpeechInput` moved to `@uncage/react/web`.

---

Part of **Uncage** — bring Claude Code (and Codex) into your own app with approvals, streaming and
a ready-made UI. MIT licensed.
