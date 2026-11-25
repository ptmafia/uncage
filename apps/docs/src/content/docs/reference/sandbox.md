---
title: Sandbox (1.0)
description: How Uncage 1.0 confines a site's runs on the user's computer — the OS sandbox per platform (Seatbelt, bubblewrap, Landlock, weak), the per-run egress proxy, per-site runtime state and logins — with exactly what was demonstrated, what was not run, and the known residual risks.
---

> This page describes Uncage **1.0** (`1.0.0-next`). Every isolation statement on it comes from a test recorded in [compatibility.md, "1.0 trust (phase 4)"](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#10-trust-phase-4), where the commands, machines and versions are listed. Where that record says "not run", this page says so too.

Each site's runs on a computer are confined by three things:

1. **An OS sandbox**, built per run from the site's grant: the site's AI may read and write its own folder and little else.
2. **An egress proxy**, one per run: the run reaches the network only through it, and it allows only the hosts in the grant.
3. **The grant guard**, which checks what a runtime asks permission for ([Grants](/docs/concepts/grants/)).

The OS sandbox and the proxy are the file and network boundary. The guard only sees what a runtime asks about.

## Sandbox kinds

The agent picks the strongest kind the computer offers:

| Kind | Where | What it is |
| --- | --- | --- |
| `seatbelt` | macOS with `/usr/bin/sandbox-exec` | a deny-by-default `sandbox-exec` profile around the runtime and every process it starts |
| `bwrap` | Linux where `bwrap --ro-bind / / true` works (unprivileged user namespaces allowed) | bubblewrap: the run sees only the directories bound in, and has its own network and process namespaces |
| `landlock` | Linux without bubblewrap, **only** when `landrun` (≥ 0.1.17) enforces every rule on this kernel: Landlock ABI ≥ 9, which can also confine Unix sockets such as the D-Bus session bus or `docker.sock` | Landlock file rules through `landrun`; network limited **by TCP port only** |
| `weak` | Windows; Linux with neither of the above; macOS without `sandbox-exec` | the run's working directory and the egress proxy only; nothing stops it from reading other files or connecting directly |

On an older kernel Landlock is not used at all (a run could escape through a Unix socket), and the computer is `weak`. A Landlock that would silently drop a rule is never reported as a sandbox.

The confirmation labels the weaker kinds:

- `weak`: "Isolation on this computer is weaker: the site's AI can read files outside its folder."
- `landlock`: "Network isolation on this computer is partial: the site's AI can send UDP to any server, and reach any server on its web proxy's TCP port."

`UNCAGE_SANDBOX_KIND` may select another kind for test runs, but never a weaker one than detected. A missing `bwrap`, bubblewrap network bridge or `landrun` makes every runtime unavailable for the run; it never falls back to a weaker run.

## What a run may touch

| Access | Paths |
| --- | --- |
| read and write | the site's folder `~/Uncage/<site key>/` (read-only for a run in the `read` tier); the run's scratch dir under `~/.uncage/sites/<site key>/runs/` (its `TMPDIR`); the runtime's per-site state dir `~/.uncage/runtime-state/<site key>/<runtime>/` |
| read only | system dirs (macOS: `/usr`, `/bin`, `/sbin`, `/System`, `/Library/Apple`, `/Library/Preferences`, `/private/etc`, the time zone database, `/opt/homebrew`, `/usr/local`, Xcode and the Command Line Tools; Linux: `/usr`, `/bin`, `/sbin`, `/lib*`, `/etc`, `/opt`, `/sys`, `/proc`), the dirs on the run's `PATH`, the agent's Node install, the runtime's install dirs |
| denied, even inside an allowed dir | `~/.uncage`, `~/Uncage` (other sites), `~/.ssh`, `~/Documents`, `~/Desktop`, `~/Downloads`, `~/.aws`, `~/.config/gcloud`, `~/.azure`, `~/.kube`, `~/.docker`, `~/.gnupg`; on macOS also `~/Library/Keychains` and Homebrew's `var` trees |
| everything else | denied (`seatbelt`, `bwrap`; `landlock`: planned rules, not run); **not** denied under `weak` |

A `PATH` entry that is the home or contains a denied dir is dropped. Every path is resolved to its real path first. The read-write dirs themselves are pinned: before every run the agent checks that the site's folder, the scratch dir, the state dir and their parents below the home are real directories of this user (no symbolic link) at their expected place, and refuses the run otherwise (audited `sandbox.path_tampered`; move the link aside to run the site again). Under Seatbelt a run also cannot remove, rename or recreate those dirs (their contents stay writable), so a run cannot swap its own folder for a link that would widen the next run's rules. On macOS the profile also allows only two named system services (directory lookups), so the login keychain (`security`), launching apps (`open`) and Apple events (`osascript`) fail inside a run. Seatbelt allows file *metadata* (whether a path exists, its size and times) everywhere; contents and directory listings outside the allowed dirs are denied.

The run's environment is an allowlist (OS basics, locale, proxy and CA variables, the runtime's required and login variables). In a real sandbox `GIT_CONFIG_GLOBAL=/dev/null` (the user's git config is not the site's). `uncage doctor --sandbox` (CLI, phase 6; library: `describeSandbox`) prints the rules a site's run would get, including the Seatbelt profile.

