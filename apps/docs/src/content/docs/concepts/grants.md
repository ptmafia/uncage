---
title: Grants (1.0)
description: What a site declares it may do on a user's computer (the capability manifest), what the local confirmation shows, how the signed grant is stored and checked, and how upgrades, pending manifests, acceptance and revocation work.
---

> This page describes Uncage **1.0** (`1.0.0-next`). It does not apply to 0.x, which had no grants. The `uncage` commands named here (`uncage connect`, `uncage sites accept`, `uncage sites revoke`) arrive with the CLI in phase 6 of the rebuild; today the same steps are library calls in `@uncage/agent` (`connectLoopback`, `connectTicket`, `acceptSite`, `revokeSite`).

A site never gets more than its user agreed to **on the computer itself**. The site declares what it wants in a **capability manifest**. The Uncage agent shows that manifest to the person at the computer, and if they accept it, the agent stores a signed **grant**. From then on the agent checks every command and every runtime action against that grant (invariant I4 of the design). The hub keeps a copy of each machine's grant state for display and prechecks only. It is not the boundary.

## The manifest

A site declares its manifest in `createHub({ capabilities })`:

```ts
type RunPermission = 'read' | 'write' | 'grant';

type CapabilityManifest = {
  version: number;                 // raise it when you change the manifest
  files: 'workspace';              // 1.0: only the site's own folder
  network: { allow: string[] };    // extra hosts the site's runs may reach; the site's own origin is implied
  shell: 'none' | 'workspace';     // 'workspace' = may run any command inside the sandbox
  tools: string[];                 // site tool names (defineTool)
  skills: string[];                // site skill names
  runtimes?: string[];             // runtime ids allowed; omitted = every runtime on the computer
  maxPermission: RunPermission;    // the highest run tier: 'read' | 'write' | 'grant'
};
```

