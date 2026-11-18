# @uncage/runtime-acp

Runs any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP, stable
v1) over stdio as an Uncage 1.0 runtime, with the official `@agentclientprotocol/sdk` 2.7.0 (pinned).
It implements the neutral `Runtime` contract of `@uncage/protocol` (see the
[runtimes reference](../../apps/docs/src/content/docs/reference/runtimes.md)): streaming messages and
tool steps, approvals, site tools, site skills, resume (when the agent supports it) and cancel.

> 1.0 is in development (`1.0.0-next`). This package does not carry the 0.x `acpAdapter`, the
> `agent.yaml` configuration or the ACP registry, discovery and consent (they return with the CLI in
> phase 6).

## Use

The agent loads runtimes lazily. It does not depend on this package; resolve it yourself:

```ts
import { createAgent, importRuntime } from '@uncage/agent';

const acp = import.meta.resolve('@uncage/runtime-acp');
const agent = createAgent({
  sites: [/* … */],
  runtimes: [
    importRuntime('acp-claude', acp, { options: { preset: 'claude' } }),
    importRuntime('acp-mine', acp, { options: { id: 'acp-mine', displayName: 'My agent', command: ['my-agent', '--acp'] } }),
  ],
});
```

The default export `acpRuntime(options)` takes a preset (`{ preset, ...overrides }`, id
`acp-<preset>`) or a full agent (`{ id, displayName, command }`). Options:

| Option | Meaning |
| --- | --- |
| `id` | `acp-<name>` (`/^acp-[a-z][a-z0-9-]{0,31}$/`) |
| `displayName` | shown to users |
| `command` | an argv whose first entry is found on `PATH` (without a shell), or a `SpawnSpec` |
| `env` | added to the agent's env; declared env additions. `exec.env` wins for `PATH`, `HOME`, `NODE_EXTRA_CA_CERTS` and every proxy variable (any case) |
| `preset` | the preset whose facts (state env, credentials, model hosts, session `_meta`) apply; none = a custom agent |
| `mcp` | how site tools reach the agent: `auto` (default; HTTP when the agent supports it, else the stdio bridge), `http`, `stdio`, `off` |

Presets:

| Preset | Command | Status |
| --- | --- | --- |
| `claude` | `claude-agent-acp` (`npm i -g @agentclientprotocol/claude-agent-acp`) | verified live with 0.108.0 |
| `gemini` | `gemini --acp` | handshake and abort verified live; model turns not verified (not authenticated on the test machine) |
| `opencode` | `opencode acp` | not run |

`probe()` and `capabilities()` start the agent once outside any run and complete `initialize`
(answer cached). ACP has no login query, so `login` is `'unknown'`; a run that the agent refuses
with ACP's auth-required error ends `auth_required`, naming the agent's auth methods.

## What a run does

- **One agent process per run**, with cwd `exec.workspace`, `exec.wrap` applied and exactly
  `exec.env` plus `options.env` and the preset's state env var (when `exec.stateDir` is set). Uncage
  declares no `fs/*` or `terminal/*` client capabilities: the agent uses its own tools. On POSIX the
  agent runs in its own process group; once it has exited (by itself or killed), what it left running
  there gets SIGTERM, then SIGKILL 3 s later. On Windows `taskkill /T /F` ends the tree only while
  the agent still runs.
- **Cancel**: an abort answers pending permission requests `cancelled`, sends `session/cancel` and
  closes stdin; the process group is killed after 3 s (`KILL_GRACE_MS`), and the run's events end
  only once the agent has exited. After the turn the agent is killed if it is still running 10 s
  later (`LINGER_KILL_MS`).
- **Approvals**: Uncage selects only `allow_once` / `reject_once` options, never an "always" one (the
  agent may store those outside the session). A request without an `allow_once` option is answered
  `cancelled` with a `warning` `acp_no_allow_once`.
- **Site tools** reach the agent through the agent's per-run loopback MCP server, declared in
  `mcpServers` as `uncage_site`: over HTTP with the bearer token in a header when the agent supports
  HTTP MCP, otherwise through the bundled stdio bridge (`node <bridge> <url>`, token in its env). A
  permission request for one of the run's site tools is allowed without asking: the host's
  `callSiteTool` guards, confirms and audits the call. A native tool that merely shares a site tool's
  name is not a site tool. `mcp: 'off'` offers no site tools (declared in `unsupported`).
- **Skills**: ACP has no skills, so every run writes the site's skills under `<scratchDir>/skills/`
  and sends a preamble listing them (with absolute file paths) before the prompt (`skills: 'prompt'`).