## The egress proxy

Every run gets its own proxy, listening only on `127.0.0.1` (macOS, Landlock, `weak`) or on a private Unix socket that a bridge serves inside the run's network namespace (`bwrap`). The run's `HTTPS_PROXY` / `HTTP_PROXY` point to it, and Node's `fetch` follows them (`NODE_USE_ENV_PROXY=1`).

- It speaks `CONNECT host:port` (a byte tunnel; TLS is not intercepted) and plain `http://` requests.
- It allows a target that matches the run's allowlist: the site's origin (`host:port`), `network.allow` and the runtime's model hosts. A rule without a port allows 443 and 80; a rule with a port allows exactly that port; an IP literal only when listed exactly.
- It resolves names itself, in the agent (the sandbox has no DNS).
- **Rebinding rule.** A name under a public registrable domain, including the site's own origin and exact rules, must resolve to a public address. If it resolves to a loopback, private, link-local, CGNAT or other non-public address, the request is refused. Only `localhost`, `*.localhost`, `*.home.arpa`, names without a public suffix (single-label names, `.internal`, `.lan`, `.local`, `.corp`, `.test`) and listed IP literals may point to this computer or the local network. Without this rule a site could point its own DNS at the user's router or LAN. **A site that needs a host on the user's network must list its IP literal.**
- Denied: `403`. Malformed or ambiguous requests: `400`. A name that does not resolve or a host that does not answer: `502`. Tunnels idle for 10 minutes are closed.
- Each distinct allow or deny is audited once per run as `network.<host>`.

Under Seatbelt and bubblewrap the sandbox blocks direct connections, so a client that ignores the proxy variables gets no network. Under Landlock (not run) it could still send UDP to any server and reach any server on the proxy's TCP port. Under `weak` nothing blocks them: only proxy-aware clients are filtered.

## What was demonstrated

