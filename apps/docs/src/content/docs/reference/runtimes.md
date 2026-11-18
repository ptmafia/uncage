---
title: Runtimes (1.0)
description: The 1.0 runtime contract between the Uncage agent and a coding agent (Claude Code, Codex, any ACP agent) — the event set and its hub events, capabilities and enforcement flags, the permission tiers of each runtime, per-site state, shell gating and live status.
---

> This page describes Uncage **1.0** (`1.0.0-next`). It does not apply to 0.x runtime adapters. The generated typedoc `api/` pages are regenerated in phase 7 of the rebuild; until then the types in `@uncage/protocol` (`runtime.ts`) are the source of truth.

A **runtime** is a coding agent installed on the user's machine. The Uncage agent drives it through one neutral contract, so the hub, the website and the grant logic never see a runtime-specific API. Three packages implement it:

| Package | Runtime id | Backend |
| --- | --- | --- |
| `@uncage/runtime-claude` | `claude` | Claude Code through the Claude Agent SDK |
| `@uncage/runtime-codex` | `codex` | `codex app-server` over stdio JSON-RPC |
| `@uncage/runtime-acp` | `acp-<name>` | any Agent Client Protocol (v1) agent over stdio; presets `claude`, `gemini`, `opencode` |

The agent does not depend on them. It loads each one on demand with `importRuntime(id, specifier, { options })`, where the caller resolves the specifier (`import.meta.resolve('@uncage/runtime-claude')` or a file URL). A runtime that fails to load, probe or describe itself is marked unavailable with a reason; the others keep working. Each package's README has its full behaviour.

## The contract

```ts nocheck
interface Runtime {
  readonly meta: RuntimeMeta;
  probe(): Promise<RuntimeProbe>;
  capabilities(): Promise<RuntimeCapabilities>;
  run(input: RunInput, ctx: RunContext): AsyncIterable<RuntimeEvent>;
}
```

- **`meta`**: `id`, `displayName`, and the facts the run environment needs: `stateEnv` (the env var that relocates native state, e.g. `CLAUDE_CONFIG_DIR`, `CODEX_HOME`), `credentialEnv` (env vars carrying a login usable from an isolated state dir), `requiredEnv` (provider variables passed through) and `modelHosts` (model API hosts a proxy must let through).
- **`probe()`**: `{ available, version?, login: 'ok' | 'missing' | 'unknown', reason?, hint? }`. It never throws for a missing or logged-out runtime; it says so with a hint.
- **`run(input, ctx)`**: one run. `input` carries the prompt, attachments, the site tools (`siteTools.tools`, plus `siteTools.mcp` for MCP runtimes), site skills, the permission tier, `settings` (`model`, `effort`), the `nativeRef` to resume, and `exec` (below). `ctx` gives `signal` (cancel), `requestApproval(req)` and `callSiteTool(name, input)`. Both calls go through the agent's host: grant guard and audit (I4). Once `signal` fires they reject, and the adapter treats that as deny.

`RunExec`, prepared by the agent for each run:

| Field | Meaning |
| --- | --- |
| `workspace` | the cwd of the backend |
| `scratchDir` | per-run directory for the adapter's own files (skills, plugins, MCP configs), never the workspace |
| `stateDir` | native state dir (set through `meta.stateEnv`), or `null` for the user's own state |
| `env` | the child environment: the backend gets exactly this plus the adapter's declared additions, never the agent's `process.env` |
| `shell` | `none` or `workspace` |
| `network`, `proxy` | the site's network allowlist and the run's egress proxy |
| `innerSandbox` | whether the runtime's own sandbox is on |
| `wrap` | when set, wraps every backend launch (the OS sandbox) |

Every adapter starts **one backend process per run** and ends it with the run: on cancel it interrupts the backend, kills it after 3 s if it is still running, and ends the run only once the backend has exited; after the terminal event it kills a backend still running 10 s later. On macOS and Linux the backend runs in its own process group, and once it has exited (by itself or killed) whatever it left running in that group, such as a backgrounded shell command or a dev server, gets SIGTERM, then SIGKILL 3 s later. On Windows the kill is `taskkill /T /F`, which ends the backend's whole tree only while the backend is still running: a process the backend left behind after exiting by itself is not reached. The agent's host waits for each run's runtime to end (at most 5 s) before it cleans up the run's scratch dir, and `Agent.stop()` resolves only after that.

