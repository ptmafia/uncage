---
title: React hooks (1.0)
description: "@uncage/react in Uncage 1.0: a headless store and hooks over @uncage/client, with web and React Native platform adapters."
---

> This page describes Uncage **1.0** (`1.0.0-next`). The package README has every field: [`@uncage/react`](https://github.com/ptmafia/uncage/blob/design/1.0/packages/react/README.md).

`@uncage/react` turns a session's event log into React state: the conversation as ordered items, the composer, approvals and the connection. It has no UI (that is `@uncage/react-ui`) and touches no `window`, `document` or React Native API itself; what differs between platforms comes in through adapters.

```tsx nocheck
import { UncageProvider, useSession, useComposer, useApprovals } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';

<UncageProvider baseUrl="/uncage" adapters={webAdapters()}>
  <Chat sessionId={id} />
</UncageProvider>;

function Chat({ sessionId }: { sessionId: string }) {
  const { items, activeRun, connection } = useSession(sessionId);
  const composer = useComposer(sessionId); // draft, addFiles, permission, model, send(), stop()
  const { pending, decide } = useApprovals(sessionId);
  // …
}
```

## Hooks

| Hook | What it gives you |
| --- | --- |
| `useMachines({ poll? })` | The user's computers, `refresh()`, `revoke(id)` |
| `useSessions()` | Sessions, the selected one (restored from storage), `select`, `create` |
| `useSession(id)` | `session`, `runs`, `items`, `activeRun`, `connection`, `error`; follows the log while mounted |
| `useComposer(id)` | Draft (kept in storage), attachments (uploaded as soon as they are added), model / effort (saved on the session), permission tier (capped by the site's `maxPermission`), `send()`, `stop()`, `canSend` |
| `useApprovals(id)` | Pending approvals and `decide(id, 'allow' \| 'deny')` |
| `useConnection(id?)` | Stream state (`live`, `polling`, `reconnecting`, `paused`, `offline`, `failed`) and `reconnect()` |

`items` are user messages, assistant messages, tool steps and approvals in log order. Streaming text is rebuilt from `message.delta` chunks keyed by message and chunk index (a repeated chunk is ignored) and replaced by `message.completed`'s text. When the agent spilled a large field to a file, the item keeps a preview and carries `file`, which `client.fileUrl(file.fileId)` downloads. Event types the package does not know are ignored.

## Adapters

| Adapter | Web (`@uncage/react/web`) | React Native (`@uncage/react/native`) |
| --- | --- | --- |
| Visibility | `webVisibility()`: a hidden tab pauses streams | `appStateVisibility(AppState)`: background closes streams and polling |
| Storage (last session, drafts) | `webStorage()`: `localStorage` | `asyncStorage(AsyncStorage)` |
| Files | `webFiles()`: `File`s, image previews | `nativeFiles()`: expo picker assets `{ uri, … }` |

When the app becomes visible again, every stream resumes from its last `seq`: nothing is missed and nothing repeats. Without adapters the store is always visible, keeps storage in memory and uploads `File`s or `{ uri, name, type }` as given.

React Native: pass `AppState` from `react-native` and AsyncStorage in (the package does not depend on React Native), and give the client `fetch` from `expo/fetch` so streams have a body. React Native support is a preview in 1.0, not yet verified on a device.
