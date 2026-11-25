# @uncage/agent

The Uncage 1.0 agent: a small process on a user's machine that dials out to one or more Uncage
hubs, receives commands (start a run, cancel it, answer an approval, deliver a site tool result),
runs them on local runtimes (coding agents), and reports what happened back. Nothing connects to the
machine; the agent only makes outbound requests.

> 1.0 is in development (`1.0.0-next`). This package does not carry the 0.x API or its files.

## Install

Most people never install this package directly: the `uncage` CLI (phase 6 of the rebuild) installs
and supervises it. The CLI is not back yet on this branch (`design/1.0`), so for now the agent is a
library you start from your own script or from tests.

```sh
pnpm add @uncage/agent
```

## Start an agent

```ts
import { homedir } from 'node:os';
import {
  GrantStore,
  createAgent,
  importRuntime,
  loadSigningKey,
  loadSiteOptions,
  openSecretStore,
} from '@uncage/agent';

const home = homedir();
const secrets = await openSecretStore({ home });
const grantStore = new GrantStore({ home, key: await loadSigningKey(secrets) });
const agent = createAgent({
  sites: await loadSiteOptions(home, secrets), // the paired sites (see "Pairing")
  runtimes: [importRuntime('claude', import.meta.resolve('@uncage/runtime-claude'))],
  grantStore, // the agent builds its guard from it
  secrets,
  onGrantPending: (e) => console.log(`${e.origin} asks for new capabilities: run uncage sites accept`),
});

await agent.start(); // resolves once every site loop has started, not once connected
agent.status(); // per site: state, transport, lastError, outbox stats, activeRuns
// a site paired or revoked by another process while running:
// await agent.addSite(site); await agent.removeSite(siteKey);
// shutdown: await agent.stop();
```

`sites[].hubUrl` is the hub's base URL including its base path. `token` is the machine token (a
string or an async function, read again on every `hello` and HTTP request). Two sites may not share
a site key, i.e. the same host and port (`createAgent` throws). Other options: `home` (default `os.homedir()`), `name`, `os`,
`agentVersion` (sent in `hello`), `outbox` bounds, `spool` (`maxBytes`, default 512 MiB, see "Large outputs"), `logger`, `fetch`, `link` (reconnect
`backoff`, default 250 ms to 30 s, and `flushDelayMs`, default 20 ms) and `environment` (where runs
execute; default `sandboxedRunEnvironment`, see "Sandbox and egress proxy"). With `grantStore` the
agent builds its guard itself (`createGrantGuard` over that store, with each loaded runtime's
`modelHosts`), so the guard and the pending manifests can never come from two stores; `grants` (a
guard of your own) is only for an agent without a grant store, and passing both throws. With
`grantStore` the agent fetches a site's new manifest and keeps it pending (`onGrantPending`); with
`grantStore` and `secrets` it forgets a site the hub revoked.

`agent.addSite(site)` starts a link for a site paired while the agent runs (before `start()` it is
only added); a site key already linked rejects with code `already_running`, and after `stop()` with
`stopped`. `agent.removeSite(siteKey)` stops that link like `stop()` does for all (its active runs end
`run.incomplete`, `agent_stopped`; queued reports are flushed best-effort; it waits for the runs'
backends) and forgets it; an unknown key does nothing. Neither touches the site's files:
`revokeSite` / `removeSite` from the pairing API do that, after the daemon has dropped the link.
`start`, `stop`, `addSite` and `removeSite` run one at a time, in call order.

## What is stored locally

Per site, under `<home>/.uncage/sites/<siteKey>/` (`siteKey` is the hub URL host with port,
lowercased, characters outside `[a-z0-9.-]` replaced by `_`):

