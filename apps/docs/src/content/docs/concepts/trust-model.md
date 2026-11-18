---
title: Trust model
description: What a website using Uncage 1.0 can and cannot do on a user's computer, how pairing, the locally confirmed grant, the OS sandbox and the egress proxy enforce it, and the trade-offs a user accepts.
---

> This page describes Uncage **1.0** (`1.0.0-next`). For 0.x, which relied on permission modes and a local policy file instead of grants and an OS sandbox, see the 0.x documentation. The zh-cn and ja versions of this page still describe 0.x until they are translated in phase 7 of the rebuild.

Uncage lets a website start work on a user's own computer. That needs a clear answer to "what can the website do there?". In 1.0 the answer is: **exactly what the site declared and the person at that computer accepted, and nothing else.**

## The short version

| Layer | What it does | Details |
| --- | --- | --- |
| Pairing | Only a signed-in user can link a computer to their account, and only from that computer: the pairing code is sent to the computer's own loopback address, or a one-time ticket is run there. | [Pairing](/docs/concepts/pairing/) |
| Capability manifest | The site declares what it wants: its folder, extra hosts, whether it may run commands, its tools and skills, which runtimes, the highest permission. | [Grants](/docs/concepts/grants/) |
| Local confirmation and grant | The agent shows that in plain language on the computer. Only after the user accepts does it store a signed grant. Any later change asks again. | [Grants](/docs/concepts/grants/#the-confirmation) |
| Grant guard | The agent checks every command, site tool call, approval and runtime request against the local grant. The hub's copy is for display only. | [Grants](/docs/concepts/grants/#what-the-guard-checks) |
| OS sandbox | Each run is confined to the site's own folder by the OS: Seatbelt on macOS and bubblewrap on Linux (both tested). On Linux without bubblewrap, Landlock is used where the kernel is recent enough; its rules have not been tested yet, and its network isolation is partial. Windows and other Linux computers are labelled as weaker. | [Sandbox](/docs/reference/sandbox/) |
| Egress proxy | Each run reaches the network only through a proxy that allows the site, its listed hosts and the runtime's model service. | [Sandbox](/docs/reference/sandbox/#the-egress-proxy) |
| Per-site runtime state | Each site's conversations and runtime settings are kept apart from every other site's. | [Sandbox](/docs/reference/sandbox/#per-site-runtime-state-and-logins) |
| Audit log | Every decision is recorded on the computer, per site. | [Grants](/docs/concepts/grants/#what-the-guard-checks) |

What was actually demonstrated on each platform, and what was not run, is listed in [Sandbox: What was demonstrated](/docs/reference/sandbox/#what-was-demonstrated).

## What the website can do

Within its accepted grant, and as its signed-in user:

- Start sessions and runs on the user's connected computers, with a runtime the grant allows and a permission tier up to the grant's maximum.
- Let the runtime read and (above `read`) change files in the site's own folder `~/Uncage/<site key>/`, and run commands there when the grant says `shell: 'workspace'`.
- Reach its own origin, the hosts it listed and the runtime's model service.
- Offer the site tools and skills it listed. A tool call runs your handler on your server.
- Show approval cards and receive the user's decisions.
- Revoke a computer from its side.

## What the website cannot do

- Do anything its grant does not cover. A widened manifest waits for the user to accept it on the computer; until then the old grant decides.
- Read or write outside its folder on macOS (Seatbelt) or Linux with bubblewrap: not other sites' folders or conversations, not `~/.uncage` (tokens, grants), not `~/.ssh`, `~/Documents` or cloud credentials.
- Reach hosts it did not list, or point one of its own names at the user's local network. (Under the weaker isolation of Windows and some Linux computers, only programs that use the proxy are filtered. Under Landlock, the site's AI can send UDP to any server and reach any server on the proxy's TCP port; see [Sandbox](/docs/reference/sandbox/#known-residual-risks).)
- Load hooks, settings or instructions into Claude Code by planting files in its folder.
- Approve, from the browser, an action outside the grant. The agent re-checks every `allow`.
- Bind a computer to an account without the person at that computer, or bind a second account to the same site on one computer.
- See the machine token. The hub stores only its hash.

## What the user should know

These are the trade-offs a user accepts by connecting a computer:

- **On Windows, and on Linux without bubblewrap or a recent Landlock, isolation is weaker.** The site's AI can read files outside its folder; only the guard, the working directory and the proxy apply. The confirmation says so.
- **On Linux with Landlock, network isolation is partial and file isolation untested.** The site's AI can send UDP to any server and reach any server on its proxy's TCP port; the confirmation says so. No Landlock run has been recorded yet (no kernel recent enough was available).
- **The site's AI holds a model access token.** To use your Claude login inside a site's sandbox on macOS, the agent hands the run a short-lived access token (never the refresh token). The site's AI could send it to a host the site may reach, including the site itself. Using `claude setup-token` or an API key instead carries the same exposure with a longer-lived credential.
- **Some runtimes are unavailable without a per-site login.** Under a real sandbox, a runtime that cannot run with per-site state and its own login is shown as unavailable for the site, rather than sharing your global runtime state with every site.
- **On macOS, a run can read other same-user processes' start-up environment.** Keep secrets out of the environment the agent starts with.
- **On macOS, a process a run detaches can outlive the run.** It stays confined to the site's folder and loses the network when the run ends. Under weaker isolation it is as unconfined as the run itself.
- **The website sees the conversation.** It routes it and may store it. It sees files only when the runtime reads them into the conversation or a tool returns them.

The full list, with how each was measured, is in [Sandbox: Known residual risks](/docs/reference/sandbox/#known-residual-risks).

## For website developers: your side of the deal

Uncage cannot protect users from a website that misuses their trust, but it gives you the pieces to deserve it:

- **Authenticate every request.** `getUser(req)` must return the real signed-in user or `null`.
- **Build the pair page carefully.** Show which account is signed in and what the manifest asks for, serve it only to signed-in users, refuse framing, and approve with the hub's same-site JSON POST. Show the ticket warning next to every ticket command.
- **Notify on every new computer.** Implement `onMachineConnected`; escape the computer's name and OS, which come from the computer.
- **Ask for the least.** Keep `shell: 'none'`, `maxPermission: 'read'` and an empty `network.allow` unless you need more; every widening asks your users again.
- **Check ownership in tool handlers.** `ctx.user` is the session owner; use it for every lookup.

The [Security](/docs/reference/security/) reference still describes 0.x; it is rewritten for 1.0 in phase 7.
