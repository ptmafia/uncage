---
title: Pairing screens (1.0)
description: "The pages your site serves so users can connect computers in Uncage 1.0: the loopback pair page, the headless ticket page with its warning, the notice after a computer connects and the Disconnect link, and the computer list with runtime availability."
---

> This page describes Uncage **1.0** (`1.0.0-next`). How pairing works and why it is safe is on [Pairing](/docs/concepts/pairing/); this page is the screens. The components come from `@uncage/react-ui`; [`examples/web-chat`](https://github.com/ptmafia/uncage/blob/design/1.0/examples/web-chat/src/App.tsx) wires all of them.

> The `uncage connect` command shown in these screens belongs to the 1.0 `uncage` CLI, which arrives in phase 6 and is not released yet. Until then a computer pairs through `connectLoopback` / `connectTicket` in `@uncage/agent` ([example](https://github.com/ptmafia/uncage/blob/design/1.0/examples/web-chat/e2e/stack.ts)).

**Pairing starts on your site, signed in, and finishes on the computer.** The hub serves the API and leaves three pages to you, because they must live on your origin behind your sign-in: `<basePath>/pair`, `<basePath>/machines/<id>/disconnect` and wherever you list computers. Serve each with `Content-Security-Policy: frame-ancestors 'none'`.

```tsx
import { createUncageClient } from '@uncage/client';
import { ConnectHeadless, MachineList, PairPage } from '@uncage/react-ui';

const client = createUncageClient({ baseUrl: '/uncage' });

// <basePath>/pair: the page `uncage connect <site>` opens in the computer's browser.
export const Pair = () => (
  <PairPage client={client} params={Object.fromEntries(new URLSearchParams(location.search))} switchAccountHref="/logout" />
);

// Settings → Computers, also the target of "Not you? Disconnect".
export const Computers = ({ highlight }: { highlight?: string }) => (
  <div className="uc-root">
    <MachineList client={client} {...(highlight ? { highlight } : {})} />
    <ConnectHeadless client={client} />
  </div>
);
```

## The pair page (a computer with a browser)

`uncage connect <site>` opens `<site>/uncage/pair?challenge=…&callback=http://127.0.0.1:<port>/cb&state=…` in the computer's browser. `<PairPage>` shows:

- **Signed in as** the `label` your `getUser` returned (else the id), with a **Switch account** link (`switchAccountHref`), so a user signed in to the wrong account notices before connecting;
- the site's origin and what the site can ask of the computer: files (its own workspace folder), network allow list, shell, site tools, skills and the most permissive permission tier;
- **Connect this computer**, which approves; the hub sends the browser back to the computer's one-time loopback address with a pairing code. The computer then asks the person to confirm the same list before anything runs.

The hub accepts only `http://127.0.0.1:<port>/cb` as the return address. A `localhost`, IPv6 or remote callback, or a malformed challenge, shows the hub's error and no button.

## A computer without a browser (headless ticket)

With no computer connected, the chat shows **Connect your computer** with the command `uncage connect <your site>` and **That computer has no browser (SSH server, CI, WSL)?**, which opens the ticket flow. You can also render `<ConnectHeadless>` on your Computers page.

**Connect a headless computer** creates a one-time ticket (single use, 10 minutes, bound to the signed-in user) and shows:

```sh
uncage connect https://app.example.com --ticket uct_…
```

with a copy button, a countdown of the full 10 minutes and the warning **Do not send this command to anyone, including support.** Anyone who has the command can attach their computer to the account until it is used or expires. The page keeps checking for 30 seconds after the countdown, so a computer that redeemed the ticket at the last moment is still shown; only then does it say the command expired and nothing was connected.

## After a computer connects

When a computer has used the ticket, the command is replaced by **“<name>” (<OS> · <IP>) connected just now. Not you? Disconnect**. The name is chosen by the computer, so it is set apart from the OS and IP the hub saw. **Disconnect** revokes that computer at once.

Your site should also tell the user outside the page: `createHub({ onMachineConnected })` runs after every pairing with the machine, how it connected (`browser` or `ticket`) and a `disconnectUrl`. Email or push it, and link to the disconnect page, which renders `<MachineList highlight={id} />` (pass `?disconnect=<id>` or read it from `/uncage/machines/<id>/disconnect`). If that computer is already gone, the list says so.

## Your computers

`<MachineList>` shows each computer:

| Shown | Meaning |
| --- | --- |
| Online, or "Offline · seen …" | Whether its agent is connected to the hub |
| **Not connected yet** | Paired, but its agent has not reached your site yet; its runtimes appear once it does |
| OS, IP, how it connected, date added | "Connected from its browser" or "Connected with a ticket" |
| Access confirmed / Waiting for confirmation | Whether the person at the computer accepted your current manifest; waiting shows `uncage sites accept <site>` |
| Runtimes | **Ready**, **Sign-in needed**, or **Unavailable** with the reason and the fix |
| **Weaker isolation on this computer** | The computer's OS sandbox is `weak` or `none` |
| **Runtime status unknown** | An agent too old to report its runtimes |

Nothing is silently downgraded: an unavailable runtime is shown disabled, never replaced by another. `<RuntimeAvailability runtimes={machine.runtimes} />` is the runtime list on its own, and `<RuntimeSelector>` in the new-session flow disables an unavailable runtime with the same reason. **Disconnect** asks first, then revokes the computer; its token is refused from then on (`machine_revoked`).
