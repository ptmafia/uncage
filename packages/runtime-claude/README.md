# @uncage/runtime-claude

Runs Claude Code as an Uncage 1.0 runtime through the official Claude Agent SDK
(`@anthropic-ai/claude-agent-sdk` 0.3.327, pinned). It implements the neutral `Runtime` contract of
`@uncage/protocol` (see the [runtimes reference](../../apps/docs/src/content/docs/reference/runtimes.md)):
streaming messages and tool steps, approvals, site tools, site skills, resume and cancel.

> 1.0 is in development (`1.0.0-next`). This package does not carry the 0.x `claudeAdapter` API.

## Use

The agent loads runtimes lazily. It does not depend on this package; resolve it yourself:

```ts
import { createAgent, importRuntime } from '@uncage/agent';

const agent = createAgent({
  sites: [/* … */],
  runtimes: [importRuntime('claude', import.meta.resolve('@uncage/runtime-claude'))],
});
```

The default export is `createClaudeRuntime(options?)`. Options: `executable` (path to Claude Code;
default `claude` found on `PATH`, not the SDK's bundled binary). The other options are test hooks.

Prerequisite: Claude Code installed and logged in (`claude`, then `/login`). `probe()` runs
`claude --version` and `claude auth status`: not found → `available: false` with an install hint;
not logged in → `login: 'missing'` with the hint "Run `claude` and log in (or `claude setup-token`
for per-site isolation)". A run that is not logged in ends `auth_required`.

## What a run does

- **One Claude Code process per run**, started through `spawnRun` with the run's `exec.wrap`, cwd
  `exec.workspace` and exactly `exec.env` plus the declared additions: `CLAUDE_CONFIG_DIR` (when
  `exec.stateDir` is set), `CLAUDE_AGENT_SDK_CLIENT_APP` and the SDK's own protocol variables
  (`SDK_ENV_ADDITIONS`). Nothing else from the SDK's or the agent's environment reaches it.
- **Cancel**: an abort interrupts Claude Code, then kills its process tree after 3 s
  (`KILL_GRACE_MS`); the run's events end only once Claude Code has exited. After the terminal
  event Claude Code may finish writing its session; it is killed if it is still running 10 s later
  (`LINGER_KILL_MS`). On macOS and Linux Claude Code runs in its own process group; once it has exited (by itself or
  killed), whatever it left running there (a backgrounded shell command, a dev server) gets SIGTERM,
  then SIGKILL 3 s later. On Windows `taskkill /T /F` ends the tree only while Claude Code still runs.
- **Nothing is loaded from the workspace or the user's settings**: `settingSources: []` (no hooks,
  `CLAUDE.md`, MCP servers or permission rules from `.claude/`), the user's claude.ai MCP connectors
  are off (`disableClaudeAiConnectors`), and Claude Code's bundled skills are not offered
  (`skills` lists only the site's own).
- **Site tools** run as the in-process SDK MCP server `site` (`siteTools: 'in-process'`). A call never
  asks through `canUseTool`; it goes to the host's `callSiteTool` (guard, confirmation, audit).
- **Site skills** are written as a local plugin under `<scratchDir>/claude-plugin` (never the
  workspace), with inline shell forms neutralized and `disableSkillShellExecution` set.
- **Attachments**: images inline (base64), other files listed by path for Claude Code to read
  (`attachments.maxBytes` 25 MiB).
- **Models** come from `supportedModels()`, read by a short-lived Claude Code with a minimal
  environment (the documented aliases when it fails). `settings.model` (`default` = Claude Code's own choice) and `settings.effort` (`low`,
  `medium`, `high`, `xhigh`, `max`) are passed through.
- **Resume**: the first `system/init` message yields `session.ref`; a later run resumes it. A resume
  of a session Claude Code no longer has fails `native_session_lost`, and the agent then forgets the
  reference.

Errors: Claude Code not found → `runtime_unavailable`; not logged in → `auth_required`; an
unreadable attachment, invalid site tool schemas or unwritable skills → `invalid_request`; Claude
Code exiting early → `runtime_disconnected`; a failed result → `runtime_error`.

## Tiers

| Tier | `permissionMode` | Built-in tools offered | Asks through `canUseTool` | `exact` |
| --- | --- | --- | --- | --- |
| `read` | `default` | `Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, `TodoWrite`, `Skill` | `WebFetch`, `WebSearch` | yes |
| `write` | `acceptEdits` | the above, `Write`, `Edit`, `NotebookEdit`, and the shell tool (`Bash`; `PowerShell` on Windows) unless the site's shell is `none` | the shell tool, `WebFetch`, `WebSearch` | yes |
| `grant` | `acceptEdits` | as `write` | as `write` (the host answers `allow` itself, guard-checked) | yes |

The "asks" column is sent as tool-wide `permissions.ask` rules. Without them Claude Code runs
read-only shell commands, `acceptEdits` file commands (`mkdir`, `rm`, `mv`, …) and fetches of
preapproved hosts without consulting `canUseTool`. A tool outside the tier is denied without asking.
`bypassPermissions` is never sent.

## Enforcement and state

| Flag | Value | Why |
| --- | --- | --- |
| `shellNone` | `true` | under shell `none` the shell tool leaves the tool list and `canUseTool` denies it without asking |
| `innerSandbox` | `standalone-only` | `sandbox.enabled` follows `exec.innerSandbox`; declared standalone-only because Claude Code's sandbox cannot run inside another one, so the host turns it off under an outer sandbox |
| `settingsInjectionSafe` | `true` | `settingSources: []`; a workspace `.claude/settings.json`, `CLAUDE.md` or `.claude/skills` is not loaded (tested offline and live) |
| `proxyEnv` | `true` | the agent's proxy variables reach Claude Code through `exec.env` |

`meta.stateEnv` is `CLAUDE_CONFIG_DIR`; `meta.credentialEnv` is `CLAUDE_CODE_OAUTH_TOKEN`,
`ANTHROPIC_API_KEY`. The agent's default run environment gives each site its own state dir only when
one of those is set. **The claude.ai keychain login is not visible under a fresh
`CLAUDE_CONFIG_DIR`**: for per-site isolation run `claude setup-token` and put the token in the
agent's environment as `CLAUDE_CODE_OAUTH_TOKEN`. Without it runs use the user's own Claude Code
state (`isolation: 'shared'`, shown in `hello.runtimes`).

## Status

Contract suite (scripted Claude Code) and live suite pass against Claude Code 2.1.318 on macOS: see
[1.0 runtimes (phase 3)](../../docs/compatibility.md#10-runtimes-phase-3). Per-site isolation with a
credential has not been run live. `pnpm --filter @uncage/runtime-claude test` runs the offline
tests; `UNCAGE_LIVE=1 pnpm --filter @uncage/runtime-claude live` runs the live suite (spends a few
cents of model usage; never in CI).

MIT licensed. Docs: https://uncage-dev.vercel.app/docs/