- **Attachments** the agent's `promptCapabilities` do not accept fail `invalid_request`.
- **Mapping**: thoughts, available commands and mode updates are dropped; a plan is one "Plan" step
  with a checklist; usage goes to `run.ended` extensions and `_meta` to `extensions`; `max_tokens` /
  `refusal` stop reasons warn, then complete.
- **Resume** through `session/resume` or `session/load` (`unsupported.resume` otherwise). A resume
  the agent answers with "not found" (`-32002`, or a not-found message) fails `native_session_lost`
  and the agent forgets the ref; a resume that times out or fails otherwise fails `runtime_error`
  and keeps it.
- `redactAcpTraffic(message)` is a helper for logging ACP traffic: it masks MCP bearer tokens,
  auth status payloads and e-mail addresses.

## Tiers

| Tier | Session mode (if offered) | Uncage answers itself | `exact` |
| --- | --- | --- | --- |
| `read` | `plan`, else `default` | rejects `edit`, `delete`, `move`, `execute` and `switch_mode` | only with `plan` and a pinned preset |
| `write` | `acceptEdits`, else `default` | allows `edit`, `delete`, `move` when every path is a plain in-workspace path | only with `acceptEdits` and a pinned preset |
| `grant` | as `write` | as `write`; the host answers everything else `allow` itself (guard-checked) | as `write` |

Everything else is asked through the host. In-workspace means resolved with symlinks followed and
not through a dot-folder or dot-file (`.git`, `.claude`, …). Under `acceptEdits` an edit request that
still arrives is one the agent escalated itself, so it is asked.

A tier is `exact` only when its preferred mode is offered **and** the preset pins the agent's own
permission rules (only `claude` does); any other agent may act on its own rules whatever its mode,
and its capabilities say so in `extensions.permissionsNote`. Before the first session the modes are
unknown and no tier is exact. Uncage never picks `bypassPermissions`. If the agent cannot switch to
the tier's mode and would stay in a looser one, or moves itself to a looser mode mid-run, the run
fails `policy_denied`.

**`read` and plan mode.** Leaving plan mode (`switch_mode`) is declined. claude-agent-acp then ends
the turn; the read run completes with the plan as its last message and a `warning`
`acp_plan_exit_declined`. In plan mode Claude Code may write its plan to `~/.claude/plans/` without
asking: that is Claude Code's own state, not the workspace.

## The `claude` preset

claude-agent-acp runs Claude Code. Its session `_meta.claudeCode.options` pins: `settingSources: []`
(nothing from the workspace's or the user's settings), `skills: []` and
`disableClaudeAiConnectors` (no bundled skills, no claude.ai connectors), `permissions.ask` on
`Bash`, `PowerShell`, `Monitor`, `WebFetch`, `WebSearch` (so each asks), no inline shell from
skills, `allowDangerouslySkipPermissions: false`, and MCP servers delivered over stdin. It shares
Claude Code's state env (`CLAUDE_CONFIG_DIR`), credential env (`CLAUDE_CODE_OAUTH_TOKEN`,
`ANTHROPIC_API_KEY`) and model hosts. As with `@uncage/runtime-claude`, the claude.ai keychain login
is not visible under a fresh `CLAUDE_CONFIG_DIR`: per-site isolation needs `claude setup-token` and
`CLAUDE_CODE_OAUTH_TOKEN`.

## Enforcement and state

| Flag | Value | Why |
| --- | --- | --- |
| `shellNone` | `false` | an agent may run commands its own rules allow without asking: a site whose shell is `none` sees ACP agents as unavailable |
| `innerSandbox` | `none` | Uncage controls no ACP agent's sandbox |
| `settingsInjectionSafe` | `false` | agents load their own settings from the workspace (claude-agent-acp reads `<cwd>/.claude/settings.json` itself; with the pinned `_meta` planted hooks did not take effect live, but the flag stays `false`) |
| `proxyEnv` | `false` | whether an agent honours proxy variables is unknown |

A custom agent has no state env, so its runs always use the user's own agent state
(`isolation: 'shared'`).

## Status

Contract suite against the scripted ACP agent of `@uncage/testkit`: pass. Live on macOS: the
`claude` preset (claude-agent-acp 0.108.0) passes; Gemini CLI is not authenticated on the test
machine, so its model turns are unverified; OpenCode has not been run. See
[1.0 runtimes (phase 3)](../../docs/compatibility.md#10-runtimes-phase-3).
`pnpm --filter @uncage/runtime-acp test` runs the offline tests;
`UNCAGE_LIVE=1 pnpm --filter @uncage/runtime-acp live` runs the live suite (Gemini also needs
`UNCAGE_LIVE_GEMINI=1`; never in CI).

MIT licensed. Docs: https://uncage-dev.vercel.app/docs/