| File | Content |
| --- | --- |
| `state.json` | the command cursor, the 4096 most recent command ids, active run ids, a `sessionId` to `{ runtime, nativeRef?, settings? }` map, and the replay floor (see below) |
| `outbox.jsonl` | reports not yet confirmed by the hub; confirmations append an `{"ack":n}` marker, and once the file is over 1 MiB it is rewritten without the confirmed reports (to its header alone when everything is confirmed) |
| `audit.jsonl` | one line per command or runtime action (and `audit.jsonl.1`, the previous generation) |
| `spool/<fileId>`, `spool/<fileId>.json` | an oversized report field waiting to be uploaded to the hub as a file, and its metadata; removed once uploaded (see "Large outputs") |

Besides the per-site files: `<home>/.uncage/sites.json` (the paired sites: site key, origin, hub
URL, machine id), `<home>/.uncage/grants/<siteKey>.json` (the signed grant) and
`<siteKey>.pending.json` (a manifest awaiting confirmation), `<home>/.uncage/runtime-state/<siteKey>/<runtime>/`
(a runtime's per-site native state) and, only without an OS secret store,
`<home>/.uncage/secrets/` (see "Secret store"). Machine tokens and the grant signing key live in the
OS secret store. A site's folder is `<home>/Uncage/<siteKey>/`.

Files are created `0600` (directories `0700`) on POSIX; rewrites are atomic and fsynced. **No session data is
stored**: no messages, no event history, no prompts. The hub owns sessions, runs and logs; the agent
only remembers enough to resume (a native runtime session reference, where its cursors stand).
A corrupt `state.json` is renamed `state.json.corrupt-<timestamp>` and the agent starts empty.

**Replay floor.** An agent that starts without its state (deleted or corrupt `state.json`) while the
hub already has its reports, or that finds the hub's command log behind its own cursor (the hub lost
its log), reads the command log again from the start. Commands up to the hub's newest seq at that
`hello` may have run before, so a `startRun` among them is never launched: it is audited as a deny
and answered `commandResult { ok: false, error: { code: 'invalid_request' } }`, and the hub fails the
run if it is still queued. Other commands (`createSession`, settings, ...) are applied again. The
floor clears once the agent commits a command past it.

**Stale `startRun`.** The hub marks a `startRun` whose run is no longer `queued` when it hands the
command out `stale: true` (the run already started, ended, or was cancelled). The agent audits it
(`command.startRun`, decision `info`, `detail.stale: true`), advances its cursor and never launches
it; no `commandResult` is sent.

If the agent restarts while runs were active, each one is reported `run.incomplete` with reason
`agent_restarted`; on `agent.stop()` active runs end `run.incomplete` with `agent_stopped`, and
`stop()` resolves only after each run's runtime has ended (at most `STOP_WAIT_MS`, 7 s, per run,
also for a run that already ended and whose backend still lingers) and its scratch dir is removed.

`agent.start()` takes `<home>/.uncage/agent.lock` (`<pid> <process start time>`, plus on Linux
`<boot id>/<start ticks>` from `/proc`, which a clock step does not move; one whose process is gone,
or whose pid now belongs to another process, is taken over; a live pid whose identity cannot be
compared reliably keeps the lock) and releases it
on `stop()`. Only while holding it does each site link remove the run scratch dirs a crashed process
left under `<home>/.uncage/sites/<siteKey>/runs/`, before it accepts any command; when another live
agent holds the lock, nothing is swept. Taking over a stale lock is serialized by a second exclusive
file (`agent.lock.takeover`), so of two processes that find the same stale lock exactly one ends up
holding it. The lock and the guard are written to a temp file and hard-linked into place, so neither
ever exists without its content. The same lock is exported for other processes that change a home's files:
`takeAgentLock(home, logger?)` resolves its release, or null when another live agent holds it;
`agentLockHolder(home)` is the live holder's pid, or null. `start()` also removes the bubblewrap
socket dirs (`<tmpdir>/uncage-bw-<pid>-*`) of agent processes that are gone (`sweepSocketDirs`).

Command ids from the hub (`sessionId`, `runId`, `approvalId`, `toolCallId`) must be letters,
digits, `_` and `-` (1–128 characters, `ID_PATTERN` in `@uncage/protocol`); any other id answers
`commandResult { ok: false, error: { code: 'invalid_request' } }`. No hub-chosen id ever names a
file or directory.

