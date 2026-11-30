# @uncage/runtime-claude

## 1.0.0-next.0

### Major Changes

- Uncage 1.0 rebuilds the Hub, agent, CLI, runtime adapters and browser clients on the 1.0 protocol. The CLI supports Local Mode with `uncage serve` and connects to sites with `uncage connect`. A site can run on Node with PostgreSQL and Redis, or run the Hub over HTTP in a serverless environment.

  This major version requires a fresh installation. Uninstall the 0.x agent and service, then pair each site again. Local agent state and the 0.x protocol do not carry over.

### Patch Changes

- Updated dependencies
  - @uncage/protocol@1.0.0-next.0

## 1.0 development snapshot

### Major Changes

- Rebuilt on the 1.0 `Runtime` contract of `@uncage/protocol` (breaking; the 0.x `claudeAdapter`, permission modes and `allowBypass` are gone). The default export `createClaudeRuntime` is loaded by the agent with `importRuntime`. One Claude Code process per run (the user's `claude` on PATH, Agent SDK 0.3.327), started with exactly the run's environment, ended on cancel (interrupt, then kill after 3 s) and after the run together with what it left in its process group (POSIX). Tiers `read` / `write` / `grant` map to `default` / `acceptEdits` with a tool allowlist and `permissions.ask` on shell and web tools; nothing is loaded from the workspace or the user's settings, claude.ai connectors and bundled skills are off. Site tools in process, site skills as a plugin under the run's scratch dir, per-site state through `CLAUDE_CONFIG_DIR` when `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` is set. Verified live with the user's shared state (docs/compatibility.md); per-site isolation with a credential has not been run live yet.

## 0.4.0

### Minor Changes

- Uncage 0.4: React Native apps and browser extensions become entry points, and one installed agent serves every Uncage site. `@uncage/client` and `@uncage/react` run in React Native (async headers, native file uploads, `reconnect()`, device approval, storage-adapter session persistence); the hub adds `trustedOrigins`, HTTP device approval routes, `onAttention` with `expoPushNotifier`, and `installInfo.connectUrl`; the CLI adds one-click connect (`uncage://` handler, `uncage connect` with a native confirmation and site identity checks), `uncage dashboard`, and a QR code in `uncage setup`. Breaking for custom implementations: `UncageClient` requires `reconnect`, `lookupDevice` and `decideDevice`; `UncageStore` requires `client`; `PersistSessionMode` accepts a storage adapter and restores asynchronously.

### Patch Changes

- Updated dependencies
  - @uncage/protocol@0.4.0

## 0.3.1

### Patch Changes

- @uncage/protocol@0.3.1

## 0.3.0

### Minor Changes

- Uncage 0.3: the hub runs anywhere (traditional mode on a Node server, FaaS mode on Vercel, Cloudflare Workers and other Fetch platforms with only Postgres), computers connect over WebSocket or HTTPS streaming (connected protocol 2), any Agent Client Protocol agent can be offered (new `@uncage/runtime-acp`, auto-detected from the ACP registry with consent), and the one-command installer supports macOS, Linux and Windows. Breaking: `@uncage/hub` root is Web-standard (`toNodeHandler`, `attachWebSocket`, `pgliteHubStore` move to `@uncage/hub/node`), `createHub` requires `store`, `hub.handler` → `hub.fetch`, `hub.attach` → `attachWebSocket`, agents must be 0.3 or newer. See https://uncage-dev.vercel.app/docs/reference/migrate-from-0-2/

### Patch Changes

- Updated dependencies
  - @uncage/protocol@0.3.0

## 0.2.0

- Hardening for site-injected tools and skills: schema complexity guard, destructive-action confirmation tools, `.claude` symlink fence, built-in tool name collisions rejected.
- Site skills can never run shell on the machine: inline `` !`cmd` `` and ```` ```! ```` blocks in hub skill markdown (SKILL.md and `.md` skill files) are neutralized, and runs carrying site skills set Claude Code's `disableSkillShellExecution`.