## Events

Adapters yield only this fixed set. Native data that maps to no field goes in an event's `extensions` (JSON, at most 16 KiB; larger is dropped with one `system.warning`). The host maps each event to a hub event:

| Runtime event | Hub event |
| --- | --- |
| `message.started { messageId }` | `message.started` with `role: 'assistant'` |
| `message.delta { messageId, text }` | `message.delta` with a per-message `chunkIndex` |
| `message.completed { messageId, text }` | `message.completed` |
| `tool.started { toolId, name, kind, title?, input? }` | `tool.started` |
| `tool.updated { toolId, output? }` | `tool.updated` |
| `tool.completed { toolId, output?, durationMs? }` | `tool.completed` |
| `tool.failed { toolId, error, declined? }` | `tool.failed` |
| `warning { code, message }` | `system.warning` |
| `session.ref { ref }` | not reported: stored in the agent's `state.json` as the session's native ref |
| `run.ended { outcome: 'completed' }` | `run.completed` with `durationMs` |
| `run.ended { outcome: 'failed', error }` | `run.failed` |

`run.ended` comes exactly once, last. `kind` is one of `read`, `edit`, `shell`, `network`, `site`, `mcp`, `other` (readers treat an unknown kind as `other`). An unknown or invalid event is dropped; a runtime that ends without `run.ended` or throws fails `runtime_error`; a cancelled run is reported `run.cancelled` whatever the runtime answers.

Error codes adapters use: `runtime_unavailable` (not found), `auth_required` (not logged in, within 30 s, never hanging), `native_session_lost` (the resumed session is gone, as the backend says: not found; the agent clears the native ref and the next run starts fresh. A resume that times out or fails otherwise is `runtime_error` and keeps the ref), `runtime_disconnected` (the backend exited mid-run), `invalid_request` (an attachment, site tool or skill it cannot take), `policy_denied` (ACP: the agent would run looser than the tier), `runtime_error`.

## Capabilities

