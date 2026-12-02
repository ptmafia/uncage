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
`@uncage/react/web`). A hidden tab pauses streams, images get previews, and `userId` enables
account-scoped persistence for the last session and drafts. To clear those values on sign-out,
render `<AgentChat>` inside your own
`<UncageProvider>` (it then uses that store).

## Props

| Prop | Default | |
| --- | --- | --- |
| `client` | — | An `@uncage/client`; or omit it inside `<UncageProvider>`. |
| `adapters` | `webAdapters()` | Platform adapters for the chat's own store. |
| `userId` | — | A stable account ID for drafts and the last session. |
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
| `install` | — | `{ install, windows?, connectUrl? }`: your installer commands, shown in "Connect your computer" for a computer without the Uncage CLI. |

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
  spinner, then the size; a red chip and a caption when the hub refused one, e.g. over its 25 MiB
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

## Pairing and computers

With no computer on the account, the empty state is **Connect your computer**: the command
`uncage connect <your site>` (copy button), your installer when `install` is given, a live
"Waiting for your computer…" → "Connected: <name>" row, and **That computer has no browser (SSH
server, CI, WSL)?**, which opens the headless ticket flow. The header's computer menu has "Connect
another computer…" (the same flow in a dialog).

> `uncage connect` is the command of the 1.0 `uncage` CLI, which arrives in phase 6 of the rebuild
> and is not released yet (the 0.x CLI cannot pair with a 1.0 site). Until then a computer pairs
> through `connectLoopback` / `connectTicket` in `@uncage/agent`, as
> [`examples/web-chat/e2e/stack.ts`](../../examples/web-chat/e2e/stack.ts) does.

```tsx
import { ConnectHeadless, MachineList, PairPage } from '@uncage/react-ui';

// <basePath>/pair — the page `uncage connect <site>` opens in the computer's browser.
<PairPage client={client} params={Object.fromEntries(new URLSearchParams(location.search))} switchAccountHref="/logout" />

// Settings → Computers. `highlight`: the computer from the post-connect notification
// (`?disconnect=<id>`, or the hub's `<basePath>/machines/<id>/disconnect` link).
<MachineList client={client} highlight={params.get('disconnect') ?? undefined} />

// A headless computer (SSH server, CI, WSL, remote dev machine).
<ConnectHeadless client={client} />
```