## Transports

Per site `transport` is `auto` (default), `ws` or `http`. Both carry the same bodies; see the
[agent protocol reference](../../apps/docs/src/content/docs/reference/agent-protocol.md).

- `http`: `POST /agent/hello`, long-poll `GET /agent/commands?after=`, `POST /agent/reports`.
- `ws`: one WebSocket at `<base>/agent/ws` (`wss` for https); frames `hello`, `pull`, `reports`.
  The agent pings every third of an idle timeout (75 s) and drops a silent connection.
- `auto`: tries WebSocket first and falls back to HTTP only when the upgrade is refused with 404,
  405, 426 or 501 (the server does not offer WebSocket); it tries WebSocket again after 5 minutes.
  Any other failure (401, 503, network) is retried with backoff on WebSocket.

Failures are classified as `unauthorized`, `incompatible`, `gap`, `rejected` or `unavailable`.
After a network or 5xx error the link reconnects with exponential backoff and full jitter. A
`revoke` command, or a hub answer of `unauthorized`, ends the link for good (`revoked`; pair the
machine again). A protocol the hub does not share ends it as `incompatible`. Readers ignore unknown
frame types, command ops, event types and fields.

## Outbox and overflow

Reports (events, tool calls) are written to `outbox.jsonl` before they are sent, numbered with a
contiguous `seq` the hub confirms with a cursor. After a crash or a lost connection the agent resends
from the hub's cursor; the hub applies each report once. Batches stay within 1000 reports and 4 MiB.
A report once sent keeps its `seq` (the hub may still be applying it after a timeout); only a hub
cursor below the agent's own (the hub lost data) renumbers the outbox.

The outbox bound (64 MiB and 24 hours by default, `outbox: { maxBytes, maxAgeMs }`) applies to
droppable events: over it the agent drops the oldest **incremental** events (`message.delta`,
`tool.updated`) that were never sent, and ends the affected run as `run.incomplete` with reason
`outbox_overflow`, `droppedReports` (how many) and `outcome` (the terminal event the run would have
had, e.g. `run.completed`). Non-droppable reports are always kept, even over the bound. A run that
lost incremental events therefore never looks complete.

### Large outputs

Before a report is queued, each top-level string field of an event payload over 256 KiB
(`SPILL_FIELD_BYTES`) is written to `spool/` and replaced by its first 64 KiB
(`SPILL_PREVIEW_BYTES`, cut on a UTF-8 character boundary) plus an entry in the payload's
`spilled[]`: `{ field, file: { fileId, name, mediaType, bytes } }` (name `<event type>.<field>.txt`,
`text/plain`). Before sending a batch, the agent uploads every spooled field through the hub's file
routes (`POST /agent/files`, `PUT /agent/files/:id/chunks/:index` in 1 MiB chunks,
`POST /agent/files/:id/complete`, which checks size and SHA-256), always over HTTP, also with the
WebSocket transport. A report naming a file goes out only once that file is ready on the hub, and
reports keep their order behind it; the reports queued before it are sent meanwhile. An upload that
fails on the network or with a 5xx (or 408/429) is retried with the link's backoff, sending only the
chunks the hub has not accepted, without dropping the connection: commands keep arriving. After 10
such failures while the hub otherwise answers (`spillRetry.maxAttempts`; a hub that is down entirely
counts nothing), the field falls back inline as below (truncated when too large, the run
`run.incomplete`). The spool survives a restart, and a repeated upload is a no-op on the hub.
The spool is bounded (`spool.maxBytes`, default 512 MiB per site, `SPOOL_MAX_BYTES`): past it the
oldest entries are evicted, and a field that alone exceeds it is not spooled (its report goes as
it is, truncated when too large). An evicted field, or one whose spool entry cannot be read back
after a restart, is reported like an upload that failed after its retries with its bytes gone: the
report keeps its preview, loses its `spilled[]` entry (no link to a file that never arrives), is
marked `truncated` with `originalBytes`, and its run ends `run.incomplete`. The
whole value is then downloadable from the hub (`GET /api/files/:id`). Droppable incremental events
(`message.delta`, `tool.updated`) and events without a session are never spilled.

