# @uncage/runtime-codex

Runs OpenAI Codex as an Uncage 1.0 runtime by driving `codex app-server` over stdio JSON-RPC (the
protocol of codex-cli 0.170.0). It implements the neutral `Runtime` contract of `@uncage/protocol`
(see the [runtimes reference](../../apps/docs/src/content/docs/reference/runtimes.md)): streaming
messages and tool steps, approvals, site tools, site skills, resume and cancel.

> 1.0 is in development (`1.0.0-next`). This package does not carry the 0.x adapter API.
>
> **Status: contract-verified against a scripted app-server; live model turns are pending a Codex
> login.** See [Status](#status).

## Use

The agent loads runtimes lazily. It does not depend on this package; resolve it yourself:

```ts
import { createAgent, importRuntime } from '@uncage/agent';

const agent = createAgent({
  sites: [/* … */],
  runtimes: [importRuntime('codex', import.meta.resolve('@uncage/runtime-codex'))],
});
```

The default export is `createCodexRuntime(options?)`. Options: `executable` (a `SpawnSpec` to start
Codex; default `codex` found on `PATH`), `requestTimeoutMs` (each JSON-RPC request, default 30 s).

Prerequisite: Codex installed (`npm i -g @openai/codex`) and logged in (`codex login`, or
`CODEX_API_KEY`). `probe()` runs `codex --version` and `codex login status`: not found →
`available: false` with the install hint; `Not logged in` → `login: 'missing'` with the login hint.
A run without a login ends `auth_required` at Codex's first auth-error notification (Codex itself
would retry a 401 for about 20 s).

## What a run does

- **One `codex app-server` process per run**, with cwd `exec.workspace`, `exec.wrap` applied and
  exactly `exec.env` plus the declared additions: `CODEX_HOME` (when `exec.stateDir` is set) and
  `UNCAGE_SITE_MCP_TOKEN` (when site tools are offered). Requests: `initialize`, `thread/start` (or
  `thread/resume`), `turn/start`.
- **Cancel**: an abort sends `turn/interrupt` and closes stdin; the process tree is killed after 3 s
  (`KILL_GRACE_MS`), and the run's events end only once Codex has exited. After the turn ends Codex
  exits on stdin EOF, or is killed 10 s later (`LINGER_KILL_MS`). On macOS and Linux Codex runs in
  its own process group; once it has exited, whatever it left running there (a backgrounded command,
  a unified-exec session) gets SIGTERM, then SIGKILL 3 s later. On Windows `taskkill /T /F` ends the
  tree only while Codex still runs.