| Field | Values |
| --- | --- |
| `siteTools` | `in-process` (Claude), `mcp-http` (Codex, ACP: the agent's per-run MCP server), `none` |
| `approvals`, `resume`, `cancel` | booleans |
| `skills` | `native` (Claude: a plugin in the scratch dir), `prompt` (Codex, ACP: a preamble, files in the scratch dir), `none` |
| `attachments` | `{ images, files, maxBytes }` |
| `models`, `modelsAuthoritative`, `efforts` | what `settings.model` / `settings.effort` accept |
| `permissions` | per tier: `{ native, exact }` (below) |
| `enforcement` | `{ shellNone, innerSandbox, settingsInjectionSafe, proxyEnv }` (below) |
| `unsupported` | a reason for every 1.0 must (`siteTools`, `approvals`, `resume`, `cancel`) that is off; the schema rejects a silent one |

### Enforcement flags

| Flag | Meaning | `claude` | `codex` | ACP |
| --- | --- | --- | --- | --- |
| `shellNone` | the runtime can refuse every shell command (sites with shell `none`) | `true` | `false` | `false` |
| `innerSandbox` | its own sandbox: `nests` (runs inside an OS sandbox), `standalone-only` (only without one), `none` | `standalone-only` | `standalone-only` | `none` |
| `settingsInjectionSafe` | nothing the workspace contains (`.claude/settings.json` hooks, `CLAUDE.md`, `.codex/config.toml`) is loaded | `true` | `false` | `false` |
| `proxyEnv` | the backend's traffic follows the proxy variables in `exec.env` | `true` | `true` | `false` |

`false` is the conservative answer: it is declared until a test proves otherwise. Codex and ACP stay `settingsInjectionSafe: false` even though a live run of claude-agent-acp with the `claude` preset showed planted hooks not taking effect.

## Permission tiers

A run has one tier, chosen by the site within the user's grant:

- **`read`**: inspect only; the adapter refuses edits and commands or asks for them.
- **`write`**: may edit the workspace; what still asks depends on the runtime (tables below).
- **`grant`**: as `write`, but the host answers every approval request `allow` itself after the grant guard allows it (audited `approval.auto`), without asking the site.

Each adapter maps a tier to a native mode, reported as `capabilities().permissions[tier] = { native, exact }`. `exact: false` means the tier was mapped to a stricter native mode, or that the backend's own rules may let it act without asking, so the tier rests on the OS sandbox ([Sandbox](/docs/reference/sandbox/)). `bypassPermissions`, `danger-full-access` and `dangerFullAccess` are never sent.

### Claude Code (`claude`)

| Tier | `native` | Tools | Asks | `exact` |
| --- | --- | --- | --- | --- |
| `read` | `default` | `Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, `TodoWrite`, `Skill` | web tools | yes |
| `write` | `acceptEdits` | + `Write`, `Edit`, `NotebookEdit`, and `Bash` (`PowerShell` on Windows) unless shell is `none` | shell and web tools | yes |
| `grant` | `acceptEdits` | as `write` | as `write` (answered by the host) | yes |

Asking is enforced with tool-wide `permissions.ask` rules. Runs load nothing from the workspace or the user's settings (`settingSources: []`), and the user's claude.ai connectors and Claude Code's bundled skills are disabled.

### Codex (`codex`)

| Tier | `native` (`sandbox/approvalPolicy`) | Inner sandbox on | Inner sandbox off | `exact` |
| --- | --- | --- | --- | --- |
| `read` | `read-only/on-request` | `readOnly`, no network | `externalSandbox` | no |
| `write` | `workspace-write/on-request` | `workspaceWrite` on the workspace; network only when the site allows hosts | `externalSandbox` | no |
| `grant` | `workspace-write/never` | as `write` | as `write` | no |

No Codex tier is exact: with a shared `CODEX_HOME` (the default, see below) Codex applies the user's own config, so the user's MCP servers and exec-policy rules may act without asking Uncage (`capabilities().extensions.permissionsNote` says so). Under `on-request` Codex asks only for escalations out of its sandbox. Under `read`, a command escalation (a request to run a command outside the read-only sandbox) is declined without asking, and so are file changes and write-access requests; only network approvals are asked. Under `grant` (`never`) it never asks, so **actions inside Codex's sandbox are not checked one by one by the grant guard**: Codex's own sandbox (only without an OS sandbox), the OS sandbox and the proxy bound them. Every approval goes to the client (`approvalsReviewer: 'user'`), and Codex's web search is disabled.

### ACP agents (`acp-*`)

| Tier | Session mode (if offered) | Uncage answers itself | `exact` |
| --- | --- | --- | --- |
| `read` | `plan`, else `default` | rejects edits, deletes, moves, commands and leaving plan mode | only with `plan` and a pinned preset |
| `write` | `acceptEdits`, else `default` | allows edits, deletes and moves of plain in-workspace paths | only with `acceptEdits` and a pinned preset |
| `grant` | as `write` | as `write`; the host allows the rest | as `write` |

Everything else is asked. Only the `claude` preset pins the agent's own permission rules (session `_meta`), so only it can be exact. A run whose agent stays in, or moves to, a looser mode than the tier's fails `policy_denied`. Under `read`, claude-agent-acp's request to leave plan mode is declined and the run completes with the plan as its answer (`warning` `acp_plan_exit_declined`); plan mode may write the plan to `~/.claude/plans/`, which is Claude Code's own state, not the workspace.

## Per-site state and isolation

A run's native state is **isolated** (a per-site state dir, `<home>/.uncage/runtime-state/<siteKey>/<runtimeId>`, passed through `meta.stateEnv`) or **shared** (the user's own state: sessions and settings visible across sites). The mode of each runtime is in `hello.runtimes` (`isolation`), and each run's actual mode is in its `run.started` audit entry.

Which one a run gets depends on the sandbox ([Sandbox](/docs/reference/sandbox/#per-site-runtime-state-and-logins)):

- **With a real OS sandbox** (`seatbelt`, `bwrap`, `landlock`) every run is isolated. A runtime is available to a site only if it can relocate its state and has a login usable there: one of its `credentialEnv` variables set to a non-empty value in the agent's environment, or a credential broker's login (on macOS, Claude Code's short-lived access token read from the Keychain outside the sandbox and passed as `CLAUDE_CODE_OAUTH_TOKEN`; the refresh token never leaves the Keychain). Otherwise the runtime is unavailable for the site, with a reason and a hint (`claude setup-token`, or the variables to set). It never runs with the user's shared state.
- **Under `weak`** (no OS sandbox) a run is isolated when the runtime can relocate its state and a `credentialEnv` variable is set; otherwise it is shared, and the grant confirmation warns that the runtime keeps one conversation history shared with the user's other sites.

| Runtime | `stateEnv` | `credentialEnv` | Under a real sandbox |
| --- | --- | --- | --- |
| `claude`, `acp-claude` | `CLAUDE_CONFIG_DIR` | `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` | available with either variable; on macOS also with the Keychain broker |
| `codex` | `CODEX_HOME` | `CODEX_API_KEY`, `OPENAI_API_KEY` | available only with an API key variable |
| `acp-gemini` | none | `GEMINI_API_KEY`, `GOOGLE_API_KEY` | unavailable (cannot keep per-site state) |
| other ACP agents | none | none | unavailable |

With shared state (only under `weak`), a shared `CODEX_HOME` loads the user's own Codex config, including their MCP servers (a user server named `uncage_site` collides with the site server), and the runtime's credential files and state dirs (`credentialPaths`, `sharedStatePaths`) are the user's own. An isolated run never reads the user's login files: it logs in through its environment.

The child environment holds only an allowlist of OS, locale, proxy and CA variables, plus the runtime's `requiredEnv` and `credentialEnv`, and the adapter's declared additions.

## Shell `none`

A site whose shell is `none` may only use runtimes that can enforce it (`enforcement.shellNone`). Others are shown to that site as unavailable (never silently degraded), and their sessions and runs are refused `runtime_unavailable`. Today that leaves Claude Code, which removes the shell tool from the run and denies it without asking.

## Site tools

Claude Code serves the site's tools in process. For Codex and ACP agents the agent starts one loopback MCP server per run (Streamable HTTP, `http://127.0.0.1:<port>/mcp`, per-run bearer token); the adapter declares it to the backend as `uncage_site` (an ACP agent without HTTP MCP gets a stdio bridge). Every call, in process or over MCP, goes through the host's `callSiteTool`: grant guard, `requiresConfirmation` approval and audit. When the run ends or is cancelled, a pending call answers `run_ended` and the server closes.

## Outer and inner sandbox

Phase 4 supplies the agent's default `RunEnvironment`, `sandboxedRunEnvironment`, and the grant guard, `createGrantGuard`. For each run, `prepare` builds the OS sandbox from the site's accepted grant and returns a `PreparedExec` with:

- `wrap`: the launch wrapper of the **outer sandbox** (`sandbox-exec` with a per-run Seatbelt profile on macOS, bubblewrap or `landrun` on Linux), applied to every backend launch; `null` under `weak`;
- `outerSandbox`: whether a real OS sandbox confines the run;
- `network` and `proxy`: the run's allowlist (the site origin, `network.allow` and the runtime's `modelHosts`) and its own egress proxy, which the host puts in the child environment (`HTTPS_PROXY` / `HTTP_PROXY`, `NO_PROXY` keeping loopback reachable);
- `shell`: the grant's `shell` (`none` without a grant).