A hub that refuses the file (an older hub without file routes answers 404; a value over the hub's
`maxFileBytes` answers 413) gets the field back inline, which then goes the way it did before files
existed: whole when the report fits a batch, else truncated as below, its run ending
`run.incomplete`.

A single report still too big for a batch (over 4 MiB minus 64 KiB as JSON) is truncated when it is
queued: an event keeps its small payload fields (ids, names; long strings become `''`) plus
`truncated: true` and `originalBytes`, and its run ends `run.incomplete` as above; a command result's
`data` becomes `{ truncated: true, originalBytes }`. A site tool call with such an input is refused
(`invalid_request`, "tool input too large") before it is reported.

## Audit log

Every command and every runtime action (a site tool call, an approval request, an approval
decision) passes the grant guard and is appended to `audit.jsonl` as `{ at, site, sessionId?,
runId?, action, grantRef, decision, detail? }` with `decision` of `allow`, `deny` or `info`. Entries
never contain prompt text, tool inputs, commands or paths, only kinds, names, lengths and codes. The file rotates to `audit.jsonl.1` at 10 MiB (one generation kept).

## Runtimes

The agent does not depend on any runtime package (`@uncage/runtime-claude`, `-codex`, `-acp`); it
loads them on demand. `runtimes` is a list of sources `{ id, load() }` that load a `Runtime` (the
neutral contract in `@uncage/protocol`, described in the
[runtimes reference](../../apps/docs/src/content/docs/reference/runtimes.md)).
`importRuntime(id, specifier, { exportName?, options? })` loads a module with `import()`; the export
(default `default`) is a runtime or a factory `(options) => runtime` (possibly async). Pass a
resolved specifier (`import.meta.resolve('@uncage/runtime-claude')`) or a file URL: relative ones
resolve against the agent's own module. Each source is loaded, probed and asked for its capabilities
in isolation, each step with a 15 s timeout: one that throws, times out, reports `available: false`,
has a `meta.id` other than `id` (`id mismatch`) or declares capabilities that fail the protocol
schema (`invalid capabilities: …`) is marked unavailable with a reason and does not affect the others
or the agent. The statuses (with capabilities) are in `agent.runtimes()` and in `hello`.

### Run environment

Every run is prepared by a `RunEnvironment` (option `environment`): `siteShell(site)` (`none` or
`workspace`), `isolation(meta)` (`isolated` or `shared` native state) and `prepare(args)`, which
returns the run's `PreparedExec`: workspace, scratch dir, state dir, child env, shell, network
allowlist, proxy, launch wrapper, whether an outer sandbox is present, and `cleanup()`. The agent's
default is `sandboxedRunEnvironment` (see "Sandbox and egress proxy"), which builds on
`defaultRunEnvironment({ home, env?, extraEnv?, shell? })`, the unconfined base (used alone only in
tests):