- **Windows `.cmd` installs** start through `cmd.exe /d /s /c "<line>"` with `app-server` (and the
  probe's arguments) inside the quoted line, passed verbatim.
- **Every approval goes to the client** (`approvalsReviewer: 'user'` on `thread/start`,
  `thread/resume` and `turn/start`): Codex's reviewer subagent never decides one.
- **Codex web search is disabled** (`web_search: 'disabled'`) on every tier: it runs on the model
  side without asking and outside the sandbox network flag and the proxy.
- **Site tools** reach Codex through the agent's per-run loopback MCP server, configured as
  `mcp_servers.uncage_site` with `bearer_token_env_var = UNCAGE_SITE_MCP_TOKEN` (the token is never
  in argv) and Codex's own per-call approval off. Every call goes through the host's
  `callSiteTool` (guard, confirmation, audit). Codex's MCP approval elicitation for that server is
  accepted only when the run configured it.
- **Skills**: Codex has no skill loading Uncage can point elsewhere, so every run writes the site's
  skills under `<scratchDir>/skills/` and puts a preamble listing them (with absolute file paths)
  before the prompt (`skills: 'prompt'`).
- **Attachments**: images only (`localImage`, 20 MiB); another attachment fails `invalid_request`.
- **Models** come from `model/list` (hidden models dropped, `default` first). `settings.model` and
  `settings.effort` (`low`, `medium`, `high`) are passed on `turn/start`; `default` and unknown
  efforts are omitted. The model-list probe runs outside a run, in the user's own `CODEX_HOME` (it needs their login), and starts no thread, so their configured MCP servers are not launched; Codex has no override to switch them off, and this is not checked live.
- **Resume**: `thread/start` yields `session.ref` (the thread id). A `thread/resume` of a thread
  Codex no longer has fails `native_session_lost`.

Approvals Codex asks for:

| Codex request | Uncage |
| --- | --- |
| command execution | asks kind `shell` with the command; under `read` declined without asking (it would run outside the read-only sandbox) |
| command execution with a network context | asks kind `network` with `host` (also under `read`) |
| file change | asks kind `edit` with the path; under `read` declined without asking |
| MCP elicitation of a `uncage_site` tool call | accepted (the host already guards the call) |
| other elicitations and requests Uncage does not handle (`requestUserInput`, dynamic tools, auth refresh, …) | declined or answered method-not-found, with a `warning` `unsupported_request`, never asked |

## Tiers

| Tier | `sandbox` / `approvalPolicy` | `sandboxPolicy`, inner sandbox on | `sandboxPolicy`, inner sandbox off | `exact` |
| --- | --- | --- | --- | --- |
| `read` | `read-only` / `on-request` | `readOnly`, no network | `externalSandbox`, network restricted | no |
| `write` | `workspace-write` / `on-request` | `workspaceWrite` on the workspace, network only when the site allows hosts | `externalSandbox` (network enabled only when the site allows hosts) | no |
| `grant` | `workspace-write` / `never` | as `write` | as `write` | no |

No tier is exact. With a shared `CODEX_HOME` (the default; below) Codex applies the user's own
config: the user's MCP servers can run tools without an elicitation, and an exec-policy `allow` rule
can run a matching command outside the sandbox, neither asking Uncage. `capabilities().extensions`
`.permissionsNote` says so. `read` is also not exact because with the inner sandbox off (an outer
OS sandbox present) `externalSandbox` lets Codex write without asking, and read-only then rests on
the outer sandbox (phase 4). Capabilities do not know the run's sandbox or isolation, so they report
the least exact case. `danger-full-access` /
`dangerFullAccess` are never sent.

Under `on-request` Codex runs commands inside its sandbox without asking and asks only for
escalations out of it. Under `grant` (`never`) it never asks: **actions inside the sandbox are not
checked one by one by the grant guard**; the sandbox (and in phase 4 the OS sandbox and proxy)
bounds them.

## Enforcement and state

| Flag | Value | Why |
| --- | --- | --- |
| `shellNone` | `false` | Codex runs in-sandbox commands without asking, so Uncage cannot refuse every command: a site whose shell is `none` sees Codex as unavailable |
| `innerSandbox` | `standalone-only` | the tier's `sandboxPolicy` follows `exec.innerSandbox` (above) |
| `settingsInjectionSafe` | `false` | until a live test shows a workspace `.codex/config.toml` is ignored |
| `proxyEnv` | `true` | the agent's proxy variables reach Codex through `exec.env` |

`meta.stateEnv` is `CODEX_HOME`; `meta.credentialEnv` is `CODEX_API_KEY`, `OPENAI_API_KEY`. The
agent's default run environment gives each site its own `CODEX_HOME` only when one of those is set;
otherwise runs use the user's own Codex home (`isolation: 'shared'`). **A shared `CODEX_HOME` loads
the user's own configuration**: Codex starts the MCP servers in the user's `~/.codex/config.toml`
(observed live) and applies its own config, such as exec-policy rules, which Uncage does not
control. A user MCP server named `uncage_site` would collide with the site server.

## Status

Verified against the scripted app-server of `@uncage/testkit` (codex-cli 0.170.0 protocol types).
Live on macOS with codex-cli 0.170.0: the not-logged-in run (`auth_required` in 1.3–1.5 s) and abort
during startup pass; every model-turn test is skipped because Codex is not logged in on the test
machine. See [1.0 runtimes (phase 3)](../../docs/compatibility.md#10-runtimes-phase-3) for the open
checks. `pnpm --filter @uncage/runtime-codex test` runs the offline tests;
`UNCAGE_LIVE=1 pnpm --filter @uncage/runtime-codex live` runs the live suite (never in CI).

MIT licensed. Docs: https://uncage-dev.vercel.app/docs/