- **`<PairPage client params switchAccountHref? onRedirect? onCancel? locale? theme?>`** — the
  loopback pair page (RFC 8252). Shows **Signed in as <label or id>** (`getUser`'s `label`) with a
  "Switch account" link, the site origin, and what the manifest lets the site ask of the computer
  (files: its workspace folder; network allow list; shell; site tools; skills; the most it can ask
  for). **Connect this computer** calls `approvePair`; the hub answers with a one-time
  `http://127.0.0.1:<port>/cb?code=…&state=…` redirect, followed with `onRedirect(url)` (default
  `location.assign`). The hub accepts no other callback: a `localhost`, IPv6 or remote callback, a
  malformed challenge and so on are shown as the hub's error ("The callback must be
  http://127.0.0.1:<port>/cb"), with no button. Cancel approves nothing. Serve it on your own
  origin behind your sign-in and refuse framing (`Content-Security-Policy: frame-ancestors 'none'`).
- **`<ConnectHeadless client? pollMs? onConnected? locale? theme?>`** — **Connect a headless
  computer** issues a ticket (`issueTicket`: single use, 10 minutes, bound to the account) and shows
  `uncage connect <site> --ticket …` with a copy button, the warning **Do not send this command to
  anyone, including support.** in an amber block, and a countdown. The countdown is the 10-minute
  TTL counted on the browser's clock from the request (the hub's `expiresAt` is never compared with
  the browser's clock, which may disagree with the hub's). It polls `machines()` every 3 s until
  then and for 30 s after (`TICKET_GRACE_MS`), so an exchange just before expiry still shows, and
  only then says "This command expired… Nothing was connected" (with "Create a new command"). A
  computer that joined by ticket since then replaces the command with the notice **“<name>” (<os> ·
  <ip>) connected just now. Not you? Disconnect** (`<NewMachineNotice>`; the agent-chosen name is
  set apart from the hub's OS and IP); Disconnect revokes it at once.
- **`<MachineList client? highlight? pollMs? onDisconnected? locale? theme?>`** — every computer:
  name, online / "Offline · seen …" / "Not connected yet" (paired, its agent has not called the hub:
  `MachineView.awaitingAgent`), OS, IP, how it connected ("Connected from its browser" /
  "Connected with a ticket"), the date added, its grant ("Access confirmed", "Waiting for
  confirmation" with the `uncage sites accept <site>` hint, "Not confirmed yet") and
  `<RuntimeAvailability>` for its runtimes. **Disconnect** asks to confirm, then revokes. A
  `highlight` id that is no longer on the account says so.
- **`<RuntimeAvailability runtimes>`** — read-only runtimes of a computer: Ready / Sign-in needed /
  Unavailable with the `reason` and `hint`, **Weaker isolation on this computer** for a `weak` or
  `none` OS sandbox, **Runtime status unknown** when the computer does not report them (or, with
  `awaitingAgent`, that they show once its agent starts).
- **`<RuntimeSelector machineId value onChange>`** (new-session flow) disables an unavailable
  runtime and explains it with the same `reason` / `hint`.

`PairPage` and `ConnectHeadless` take a `client` or use the enclosing `<UncageProvider>`'s;
`MachineList` makes its own store from `client` or uses the enclosing one (so it shares the
computer list with the chat).

## Building blocks

`AgentChat`, `SessionSidebar`, `ConversationHeader`, `MessageList`, `UserMessage`,
`AssistantMessage`, `ToolSteps`, `ApprovalCard`, `RunStatusBar`, `ConnectionBanner`, `Composer`,
`EmptyState`, `RuntimeSelector`, `RuntimeIcon`, `MachineStatus`, `Markdown`, `UncageUIProvider`,
and for pairing `PairPage`, `ConnectMachine`, `ConnectHeadless`, `NewMachineNotice`,
`MachineList`, `RuntimeAvailability`, `CopyCommand`.
Outside `<AgentChat>` they act on the store's selected session (`useSessions().select`). Model
output is rendered as GFM Markdown with raw HTML inert, unsafe URLs dropped and remote images shown
as links.

## Demo

`pnpm --filter @uncage/react-ui build && pnpm --filter @uncage/react-ui demo` serves `<AgentChat>`
against a real in-process hub (PGlite) and scripted agents from `@uncage/testkit` on one origin.
Also: `/uncage/pair?challenge=…&callback=http://127.0.0.1:<port>/cb&state=…` (pair page),
`/machines` (machine list; a second computer is paired by a real ticket exchange and reports a
weakly isolated runtime), `/headless` (ticket flow), `/?user=u2` (a user with no computer).

## Changes from 0.4

- Built on `@uncage/react` 1.0: `<AgentChat client>` (or inside `<UncageProvider>`), sessions run on
  a computer and runtime; the last session is remembered through the storage adapter
  (`persistSession` is gone).
- Permission modes (`default` / `acceptEdits` / `plan` / `bypassPermissions`) became the three tiers
  `read` / `write` / `grant`; `UNCAGE_ALLOW_BYPASS` is gone.
- Pairing: `<PairPage>` (loopback), `<ConnectHeadless>` (ticket), `<MachineList>`,
  `<RuntimeAvailability>`, `<NewMachineNotice>`; `<ConnectMachine>` shows `uncage connect <site>`
  (its `install` prop is `{ install, windows?, connectUrl? }`; `setup` and the `--no-browser` device
  code are gone).
- Removed: `<ApproveDevice>` (computers pair instead of approving a device code),
  `<AgentOutdatedNotice>`, the local-daemon mode. Component props take 1.0 items
  (`UserMessageItem`, `AssistantMessageItem`, `ToolItem`, `ApprovalItem` from `@uncage/react`).
- New: "Full output" links for spilled tool output, "not exact" tiers, "Weaker isolation on this
  computer", "Runtime status unknown", Retry on a stopped stream.

---

Part of **Uncage** — bring Claude Code (and Codex) into your own app with approvals, streaming and
a ready-made UI. MIT licensed.