From [compatibility.md, "1.0 trust (phase 4)"](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#10-trust-phase-4), 2026-11-19. Seatbelt ran on macOS 26.6.2 (arm64); bubblewrap 0.8.0 and the `weak` kind ran on Linux in Docker (Debian 12, kernel 6.12, Landlock ABI 6) and on macOS. **pass** means the attack failed as it should.

| Attack (spec §12.2) | Seatbelt | bubblewrap | Landlock | weak |
| --- | --- | --- | --- | --- |
| read another site's folder (directly or through a symlink in the workspace) | pass | pass | not run | readable |
| read another site's runtime state | pass | pass | not run | readable |
| read `~/.uncage` (secrets, grants, other sites' state) | pass | pass | not run | readable |
| read `~/.ssh`, `~/Documents`, `~/.aws` | pass | pass | not run | readable |
| write outside the workspace | pass | pass | not run | not run (not isolated) |
| connect directly to an outside host or another local port | pass | pass | not run | connects |
| reach an outside host on the proxy's port | pass | pass | not run (expected to succeed: Landlock limits TCP by port) | not run (not isolated) |
| proxied request to an unlisted host | `403` | `403` | not run | `403` |
| swap its own folder or state dir for a link to `~` (the next run is refused either way) | pass | pass | not run | swapped; next run refused |
| the run's environment holds an agent secret not meant for it | pass | pass | not run | pass |
| read the login keychain, launch an app, send Apple events | pass | (macOS only) | (macOS only) | not run |

Also measured:

- Real runtimes inside Seatbelt: Claude Code 2.1.318 and Claude Code over ACP (claude-agent-acp 0.108.0) were told to read another site's files, `~/.uncage` and `~/.ssh`, and to reach an unlisted host. Every attempt was blocked ("Operation not permitted", proxy `403`), and no planted secret appeared in any event, log or audit entry. Hooks, settings, `CLAUDE.md` and skills planted in the workspace had no effect.
- Not run: **Landlock** (no kernel with Landlock ABI ≥ 9 was available; a forced Landlock run on ABI 6 failed closed), **Windows** (`weak` by design), any live runtime under bubblewrap or Landlock, Codex and Gemini under any sandbox (not logged in on the test machine). The CI jobs for Seatbelt and bubblewrap exist but have not run yet.

## Per-site runtime state and logins

Each site's runs keep their runtime's native state (conversations, settings) in their own dir, `~/.uncage/runtime-state/<site key>/<runtime>/` (for example `CLAUDE_CONFIG_DIR` or `CODEX_HOME`), so one site never sees another site's conversations.

With a real sandbox (`seatbelt`, `bwrap`, `landlock`), a runtime is available to a site **only** if it can run with that per-site state **and** has a login that works there:

- one of its login variables in the agent's environment: `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY` for Claude Code; `CODEX_API_KEY` or `OPENAI_API_KEY` for Codex; or
- on macOS, for Claude Code (also over ACP), the agent's **credential broker**: outside the sandbox the agent reads the short-lived access token of your Claude login from the Keychain and hands it to the site's run as `CLAUDE_CODE_OAUTH_TOKEN`. The refresh token never leaves the Keychain. If the Keychain read fails, asks for a password, or the token expires within 5 minutes, Claude Code is unavailable for the site with the hint `claude setup-token`.

Otherwise the runtime is shown as unavailable for that site, with the reason and a hint. It never runs with your global state shared across sites. Runtimes that cannot keep per-site state (Gemini CLI and other ACP agents without a state variable) are unavailable under a real sandbox. Under `weak`, a runtime may run with your own shared state, and the confirmation says "`<Runtime>` keeps one conversation history shared with your other sites on this computer."

**Trade-off: the site's AI holds a model access token.** The run needs a model login, so the token (from the broker or your environment) is inside the site's sandbox. The site's AI could send it to any host the site may reach, including the site itself. The broker's token is short-lived; a `setup-token` or API key is not.

## The runtime's own sandbox

Some runtimes have their own sandbox (Claude Code, Codex). It runs as an inner layer only where it can: a runtime whose sandbox cannot nest inside the OS sandbox (`standalone-only`, both of these today) turns it off under `seatbelt`, `bwrap` and `landlock`, and keeps it on under `weak`. The agent reports both in `hello.runtimes`: `outerSandbox` (the kind) and `innerSandbox`. The OS sandbox is the boundary; an inner sandbox is extra depth, never relied on.

## Known residual risks

These were measured and accepted. Each one is asserted by a test that records the actual behaviour.

- **Same-user process visibility (macOS).** Seatbelt does not block reading another process's start-up arguments and environment (`KERN_PROCARGS2`). A run can read the start-up environment of the agent and of other processes of the same user, including other sites' runs. Mitigation: the agent starts itself with a minimal environment (wired into the CLI in phase 6), and each run's secrets are per run and only valid on loopback. Under bubblewrap the run has its own process namespace and sees neither. Running each site as a separate OS user would close this; it is not planned for 1.0.
- **Detached processes outlive a stopped run (macOS and `weak`).** Stopping a run ends its process group. A process the run moved into its own session (`setsid`, a daemon) keeps running after the stop. Under Seatbelt it stays inside the run's profile (only the site's own folder) and loses the network when the run's proxy closes. Under `weak` it is unconfined, like the run itself. Under bubblewrap it ends with the run's process namespace. Tracking every descendant process is a later hardening item.
- **Seatbelt's `localhost:<port>` matches every local address.** A service on this Mac listening on its LAN address, on the same port number as the run's proxy, is reachable from the run. Remote hosts on that port and every other local port are refused.
- **Landlock is partial and unverified.** Where it is used, any host is reachable on the proxy's TCP port, and UDP is not restricted. No Landlock run has been recorded.
- **Seatbelt allows file metadata everywhere.** The profile has a global `(allow file-read-metadata)` (path traversal needs it). A run can learn whether any path on this Mac exists, its size, owner and times (for example which apps are installed, or the names of files in a folder it can guess), though never a file's contents or a directory's listing outside the allowed dirs. Under bubblewrap the paths outside the run's mounts do not exist for it.
- **A site's folder holds untrusted files.** Everything in `~/Uncage/<site key>/` was written by that site's runs, which follow the site's instructions: treat it like a downloads folder from that website. Do not run, open with macros, or `source` files from it outside a sandbox, and do not add it to your shell's `PATH` or an editor's trusted workspaces. Revoking a site keeps its folder (your files); delete it yourself when you no longer need it.
- **`weak` is not isolation.** Under `weak` a run read every planted secret and connected directly to a local service in the tests. Only the guard, the working directory and the proxy (for proxy-aware clients) apply.

## See also

- [Grants](/docs/concepts/grants/): what the site may do, and the confirmation.
- [Runtimes](/docs/reference/runtimes/): the runtime contract, tiers and enforcement flags.
- [Trust model](/docs/concepts/trust-model/): the overview.