The runtime's own sandbox is the **inner sandbox**. `RunExec.innerSandbox` is on for `enforcement.innerSandbox: 'nests'`, on for `standalone-only` only without an outer sandbox, and off for `none`. Claude Code and Codex are `standalone-only`, so under Seatbelt, bubblewrap and Landlock their own sandbox is off and the OS sandbox is the boundary; under `weak` it stays on. `hello.runtimes` reports both per runtime (`outerSandbox`: the sandbox kind or `none`; `innerSandbox`).

The guard decides each `GrantAction`, including `runtimeAction` (every runtime approval request, by kind, with its `target`: `command`, `path`, `host`, `url`, `tool`; never written to the audit log) and site tool calls. Actions a runtime takes without asking are bounded by the OS sandbox and the proxy, not by the guard. Details: [Grants](/docs/concepts/grants/#what-the-guard-checks) and [Sandbox](/docs/reference/sandbox/).

## Live status

What has been verified against real binaries, and what is still open (Codex and Gemini CLI model turns: not logged in on the test machine), is recorded in [compatibility.md, "1.0 runtimes (phase 3)"](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#10-runtimes-phase-3). Live suites run only with `UNCAGE_LIVE=1` and never in CI; CI runs the scripted contract suite for every runtime.

Runs inside the OS sandbox: Claude Code and Claude Code over ACP ran live under Seatbelt on macOS (adversarial runs, every attack blocked); no runtime has run live under bubblewrap or Landlock, and Codex and Gemini have not run under any sandbox. See [compatibility.md, "1.0 trust (phase 4)"](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#10-trust-phase-4).
