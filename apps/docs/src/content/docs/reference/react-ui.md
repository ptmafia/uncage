---
title: Chat UI (1.0)
description: "@uncage/react-ui in Uncage 1.0: the default Kumi-style chat, and what each control does."
---

> This page describes Uncage **1.0** (`1.0.0-next`). The package README has every prop: [`@uncage/react-ui`](https://github.com/ptmafia/uncage/blob/design/1.0/packages/react-ui/README.md).

`@uncage/react-ui` is the ready-made chat: a session sidebar, the conversation and a Claude Code–style composer, in a warm, quiet look (paper canvas, ink buttons, tool steps without boxes, an amber card for approvals). It is built on [`@uncage/react`](/docs/reference/react/), so everything it shows comes from the session's event log and everything you click goes to the hub.

```tsx
import { createUncageClient } from '@uncage/client';
import { AgentChat } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

const client = createUncageClient({ baseUrl: '/uncage' });

<div style={{ height: '100vh' }}>
  <AgentChat client={client} />
</div>;
```

## The composer

| Control | What happens |
| --- | --- |
| Model, Effort | The runtime's reported options; "Default" clears. Saved on the session (`updateSettings`), used from the next run. Hidden when the runtime reports none. |
| Permissions | `Read only`, `Edit files` (default), `Full access`, up to the site's `maxPermission`. "not exact" marks a tier the runtime runs under a stricter or approximate native mode. `Full access` asks first. Applies to the next run. |
| + (attach), drop, paste | Uploads at once to the session (25 MB per file on the hub by default, 20 per message). Disabled with the reason when the runtime takes no attachments; an image-only runtime accepts images only. |
| Send / Stop | Starts a run with the text, files and tier; Stop cancels it. |

With no session open, the first send creates one on the chosen computer and runtime, then sends with everything chosen before. Until the computer confirms the session, the conversation says "Waiting for <computer> to start the session…". If it refuses, or has not confirmed within a minute (`sessionStartTimeoutMs`), the conversation says your message was not sent and offers **Retry**, which sends the same prompt, files, model, effort and tier (on a new session if the computer refused the first one). The chosen model and effort are saved on the session as soon as the computer confirms it.

## The conversation

- Assistant text streams in as Markdown (raw HTML is inert, unsafe links dropped).
- Tool steps sit between answers as "N steps · 12s". A step whose output was too large to send inline links to **Full output (size)**.
- An approval is an amber card with the command or path; Allow once or Deny, and it turns into one line.
- If the stream drops, a banner says "Reconnecting…"; if it stops, it offers **Retry**.

## Nothing is silently downgraded

- A runtime that is not available on the computer is shown disabled, with its reason and how to fix it.
- A computer without a full OS sandbox shows **Weaker isolation on this computer**.
- A computer whose agent does not report its runtimes shows **Runtime status unknown**.
- An offline computer disables the composer until it is back.

## Connecting computers

Pairing always starts on your site, signed in, and finishes on the computer: a phone or a link can never attach a computer to an account on its own.

With no computer connected, the chat shows **Connect your computer**: the command `uncage connect <your site>` to run there (pass `install={{ install, windows?, connectUrl? }}` to `<AgentChat>` to also show your installer), a live "Waiting for your computer…" row, and **That computer has no browser (SSH server, CI, WSL)?** for the ticket flow below. The computer menu in the header offers the same as "Connect another computer…".

### The pair page

`uncage connect <site>` opens `<site>/uncage/pair?challenge=…&callback=http://127.0.0.1:<port>/cb&state=…` in the computer's browser. Render `<PairPage>` there:

```tsx
import { PairPage } from '@uncage/react-ui';

<PairPage client={client} params={Object.fromEntries(new URLSearchParams(location.search))} switchAccountHref="/logout" />;
```

It shows **Signed in as** your user's label (the `label` your `getUser` returns, else the id) with a "Switch account" link, the site origin, and what the site can ask of the computer: files (its own workspace folder), network allow list, shell, site tools, skills and the most permissive tier. **Connect this computer** approves, and the hub sends the browser back to the computer's one-time loopback address with a pairing code; the computer then asks you to confirm the same list before anything runs. The hub accepts only `http://127.0.0.1:<port>/cb` as the return address; anything else (`localhost`, IPv6, another host) shows the hub's error and no button. Serve the page on your own origin, behind your sign-in, and refuse framing (`frame-ancestors 'none'`).

### Headless computers

```tsx
import { ConnectHeadless } from '@uncage/react-ui';

<ConnectHeadless client={client} />;
```

**Connect a headless computer** creates a one-time ticket (single use, 10 minutes) and shows `uncage connect <site> --ticket …` with a copy button, the warning **Do not send this command to anyone, including support.**, and a countdown of the full 10 minutes. It keeps checking for 30 seconds after the countdown ends, so a computer that used the command at the last moment is still shown. When the computer has used it, the command is replaced by **“<name>” (<OS> · <IP>) connected just now. Not you? Disconnect**; Disconnect revokes that computer at once.

### Your computers

```tsx
import { MachineList } from '@uncage/react-ui';

<MachineList client={client} highlight={new URLSearchParams(location.search).get('disconnect') ?? undefined} />;
```

Each computer shows whether it is online (a computer just paired shows **Not connected yet** until the Uncage agent on it first reaches your site), its OS and IP, how it connected (from its browser, or with a ticket), whether it has confirmed your site's access (and the `uncage sites accept <site>` command when a change waits for confirmation), and each runtime: Ready, Sign-in needed or Unavailable with the reason and the fix, **Weaker isolation on this computer**, or **Runtime status unknown**. **Disconnect** asks first, then revokes the computer. `highlight` marks the computer the "a computer just connected" notification linked to (`?disconnect=<id>`, or the hub's `/uncage/machines/<id>/disconnect` link); if it is already gone, the list says so.

`<RuntimeAvailability runtimes={machine.runtimes} />` is the runtime list on its own, and `<RuntimeSelector>` in the new-session flow disables an unavailable runtime with the same reason.