- workspace `<home>/Uncage/<siteKey>` and scratch dir `<home>/.uncage/sites/<siteKey>/runs/<uuid>`
  (a fresh random UUID, never the hub's `runId`; both `0700`; the scratch dir is removed after the
  run's terminal event, once the runtime has ended);
- **isolated** native state in `<home>/.uncage/runtime-state/<siteKey>/<runtimeId>` (`0700`) when the
  runtime can relocate its state (`meta.stateEnv`) and one of its `meta.credentialEnv` variables is
  set to a non-empty value; otherwise **shared** (the user's own runtime state). Each runtime's isolation is in
  `hello.runtimes` (`RuntimeInfo.isolation`);
- the child env is the agent's env cut to `BASE_ENV_ALLOW` (OS basics, locale, proxy and CA
  variables), the runtime's `requiredEnv` and `credentialEnv`, and `extraEnv`;
- shell `shell` (default `workspace`) for every site; no network allowlist, proxy, wrapper or outer
  sandbox.

From the prepared exec the host derives `RunExec.innerSandbox` (the runtime's own sandbox: on for
`nests`, on for `standalone-only` only without an outer sandbox, off for `none`) and, when a proxy
is set, routes the env through it (both cases of `HTTPS_PROXY` / `HTTP_PROXY`, `NO_PROXY` keeping
loopback reachable). A site whose shell is `none` sees a runtime that cannot enforce it
(`enforcement.shellNone: false`) as unavailable, and its sessions and runs are refused
`runtime_unavailable`. The shell `prepare` returns is checked again: a run prepared with shell
`none` on such a runtime fails `runtime_unavailable` before the runtime starts. `prepare` also gets
the site's `origin` (when known) and the run's skill names (`skills`).

**Attachments.** A `startRun` may name files the user attached (`attachments: AttachmentRef[]`).
Before the runtime starts, the agent checks each against the runtime's
`capabilities.attachments` (`images` for `image/*`, `files` for anything else, `maxBytes` each), then
downloads it (`GET /agent/files/:id`, over HTTP) to `<scratchDir>/attachments/<n>-<name>` (`0600`,
created exclusively; `n` counts from 1; the name is the basename with control, bidi and zero-width
characters removed, at most 240 bytes), verifying its size and SHA-256. The runtime gets them as
`RunInput.attachments` (`{ name, mediaType, path }`). The scratch dir is read-write inside the
sandbox (Seatbelt, bubblewrap, Landlock) and removed with the run. A runtime that asks before reading one of
those files (Claude Code asks for any path outside its cwd) is answered `allow` without a question
and without the workspace grant: it is exactly a file the user attached to this run (the absolute path
it was downloaded to, no alias), still a regular file with one link, the same inode and the real path
it had when downloaded, while the run is live (audited `approval.auto`, `attachment: true`); every
other path (another run's attachment, a symlink, hard link or file put in its place, a swapped
directory) goes to the guard. Nothing is silently dropped: an
attachment the runtime cannot take, one that does not match its size or hash, one the hub does not
serve, or `attachments` the agent cannot read in the command (malformed, more than 20) fail the run
`run.failed` with `invalid_request` (`internal` when the hub cannot be reached) and a reason naming the attachment (and the runtime).
The check of an attachment path (`lstat` and `realpath`) and the runtime's own read of it are two
separate steps, so a swap in between (a symbolic link or a rename) would pass (residual TOCTOU,
review M6). Making the swap needs a shell or another way to write in the run's scratch dir, and
whatever can do that can already read the swapped-in target itself under the same sandbox: the
exception does not widen what a run can read.

### Site tools over MCP

For a runtime that declares `siteTools: 'mcp-http'`, the host starts one loopback MCP server per run
(`startSiteMcpServer`, Streamable HTTP with JSON responses, `http://127.0.0.1:<port>/mcp`) when the
run offers tools, and passes it as `RunInput.siteTools.mcp` (`{ name: 'site', url, token }`). Every
request needs the per-run bearer token (else 401). `tools/call` goes through the same
`callSiteTool` as in-process tools: guard, confirmation and audit. When the run ends or is
cancelled, in-flight calls answer `run_ended` and the server closes.

### Events

The host maps runtime events to hub events: `message.started` (with `role: 'assistant'`),
`message.delta` (with a per-message `chunkIndex`), `message.completed` and `tool.*` as they are,
`warning` → `system.warning`, `run.ended` → `run.completed` (with `durationMs`) or `run.failed`.
`session.ref` is stored in `state.json` and never reported; the next run of the session resumes it,
and a `native_session_lost` failure clears it. Invalid or unknown events are dropped, `extensions`
over 16 KiB are dropped with one `system.warning`, and a runtime that ends without `run.ended` or
throws fails `runtime_error`. On cancel the runtime's signal aborts; a runtime that ignores it is cut
off after the cancel grace and reported `run.cancelled`. After `run.ended` the host keeps reading
(and dropping) the runtime's events for at most 10 s, then asks it to return. A run's cleanup waits
for its runtime to end (the adapters end their iterable only once the backend process has exited):
at most `LINGER_KILL_MS + STOP_WAIT_MS` (17 s) when the runtime reported the end itself, at most
`STOP_WAIT_MS` (7 s) for a cancelled or stopped run. The next run of the same session waits (at most
`STOP_WAIT_MS`) for the previous run's runtime to end before it prepares, so it never resumes a
native session the old backend is still writing.

Each run writes one audit entry `run.started` (`decision: info`, `detail: { runtime, isolation }`)
with the isolation of its prepared environment (`PreparedExec.isolation`). The isolation in
`hello.runtimes` is a forecast (`RunEnvironment.isolation`); a run whose prepared isolation differs
reports `system.warning` `isolation_changed`.

## Grants

Every command and runtime action calls `GrantGuard.check(site, action, { origin })` inside the agent
(`origin`: the site's origin, from its hub URL); a denial is
audited and answered with the matching error (a denied `updateSettings` answers `commandResult
{ ok: false }`). `cancelRun` is applied first and audited after, never blocked: stopping work is the
fail-safe direction, and a slow guard does not delay it.
A site tool call the run was not offered is audited as a deny (`tool.<name>`, code
`tool_not_offered`) without asking the guard.

A runtime's approval request is checked as `runtime.<kind>` first (the action carries the request's
`command`, `path`, `host` and `url` as `target`, and a site tool confirmation the tool name as `tool`;
the audit entry never does): a denial answers the runtime
`deny` and nothing reaches the site. In the `grant` tier an allowed request is answered `allow` at
once (audited `approval.auto`); otherwise the site gets `approval.requested` and decides. A site tool
marked `requiresConfirmation` asks the same way before its call (so in the `grant` tier it is
auto-allowed too); a refusal answers the runtime `tool_declined` and the call never reaches the site.

A site's decision on an approval is checked together with the request it answers: an `allow` for a
request outside the grant is refused, and the runtime gets `deny`.

`createGrantGuard({ store, siteKeyOf, workspaceOf, runtimeHostsOf })` is the real guard (I4). It
checks against the grant in `~/.uncage/grants/<siteKey>.json` (0600, dir 0700), signed with the
machine's Ed25519 key (secret store account `grant-signing-key`, one line of base64 PKCS8 DER); a
grant that does not verify, whose hash is not its manifest's, or whose origin is not the site
it is stored for, counts as none and is audited
`grant.invalid` (in the site's audit log: `createAgent` wires the `grantStore` it is given). The signature protects grants from the sandboxed runtime and from sync or backup
tools; another process of the same user can read the key.

- No accepted grant: `grant_pending` for everything but the `revoke` and `grantUpdate` commands.
- `startRun`: runtime in `manifest.runtimes` (when set), permission within `maxPermission`, every
  skill in `manifest.skills`. Site tools: in `manifest.tools`.
- Runtime actions: `shell` needs `shell: 'workspace'`; `read`/`edit` paths must lie inside the site
  workspace after resolving every symlink (`~` paths, and on Windows drive-relative, UNC and device
  paths, are refused); `network` hosts and URLs must match the site origin
  (`host:port`), `network.allow` or the runtime's model hosts (`hostAllowed`, shared with the egress
  proxy), and a network request naming no host passes only with `maxPermission: 'grant'`. With
  `maxPermission: 'read'`, `edit`, `shell`, `mcp` and `other` are refused.
- A pending (not yet accepted) manifest grants nothing: what only it would allow is
  `grant_pending` ("run `uncage sites accept <site>`"), the rest `grant_denied`. `grantRef` is the
  accepted manifest hash.

The guard sees only what a runtime asks about. Actions a runtime takes without asking (whatever its
native permission mode allows on its own) are bounded by the OS sandbox and the egress proxy, not by
the guard.

`unrestrictedGrantGuard()` allows everything; it is for tests only and never a default (`grants` is a
required option).

### Confirmation, acceptance and revocation

`grantText(input, locale)` is the plain-language confirmation (title, warnings, one line per
capability; lines that widen an accepted grant start "New:"; site-supplied text is made safe to
print). `pickConfirmMode({ platform, isTTY })` picks `gui` (a native dialog: macOS outside SSH,
Linux with a display and zenity or kdialog, an interactive Windows session), `tty` (the user types
the site's domain) or `none` (only a matching `acceptHash` accepts). `confirmGrant` asks; a dialog
that cannot be shown falls back and is never a decline.

- `acceptSite({ home, siteKey, secrets, grants, confirm?, acceptHash?, runtimes, sandbox })` (CLI:
  `uncage sites accept`) accepts the pending manifest, signs it as the grant and tells the hub.
  Declining an upgrade changes nothing; declining a site that never had an accepted grant
  disconnects it (`revokeSite`).
- `revokeSite({ home, siteKey, secrets, grants })` (CLI: `uncage sites revoke`) revokes the machine
  on the hub (best-effort) and calls `removeSite`: the token, grant, pending manifest, registry
  entry, the site's agent state (`~/.uncage/sites/<key>`) and runtime state
  (`~/.uncage/runtime-state/<key>`) are removed; the site's folder is kept.

A grant accepted while a run is in progress applies to the guard at once; the run keeps the network
allowlist and sandbox it was prepared with until it ends. A grant accepted by another process (the
CLI while the agent runs) is picked up by the running agent's guard and run environment within one
command poll.

## Pairing

A computer pairs with a site in two steps: it gets a machine token for the signed-in user's account,
then the user accepts the site's manifest on the computer. See the
[pairing page](../../apps/docs/src/content/docs/concepts/pairing.md).

- `discoverSite(url)` reads `<origin>/.well-known/uncage` (`{ hub, pairPage }`; a 404 means
  `<origin>/uncage`). It refuses (`PairError` `pair_rejected`) a site that is not `https://`
  (`http://` only for `localhost`, `127.x.x.x`, `[::1]`) and a hub on another origin.
- `connectLoopback({ url, home, secrets, grants, confirm, name, os, runtimes, sandbox, openBrowser })`
  starts a one-shot callback server on `127.0.0.1:<random port>`, opens the pair page with a PKCE S256
  challenge, the callback and a random `state`, waits (10 minutes, `LOOPBACK_TIMEOUT_MS`) for the
  browser to deliver the code, and exchanges code + verifier at `POST <hub>/agent/pair/exchange`.
- `connectTicket({ …, ticket })` redeems a one-time ticket at `POST <hub>/agent/pair/ticket`.

Both check the hub's answer (same origin, a manifest that matches its hash; otherwise that machine
is revoked and the call rejects `pair_rejected`), store the token in the secret store and the
manifest as pending, register the site in `sites.json`, then call `confirm`: `connected` (grant
signed), `pending` (nobody could be asked; `acceptSite` finishes it) or `declined` (the machine is
revoked on the hub and nothing is kept). Any failure after the token is stored undoes the pairing the
same way. A computer already holding a token or registry entry for the
site rejects with `already_bound` (one account per site per computer). Other `PairError` codes:
`ticket_expired`, `ticket_used`, `pair_code_invalid`, `timeout`. `listSites(home)` and
`loadSiteOptions(home, secrets)` read the registry; the latter gives `createAgent` its `sites`, each
token read from the secret store (cached, read again after a `401`).

## Secret store

`openSecretStore({ home })` opens the OS store, probed once: macOS Keychain (`security`), Linux
Secret Service (`secret-tool` on a reachable D-Bus session) or Windows Credential Manager
(PowerShell). Only when the OS store is clearly absent (not installed, no session bus, no Secret
Service, no default keychain) does it fall back to `0600` files under `<home>/.uncage/secrets/`,
with a `warning` for `uncage doctor`. A store that is present but failing (locked, timed out,
prompt dismissed) rejects instead, so tokens already in it are never hidden by an empty file store.
Values are single-line printable ASCII (at most 1024 characters) and never pass on a command line.
Accounts: `token:<siteKey>` (`tokenAccount`) for machine tokens, `grant-signing-key` for the grant
key. The macOS Keychain was tested for real; the Linux and Windows backends only against fakes.

## Sandbox and egress proxy

`sandboxedRunEnvironment({ home, grants })` is the default run environment (spec §6.4). It detects
the sandbox kind once (`detectSandbox`): `seatbelt` (macOS), `bwrap` (Linux with working
bubblewrap), `landlock` (Linux, only when `landrun` ≥ 0.1.17 enforces every rule: Landlock ABI ≥ 9),
else `weak` (working directory and proxy only; Windows and other Linux computers, labelled in the
confirmation). For every run it:

- plans the sandbox (`planSandbox`): read-write the site's folder (read-only in the `read` tier),
  the run's scratch dir and the runtime's per-site state dir; read-only system, toolchain, `PATH`
  and runtime install dirs; denied `~/.uncage`, `~/Uncage`, `~/.ssh`, `~/Documents`, `~/Desktop`,
  `~/Downloads`, cloud credential dirs, `~/.docker`, `~/.gnupg` and, on macOS, `~/Library/Keychains`;
  everything else denied;
- starts a per-run egress proxy (`startEgressProxy`) allowing the site origin, the manifest's
  `network.allow` and the runtime's `modelHosts`, and audits each distinct decision as
  `network.<host>`. Names are resolved in the agent; a name under a public registrable domain must
  resolve to a public address (DNS rebinding into the user's network is refused);
- wraps every backend launch: `sandbox-exec` with a per-run profile written outside the scratch dir
  (Seatbelt), bubblewrap with its own network and pid namespaces and a bridge serving the proxy on
  `127.0.0.1:3128` inside (bwrap), or `landrun` (TCP to the proxy's port only, on any host);
- with a real sandbox, runs a runtime only with isolated per-site state and a login usable there:
  one of its `credentialEnv` variables, or a `CredentialBroker` login (`claudeKeychainBroker`: on
  macOS the short-lived Claude access token from the Keychain, never the refresh token). Otherwise
  the runtime is unavailable for the site with a reason and hint (`claude setup-token`).

`describeSandbox({ home, siteKey, meta })` returns the kind, the plan and the Seatbelt profile a run
would get (for `uncage doctor --sandbox`). `minimalAgentEnv` / `reexecWithMinimalEnv` restart the
agent with a minimal environment (phase 6 wires it in): on macOS a sandboxed run can read the
start-up environment of same-user processes.

What each sandbox kind was shown to block, what was not run (Landlock, Windows) and the residual
risks (same-user process environments, detached processes outliving a stopped run on macOS, the
Seatbelt local-address match) are recorded in
[compatibility.md](../../docs/compatibility.md#10-trust-phase-4) and summarized in the
[sandbox reference](../../apps/docs/src/content/docs/reference/sandbox.md). The adversarial suites
run with `UNCAGE_SANDBOX_TESTS=1` (`src/sandbox/*.sandbox.test.ts`); Linux runs in Docker with
the repository's `scripts/sandbox-linux.sh`.

## Status

Phases 2 to 4 of the 1.0 rebuild: agent core, transports, outbox, audit and runtime hosting, tested
end to end against the hub over HTTP and WebSocket in `@uncage/testkit` (with a fake runtime); the
three runtime packages on the `Runtime` contract (live results in
[compatibility.md](../../docs/compatibility.md#10-runtimes-phase-3)); pairing, the secret store,
signed grants and the guard, the OS sandbox and the egress proxy (phase 4,
[compatibility.md](../../docs/compatibility.md#10-trust-phase-4)). Not yet: the CLI (phase 6),
which wires these together as `uncage connect`, `uncage sites accept|revoke` and `uncage doctor`.
CI also runs this package's tests on Windows.

MIT licensed. Docs: https://uncage-dev.vercel.app/docs/
