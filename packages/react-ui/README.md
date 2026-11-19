# @uncage/react-ui

The default Uncage chat UI for React 19, in the Kumi look (warm paper canvas, ink primary buttons,
unboxed tool steps, an amber approval card): `<AgentChat>` gives you a session sidebar, the
conversation with streaming Markdown, tool steps, Allow / Deny approval cards, Stop, and a
Claude Code–style composer whose controls all go to the hub: model, effort, permission tier,
attachments (button, drag and drop, paste), browser voice input and a "N running" chip.

> 1.0 is in development (`1.0.0-next`), built on [`@uncage/react`](https://www.npmjs.com/package/@uncage/react)
> 1.0 and [`@uncage/client`](https://www.npmjs.com/package/@uncage/client). The 0.4 local-daemon
> setup (`@uncage/server`, `uncage serve`) and device-code approval (`<ApproveDevice>`) are gone;
> see [Changes from 0.4](#changes-from-04).

```sh
npm i @uncage/react-ui @uncage/react @uncage/client
```

```tsx
'use client';
import { createUncageClient } from '@uncage/client';
import { AgentChat } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

const client = createUncageClient({ baseUrl: '/uncage' }); // where your site mounts @uncage/hub

export default function Page() {
  return (
    <div style={{ height: '100vh' }}>
      <AgentChat client={client} starterPrompts={['Summarize this repo']} />
    </div>
  );
}
```

With `client`, the chat makes its own store with the web adapters (`webAdapters()` from
`@uncage/react/web`: a hidden tab pauses streams, the last session and drafts are kept in
`localStorage`, images get previews). Without it, render `<AgentChat>` inside your own
`<UncageProvider>` (it then uses that store).

## Props

| Prop | Default | |
| --- | --- | --- |
| `client` | — | An `@uncage/client`; or omit it inside `<UncageProvider>`. |
| `adapters` | `webAdapters()` | Platform adapters for the chat's own store. |
| `sessionId` | the remembered one | Open this session (follows changes of the prop). |
| `onSessionChange(id)` | — | The open session changed (`undefined`: a new session is being started). Use it to route. |
| `machineId` | first online computer | The computer new sessions start on (the header's picker changes it). |
| `defaultRuntime` | first available | Runtime preselected for new sessions. |
| `sessionStartTimeoutMs` | `60000` | How long a new session's first send waits for its computer to confirm the session before saying it was not sent (with Retry). |
| `locale` | `'en'` | `'en'` or `'zh-CN'` (strings new in 1.0 are English in `zh-CN` for now). |
| `theme` | `'auto'` | `'light'`, `'dark'` or `'auto'` (follows the OS). |
| `sidebar`, `showTools` | `true` | Show the session list; show tool steps. |
| `starterPrompts` | `[]` | Buttons on the empty state; one starts a session with that prompt. |
| `components` | — | Replace `UserMessage`, `AssistantMessage`, `ToolSteps`, `ApprovalCard`, `Composer`, `EmptyState`. |

Restyle with the `--uncage-*` CSS variables; every class uses the `uc-` prefix.

## What each control does

- **New session.** With no session open, the empty state lists the computer's runtimes. The first
  send creates the session on that computer and runtime; the prompt and picked files move to it at
  once (the files start uploading), and once the computer confirms the session the chosen model,
  effort and tier are applied and the prompt is sent. While the computer confirms, the conversation
  says "Waiting for <computer> to start the session…". If the computer refuses the session, or has
  not confirmed it within `sessionStartTimeoutMs`, the conversation says the message was not sent
  and offers **Retry**: it sends the same prompt, files, model, effort and tier (waiting again, or
  on a new session when the computer refused). The model and effort are saved on the session as
  soon as the computer confirms it, even when the send gave up waiting.
- **Model / Effort.** Lists what the runtime reports (`capabilities.models`, `capabilities.efforts`);
  hidden when it reports none. "Default" clears the setting. A change is `updateSettings` on the hub
  and applies from the next run ("Applies to the next run" while one is going on).
- **Permissions.** `Read only` (`read`), `Edit files` (`write`, the default) and `Full access`
  (`grant`), up to the site's `maxPermission`. A tier the runtime has no exact native mode for is
  marked **not exact**. `Full access` asks for confirmation and shows a banner while chosen. The
  tier goes with the next run.
- **Attach.** "+", drag and drop or paste. Files upload to the session at once (a chip with a
  spinner, then the size; a red chip and a caption when the hub refused one, e.g. over its 25 MB
  limit). At most 20 per message. An image-only runtime gets `accept="image/*"` and refuses other
  files with a caption; files over the runtime's `maxBytes` are refused before upload. A runtime
  that takes no attachments keeps "+" disabled with the reason ("Claude Code doesn't accept
  attachments."). The sent message shows its files as download links.
- **Send / Stop.** Enter sends, Shift+Enter is a newline, IME composition is respected. Stop cancels
  the run on the hub. A refused send keeps the text and says why under the box.
- **Approvals.** The amber card shows the command (or path, host, URL) and the description; Allow
  once / Deny go to the hub, and the card becomes one line ("Allowed", "Denied — …", "Approval
  expired") when the decision lands. Enter on the focused card allows.
- **Tool steps.** "N steps · 12s" with a thin thread of steps, open while the run goes on. A step
  whose output the agent spilled to a file (over 256 KB) links to it: **Full output (3.0 MB)**
  (`client.fileUrl`, a download).
- **Connection.** "Reconnecting…" while the stream retries; "Offline — updates are paused." (after
  repeated failures) or "Updates stopped — …" (refused) with **Retry**.

**No silent downgrade.** An unavailable runtime is shown disabled with its `reason` and `hint`, and
a session on it disables the composer with them. A computer whose OS sandbox is `weak` or `none`
shows **Weaker isolation on this computer**; a computer that does not report its runtimes (an older
agent) shows **Runtime status unknown** (and the agent decides). An offline computer disables the
composer with "Your computer is offline. Waiting for it to reconnect…".

## Building blocks

`AgentChat`, `SessionSidebar`, `ConversationHeader`, `MessageList`, `UserMessage`,
`AssistantMessage`, `ToolSteps`, `ApprovalCard`, `RunStatusBar`, `ConnectionBanner`, `Composer`,
`EmptyState`, `RuntimeSelector`, `RuntimeIcon`, `MachineStatus`, `Markdown`, `UncageUIProvider`.
Outside `<AgentChat>` they act on the store's selected session (`useSessions().select`). Model
output is rendered as GFM Markdown with raw HTML inert, unsafe URLs dropped and remote images shown
as links.

`ConnectMachine` and `CopyCommand` remain from 0.4 and are replaced by the 1.0 pairing UI.

## Demo

`pnpm --filter @uncage/react-ui build && pnpm --filter @uncage/react-ui demo` serves `<AgentChat>`
against a real in-process hub (PGlite) and a scripted agent from `@uncage/testkit` on one origin.

## Changes from 0.4

- Built on `@uncage/react` 1.0: `<AgentChat client>` (or inside `<UncageProvider>`), sessions run on
  a computer and runtime; the last session is remembered through the storage adapter
  (`persistSession` is gone).
- Permission modes (`default` / `acceptEdits` / `plan` / `bypassPermissions`) became the three tiers
  `read` / `write` / `grant`; `UNCAGE_ALLOW_BYPASS` is gone.
- Removed: `<ApproveDevice>` (computers pair instead of approving a device code),
  `<AgentOutdatedNotice>`, the local-daemon mode. Component props take 1.0 items
  (`UserMessageItem`, `AssistantMessageItem`, `ToolItem`, `ApprovalItem` from `@uncage/react`).
- New: "Full output" links for spilled tool output, "not exact" tiers, "Weaker isolation on this
  computer", "Runtime status unknown", Retry on a stopped stream.

---

Part of **Uncage** — bring Claude Code (and Codex) into your own app with approvals, streaming and
a ready-made UI. MIT licensed.
