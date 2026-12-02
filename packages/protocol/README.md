# @uncage/protocol

The Uncage 1.0 protocol: Zod schemas and TypeScript types shared by the hub, the agent, the runtime
adapters and clients. All object schemas are loose (unknown fields are kept and ignored, I5), and
frames, events and reports decode tolerantly (`decodeTolerant`: an unknown `type` is surfaced, not
rejected).

> 1.0 is in development (`1.0.0-next`). This package does not carry the 0.x `RuntimeAdapter` API.

## Root entry (Web-standard)

`@uncage/protocol` imports nothing from Node (checked at build time on `dist/index.js`), so it runs in
browsers, edge runtimes and React Native:

- protocol version negotiation (`PROTOCOL`, `negotiate`);
- the error catalog (`ERROR_CODES`, `ErrorBody`);
- hub events (`EVENT_TYPES`), agent commands, agent reports, the hub HTTP API bodies and the agent
  WebSocket frames (see the [agent protocol reference](../../apps/docs/src/content/docs/reference/agent-protocol.md));
- **the runtime contract** (`runtime.ts`, spec §7.1): `Runtime` (`meta`, `probe()`,
  `capabilities()`, `run(input, ctx)`), `RunInput` / `RunExec`, `RunContext`
  (`requestApproval`, `callSiteTool`), the fixed event set `RUNTIME_EVENT_TYPES` with
  `parseRuntimeEvent`, `RuntimeCapabilities` with `RuntimeCapabilitiesSchema` (every unsupported
  1.0 must needs a reason), `RuntimeMeta`, `RuntimeProbe`, `RuntimeInfo`, `SiteMcpEndpoint`,
  `SkillSpec`, and the pure helpers `skillsPreamble` (site skills as prompt text),
  `neutralizeSkillMarkdown` and `compactArgs`;
- **capabilities and pairing** (spec §6): `CapabilityManifest` with `CapabilityManifestSchema`
  (loose: unknown fields are kept and hashed), `DEFAULT_MANIFEST`, `isValidNetworkRule` (a
  lowercase `host` or `*.suffix`, optional `:port`, exact IP literals), `canonicalJson` and
  `manifestHash` (`sha256:<hex>` over the canonical JSON, Web Crypto), `permissionWithin`;
  `GrantStatus`, the discovery body (`SiteDiscovery`), the pairing request and answer bodies,
  `TicketIssueResponse`, `TICKET_WARNING`, `TICKET_TTL_MS` (10 min), `PAIR_CODE_TTL_MS` (2 min) and
  `isLoopbackCallback` (only `http://127.0.0.1:<1024-65535>/cb`). Described in the
  [grants](../../apps/docs/src/content/docs/concepts/grants.md) and
  [pairing](../../apps/docs/src/content/docs/concepts/pairing.md) pages.

The runtime contract, the event set, capabilities, tiers and enforcement flags are described in the
[runtimes reference](../../apps/docs/src/content/docs/reference/runtimes.md).

## `@uncage/protocol/node`

Node helpers the runtime adapters share (`dist/node.js`; the root never imports it):

- `spawnRun(spec, { cwd, env, wrap })`: starts a run's backend with `wrap(spec)` when a wrapper is
  set, exactly `env` (never merged with `process.env`), no shell, and on POSIX in its own process
  group;
- `killTree(child, graceMs)`: SIGTERM to the process group (Windows: `taskkill /T /F`), SIGKILL after
  `graceMs`; `killTreeAfter(child, ms)`: `killTree` after `ms` unless the child exits first, and once
  it exited, `reapGroup(child)`: SIGTERM to what it left in its POSIX process group, SIGKILL 3 s
  later (Windows: nothing; `taskkill /T` reaches the tree only while the leader runs);
  `waitExit(child, ms)`; the shared timings `KILL_GRACE_MS` (3 s) and `LINGER_KILL_MS` (10 s);
- a `cmd.exe /d /s /c "<line>"` spec (`isCmdLine`) is spawned with `windowsVerbatimArguments`, and
  `withArgs(spec, args)` appends arguments inside that quoted line;
- `materializeSkills(root, skills)`: writes site skills under a caller-chosen root (a run's scratch
  dir), neutralized, symlink-safe, all validated before anything is written;
- shell-free command resolution: `findCommand`, `resolveCommand` (Windows npm shims run as
  `node <script>`, other `.cmd` files through an absolute `cmd.exe` with every argument quoted),
  `safeExecFile`, `systemTool`.

MIT licensed. Docs: https://uncage-dev.vercel.app/docs/
