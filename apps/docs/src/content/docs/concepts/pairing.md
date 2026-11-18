---
title: Pairing (1.0)
description: How a computer is linked to a user's account on a site in Uncage 1.0, through the loopback flow or a one-time ticket for computers without a browser; why it replaced 0.4 device codes; the hub options and routes your site provides.
---

> This page describes Uncage **1.0** (`1.0.0-next`). It replaces the 0.x device-code approval ([Auth and device approval](/docs/guides/auth-and-device-approval/)) and the 0.x one-click connect. The `uncage connect` command arrives with the CLI in phase 6 of the rebuild; today the same flows are the library calls `connectLoopback` and `connectTicket` in `@uncage/agent`.

**Rule: a signed-in user of the site starts pairing, and it is completed on the computer being paired.** A phone or a link from someone else can never bind a computer to an account on its own.

Pairing has two steps, and both must succeed:

1. The computer gets a **machine token** for the user's account (this page).
2. The person at the computer accepts the site's capability manifest, and the agent stores a signed **grant** ([Grants](/docs/concepts/grants/)).

## Finding the site's hub

`uncage connect https://app.example.com` first reads `https://app.example.com/.well-known/uncage`:

```json
{ "hub": "https://app.example.com/uncage", "pairPage": "https://app.example.com/uncage/pair" }
```

The hub answers this route at the site root whatever its `basePath` (when your server routes `/.well-known/uncage` to `hub.handle`). A 404 means the defaults: hub at `<origin>/uncage`, pair page at `<origin>/uncage/pair`.

The agent refuses (`pair_rejected`):

- a site address that is not `https://`; `http://` is accepted only for this computer (`localhost`, `127.x.x.x`, `[::1]`, i.e. local mode), so a machine token never crosses a network in clear text;
- a hub on another origin than the site: the token, the grant and the site's folder are all keyed by the site's origin.

## Loopback pairing (computers with a browser)

This follows the OAuth flow for native apps (RFC 8252, PKCE).

1. The agent starts a one-time callback server on `127.0.0.1` at a random port and makes a PKCE verifier, its S256 challenge and a random `state` (32 random bytes each).
2. It opens the browser at `<pairPage>?challenge=…&callback=http://127.0.0.1:<port>/cb&state=…`. The user signs in first if needed.
3. Your pair page calls `GET <base>/api/pair?challenge=…&callback=…&state=…`, which answers `{ origin, manifest, manifestHash }`. Show the user which account is signed in and a summary of the manifest, and a "Connect this computer" button.
4. On the click, the page calls `POST <base>/api/pair/approve` with `{ challenge, callback, state }` and navigates to the `redirect` it gets back: `http://127.0.0.1:<port>/cb?code=…&state=…`.
5. The callback server accepts only `GET /cb` with `Host: 127.0.0.1:<port>`, the expected `state` and a code (once), shows "You can close this tab", and stops listening.
6. The agent sends the code and its verifier to `POST <base>/agent/pair/exchange` and gets its machine token, the site's manifest and its hash. Then it asks for the grant.

The hub only ever redirects to exactly `http://127.0.0.1:<port>/cb` (port 1024–65535, no `localhost`, no IPv6, no other host, no extra query or fragment); any other callback is refused `pair_rejected`. The pairing code is valid for 2 minutes and once: an exchange with a wrong verifier also uses it up. Without an approval within 10 minutes, `connect` stops with `timeout`.

## Ticket pairing (computers without a browser)

For SSH servers, CI, WSL and remote development machines. The direction is the same: the site starts it, the computer completes it.

1. Signed in on the site in any browser, the user clicks "Connect a computer without a browser". Your page calls `POST <base>/api/pair/tickets` and gets `{ ticket, expiresAt, command, warning }`.
2. Show the `command` (`uncage connect https://app.example.com --ticket uct_…`) together with the `warning`, prominently: "Do not send this command to anyone, including support."
3. The user runs the command on the computer. The agent redeems the ticket at `POST <base>/agent/pair/ticket` and gets its machine token. Then it asks for the grant; without a terminal, only a pre-approved hash (`--accept-grant <manifestHash>`) accepts it, otherwise the computer is paired with its grant pending until someone runs `uncage sites accept <site>` there.
4. Your `onMachineConnected` hook runs (see below): tell the user "A computer just connected to your account. Not you? Disconnect it."

A ticket is used once, expires after 10 minutes and is bound to the account that created it. A used ticket answers `ticket_used`, an expired one `ticket_expired`, an unknown one `pair_code_invalid`.

## Why this replaced 0.4 device codes