| Field | Meaning on the user's computer |
| --- | --- |
| `version` | An integer ≥ 0. Any change to the manifest, not only a higher `version`, asks the user again (see [Upgrades](#upgrades-pending-manifests-and-acceptance)). |
| `files` | Always `'workspace'`: runs read and write only the site's folder `~/Uncage/<site key>/` (the site key is the site's host, plus `_<port>` when it has one). |
| `network.allow` | Up to 256 rules. Each is a lowercase `host` or `*.suffix`, optionally with `:port`. IP literals (`127.0.0.1`, `[::1]`) are allowed as exact entries only. A rule without a port allows ports 443 and 80; a rule with a port allows exactly that port. The site's own origin (`host:port`) is always allowed. Each runtime's model service hosts (for example `api.anthropic.com`) are added for that runtime and listed separately in the confirmation. |
| `shell` | `'none'`: no shell commands. Only runtimes that can refuse every command may run for the site (today Claude Code); others are shown as unavailable. `'workspace'`: commands run inside the OS sandbox. |
| `tools`, `skills` | The site tools and skills a run may use. Tool names are 1–128 characters; skill names follow the skill name pattern. |
| `runtimes` | Restricts which runtimes the site may start. |
| `maxPermission` | The highest tier a run may ask for. `read` also makes the site's folder read-only and refuses edits, commands, MCP and `other` actions. |

Without `capabilities`, the hub serves `DEFAULT_MANIFEST` with `tools` set to the names of your site tools: version 1, no extra hosts, `shell: 'none'`, no skills, `maxPermission: 'read'`.

The manifest is checked when `createHub` runs (an invalid one throws). Unknown fields are kept, so the hash covers them. The **manifest hash** is `sha256:<hex>` over the manifest's canonical JSON: keys sorted, no whitespace, `undefined` members dropped, no defaults filled in. The agent recomputes it and refuses a manifest whose hash is not the one the hub sent.

## The confirmation

When a computer pairs with a site, and whenever the site's manifest changes, the agent asks the person at the computer. The same text appears in the native dialog and in the terminal: a title, then warnings, then one line per capability.

| Line | Shown when | Meaning |
| --- | --- | --- |
| "Allow `<domain>` to use this computer?" | first confirmation | `<domain>` is the site's host as the URL parser shows it (punycode for international names). |
| "Allow `<domain>` to use more of this computer?" | an upgrade with a wider line | At least one line below starts with "New:". |
| "This site can read and write only its own folder ~/Uncage/`<key>`" | always (`maxPermission` `write` or `grant`) | The OS sandbox keeps the site's runs to that folder, and the guard refuses file requests outside it. On a computer with weaker isolation (below) only the guard and the working directory apply. |
| "This site can read only its own folder ~/Uncage/`<key>`" | `maxPermission: 'read'` | As above, without writes. |
| "Run commands in that folder" / "Cannot run commands" | `shell` | `workspace` / `none`. |
| "Reach these websites: …" | always | The site's host followed by the `network.allow` rules that name the internet. |
| "Reach services on this computer or your local network: …" | `network.allow` names any | Rules for `localhost`, `*.localhost`, a loopback, private or link-local IP address, or a name without a public suffix (`router.lan`, `nas`). They reach programs on this computer or devices on the local network, so they are listed apart and come with a warning. |
| "Use site tools: …", "Use site skills: …" | when there are any | `tools`, `skills`. |
| "`<Runtime>` talks to its model service: …" | each available runtime with model hosts | Hosts the runtime needs for its model, allowed for that runtime only. |
| "`<Runtime>` is not available here: `<reason>`" | each runtime that cannot run for this site | For example, it cannot refuse commands on a `shell: 'none'` site, or it has no per-site login (see [Sandbox](/docs/reference/sandbox/#per-site-runtime-state-and-logins)). |
| "Highest permission: read / write / grant (…)" | always | `maxPermission`. |
| "New: …" | an upgrade | The line widens what was accepted before. |

Warnings come first:

- Site identity warnings: an international (IDN) address, a bare IP address, a link to a specific page, a site this computer never connected to, a site whose name looks like one already connected.
- "Warning: this site's AI can reach services on this computer or your local network (…), such as databases, routers or other programs' local interfaces. Allow this only if you expect it." when `network.allow` holds such rules.
- "Isolation on this computer is weaker: the site's AI can read files outside its folder." on computers whose sandbox is `weak` (Windows, and Linux without bubblewrap or a qualifying Landlock).
- "Network isolation on this computer is partial: the site's AI can send UDP to any server, and reach any server on its web proxy's TCP port." on Linux with Landlock.
- "`<Runtime>` keeps one conversation history shared with your other sites on this computer." for a runtime that runs with the user's own state (only possible under `weak`).

A manifest with a wildcard over a public suffix (`*.com`, `*.co.uk`, `*.github.io`, with or without a port) cannot be accepted: it would allow every website under that suffix. Nobody is asked; the confirmation shows why and counts as a refusal (a first connect is undone and fails with `pair_rejected`), and the guard and egress proxy ignore such a rule. List the site's domains instead.

Everything the site supplies (tool and skill names, hosts) is shown with control, bidi and zero-width characters replaced by `�`, and names longer than 64 characters are cut, so a site cannot rearrange or hide lines of its own confirmation.

### How the agent asks

- **Native dialog** on macOS (not over SSH), on Linux with a display and `zenity` or `kdialog`, and on Windows in an interactive session (not over SSH). Cancel is the default button; no answer within 10 minutes counts as a refusal. A dialog that cannot be shown at all is never a refusal: the agent asks in the terminal instead, or leaves the manifest pending.
- **Terminal**: the same lines, then the user must type the site's domain (not `y`) to accept.
- **No terminal** (CI, a service): nobody is asked. The manifest is accepted only when it matches a pre-approved hash (`--accept-grant <manifestHash>`, library option `acceptHash`); otherwise it stays pending. A pre-approved hash binds the exact manifest: a site that later widens it changes the hash and waits for confirmation again.

## The grant

On acceptance the agent writes `Grant = { siteOrigin, manifest, manifestHash, acceptedAt }` to `~/.uncage/grants/<site key>.json` (file `0600`, directory `0700`), signed with the computer's Ed25519 key. The key lives in the OS secret store (account `grant-signing-key`) next to the machine tokens. A grant that does not verify, whose hash is not its manifest's, or that belongs to another site counts as no grant and is audited `grant.invalid`.

The signature keeps the sandboxed runtime and sync or backup tools from altering a grant. It does not protect against another program running as the same user, which can read the key.

### What the guard checks

| Action | Allowed when |
| --- | --- |
| `startRun` | the runtime is in `runtimes` (when set), the run's tier is within `maxPermission`, every skill is in `skills` |
| a site tool call | the tool is in `tools` |
| a runtime's request to read or edit a file | the path, after resolving every symlink, is inside the site's folder (`~` paths and, on Windows, drive-relative, UNC and device paths are refused); edits need `maxPermission` above `read` |
| a shell command | `shell: 'workspace'` and `maxPermission` above `read` |
| a network request | the host or URL matches the site origin, `network.allow` or the runtime's model hosts; a request that names no host passes only with `maxPermission: 'grant'` |
| the site's `allow` on an approval | the request it answers is itself allowed (an `allow` for anything outside the grant is refused and the runtime gets `deny`) |

Without an accepted grant every action is refused `grant_pending`, except the `revoke` and `grantUpdate` commands. A `deny` decision is always allowed.

The guard only sees what a runtime asks about. Whatever a runtime does without asking is bounded by the OS sandbox and the egress proxy, which are the file and network boundary (see [Sandbox](/docs/reference/sandbox/)).

Every decision is appended to the site's audit log, `~/.uncage/sites/<site key>/audit.jsonl`, with the accepted manifest hash as `grantRef`. Entries hold kinds, names and codes, never prompts, commands, paths or tool inputs.

## Upgrades, pending manifests and acceptance

1. You deploy a changed manifest. On the agent's next `hello` (or when the agent reports its grant), the hub sees a different hash and queues one `grantUpdate` command for that machine.
2. The agent fetches the new manifest, checks its hash and stores it **pending** (`~/.uncage/grants/<site key>.pending.json`, unsigned; it grants nothing). The machine shows `grant.state: 'pending'` in `GET /api/machines`.
3. Until it is accepted, the old grant keeps deciding. A request the old grant refuses but the new manifest would allow fails `grant_pending` with the hint "run `uncage sites accept <site>` on this computer". A request both refuse fails `grant_denied`.
4. The user runs `uncage sites accept <site>` on the computer (on a computer without a display this is the only way; there is no pop-up). The confirmation marks every wider line "New:". Once accepted, the grant is replaced, the pending file removed and the hub told.

A newly accepted grant applies to the guard at once. A run that was already running keeps the network allowlist and file rules it started with until it ends; the next run uses the new grant.

Declining, or leaving the confirmation unanswered, changes nothing: the old grant stays and the manifest stays pending.

## Revoking

- **On the computer**: `uncage sites revoke <site>` tells the hub to revoke the machine, then removes the machine token, the grant, any pending manifest, the site's registry entry, its agent state (`~/.uncage/sites/<site key>/`: command cursor, outbox, audit log) and its runtimes' state (`~/.uncage/runtime-state/<site key>/`: the site's AI conversations), so a later pairing, possibly with another account, inherits none of it. The site's folder `~/Uncage/<site key>/` (your files) is kept.
- **Declining**: saying no in `uncage sites accept` to a site whose grant was never accepted disconnects it the same way. Declining an upgrade keeps the old grant and the connection.
- **On the site**: `POST <base>/api/machines/:id/revoke` (the owner, from your UI). A connected agent receives a `revoke` command; from then on the token is refused `401 machine_revoked` (a WebSocket closes with 4401), and the agent forgets the site the same way.

A plain `401 unauthorized` (not `machine_revoked`) stops the connection but keeps the grant and token, so a hub misconfiguration cannot wipe a user's grants.

## See also

- [Pairing](/docs/concepts/pairing/): how a computer gets its first manifest.
- [Sandbox](/docs/reference/sandbox/): what confines a site's runs on each platform, and what was demonstrated.
- [Trust model](/docs/concepts/trust-model/): the overview.
