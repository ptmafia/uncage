# @uncage/runtime-acp

## 1.0.0-next.0

### Major Changes

- Uncage 1.0 rebuilds the Hub, agent, CLI, runtime adapters and browser clients on the 1.0 protocol. The CLI supports Local Mode with `uncage serve` and connects to sites with `uncage connect`. A site can run on Node with PostgreSQL and Redis, or run the Hub over HTTP in a serverless environment.

  This major version requires a fresh installation. Uninstall the 0.x agent and service, then pair each site again. Local agent state and the 0.x protocol do not carry over.

### Patch Changes

- Updated dependencies
  - @uncage/protocol@1.0.0-next.0

## 1.0 development snapshot

### Major Changes

- Rebuilt on the 1.0 `Runtime` contract of `@uncage/protocol` (breaking; the 0.x `acpAdapter`, the shared agent process, `agent.yaml` configuration and the ACP registry / discovery / consent are gone; discovery returns with the CLI). The default export `acpRuntime` takes a preset (`claude`, `gemini`, `opencode`) or a command. One agent process per run (ACP v1 over stdio, `@agentclientprotocol/sdk` 2.7.0), ended on cancel and after the run together with its process group (POSIX). Tiers map to the `plan` / `acceptEdits` session modes with Uncage answering only in-workspace edits itself; a looser mode fails `policy_denied`. Site tools through the agent's per-run MCP server (`uncage_site`, HTTP or a stdio bridge), skills in the prompt with files under the run's scratch dir. The `claude` preset pins Claude Code's own settings and is verified live with claude-agent-acp 0.108.0; Gemini CLI and OpenCode are not (docs/compatibility.md).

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