| | 0.4 device code | 1.0 loopback | 1.0 ticket |
| --- | --- | --- | --- |
| Who starts it | the computer shows a code; anyone can start one | the signed-in user, on the computer being paired | the signed-in user, on the site |
| Who approves | the account owner types or scans a code on the site | the same person, in the browser of that computer | the same person runs the command |
| Phishing | cheap: an attacker starts a pairing on **their** computer and gets the victim to approve the code, binding the attacker's computer to the victim's account | the code is only ever sent to `127.0.0.1` on the computer whose browser approved it, so an attacker cannot receive it | the attacker must get the victim to hand over a fresh ticket within 10 minutes, and the connection is then announced to the victim with the computer's name, OS and IP |

The 0.4 device-code flow and its QR approval are removed in 1.0.

## After the exchange

The agent checks the hub's answer (same origin, a hub on the same origin, a manifest that matches its hash; anything else is refused `pair_rejected` and that machine revoked), stores the token in the OS secret store (macOS Keychain, Windows Credential Manager, Linux Secret Service, or a `0600` file when the OS has none), stores the manifest as pending, registers the site in `~/.uncage/sites.json`, and asks for the grant:

| Outcome | Result |
| --- | --- |
| accepted | the grant is signed and stored; `connected` |
| declined | the machine is revoked on the hub and nothing is kept |
| nobody could be asked | the computer stays paired with the manifest pending (`pending`); `uncage sites accept <site>` finishes it |

**One account per site per computer.** A computer that already holds a token or registry entry for the site refuses a second `connect` with `already_bound`. To connect it with another account, run `uncage sites revoke <site>` first.

## Your side: hub options and routes

```ts nocheck
createHub({
  publicUrl: 'https://app.example.com',
  store,
  getUser,
  capabilities: { version: 1, files: 'workspace', network: { allow: [] }, shell: 'none', tools: [], skills: [], maxPermission: 'write' },
  pairPageUrl: 'https://app.example.com/uncage/pair', // the default
  onMachineConnected: async (e) => notifyUser(e.userId, e.machine, e.disconnectUrl),
  clientIp: (req) => req.headers.get('x-real-ip'), // only if your proxy sets it
});
```

| Option | Meaning |
| --- | --- |
| `capabilities` | the site's manifest ([Grants](/docs/concepts/grants/)) |
| `pairPageUrl` | your page that approves a loopback pairing. Default `<origin><basePath>/pair`. `hub.handle` returns `null` for `<basePath>/pair` and `<basePath>/machines/:id/disconnect`, so your own pages can live there. |
| `disconnectUrl(machineId)` | the link in the connection notice. Default `<origin><basePath>/machines/<id>/disconnect`. |
| `onMachineConnected(e)` | runs in the background after every successful exchange, loopback or ticket, with `{ userId, machine: { id, name, os, ip }, via, at, disconnectUrl }`. Failures are logged and do not fail the pairing. `name` and `os` come from the computer: escape them in emails and pages. |
| `clientIp(req)` | the request's client IP, shown on the machine and in the notice. Default: unknown. The hub never reads `X-Forwarded-For` itself; return it only when your proxy sets it. When it returns an IP, the two exchange routes allow 10 attempts per minute per IP (then `429` with `retry-after`). |

Routes (relative to `basePath`, default `/uncage`):

| Route | Who | Purpose |
| --- | --- | --- |
| `GET /.well-known/uncage` (also at the site root) | anyone | `{ hub, pairPage }` |
| `GET /api/pair?challenge&callback&state` | signed-in user | origin, manifest and hash to show on the pair page |
| `POST /api/pair/approve` | signed-in user | issue a pairing code; answers `{ redirect }` |
| `POST /api/pair/tickets` | signed-in user | issue a ticket; answers `{ ticket, expiresAt, command, warning }` |
| `GET /api/machines` | signed-in user | the user's machines, with `createdAt`, `ip`, `connectedVia` and `grant` (`state`, `version`, `hash`) |
| `POST /api/machines/:id/revoke` | the owner | revoke a machine |
| `POST /agent/pair/exchange` | the agent | code + verifier → machine token |
| `POST /agent/pair/ticket` | the agent | ticket → machine token |

Browser POSTs must be `content-type: application/json` and, when they carry an `Origin`, come from the origin of `publicUrl`. Codes, tickets and machine tokens are 256-bit random values; the hub stores only their SHA-256 hashes.

The agent endpoints for grants and revocation are in the [agent protocol reference](/docs/reference/agent-protocol/#grants-and-revocation).
