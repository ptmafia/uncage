---
title: Chat UI (1.0)
description: "@uncage/react-ui in Uncage 1.0: the default Kumi-style chat, and what each control does."
---

> This page describes Uncage **1.0** (`1.0.0-next`). The package README has every prop: [`@uncage/react-ui`](https://github.com/ptmafia/uncage/blob/design/1.0/packages/react-ui/README.md).

> The `uncage connect` command shown in these screens belongs to the 1.0 `uncage` CLI, which arrives in phase 6 and is not released yet. Until then a computer pairs through `connectLoopback` / `connectTicket` in `@uncage/agent` ([example](https://github.com/ptmafia/uncage/blob/design/1.0/examples/web-chat/e2e/stack.ts)).

`@uncage/react-ui` is the ready-made chat: a session sidebar, the conversation and a Claude Code–style composer, in a warm, quiet look (paper canvas, ink buttons, tool steps without boxes, an amber card for approvals). It is built on [`@uncage/react`](/docs/reference/react/), so everything it shows comes from the session's event log and everything you click goes to the hub.

```tsx nocheck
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
| + (attach), drop, paste | Uploads at once to the session (25 MiB per file on the hub by default, 20 per message). Disabled with the reason when the runtime takes no attachments; an image-only runtime accepts images only. |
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

Pairing always starts on your site, signed in, and finishes on the computer. With no computer connected, the chat shows **Connect your computer**: the command `uncage connect <your site>` to run there (pass `install={{ install, windows?, connectUrl? }}` to `<AgentChat>` to also show your installer), a live "Waiting for your computer…" row, and the headless ticket flow. The pair page, the headless ticket page with its warning, the notice after a computer connects, **Disconnect** and the computer list (`<PairPage>`, `<ConnectHeadless>`, `<MachineList>`, `<RuntimeAvailability>`) are on [Pairing screens](/docs/reference/pairing-ui/).
