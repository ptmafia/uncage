# Rebuild: which phase brings each package back

On `design/1.0` the pnpm workspace contains `protocol`, `hub`, `testkit`, (from phase 2) `agent` and (from phase 3) `runtime-claude`, `runtime-codex`, `runtime-acp` and (from phase 5) `client`, `react` and `react-ui` and the examples `connected-expo` and `connected-extension` and (from phase 6) `cli`. Everything else stays on disk untouched but is outside `pnpm-workspace.yaml` until its phase. Old 0.4 code stays on `main` and in history; later phases port from there.

| Package / app | Phase |
| --- | --- |
| `packages/protocol` | 1 (rebuilt) |
| `packages/hub` | 1 (rebuilt) |
| `packages/testkit` | 1 (rebuilt) |
| `packages/agent` | 2 (back on design/1.0; `@uncage/testkit` depends on `@uncage/agent`, so contracts and e2e run in testkit) |
| `packages/runtime-claude` | 3 (back on design/1.0; the agent does not depend on it: callers load it with `importRuntime`, and it devDepends on `@uncage/testkit`) |
| `packages/runtime-codex` | 3 (back on design/1.0; the agent does not depend on it: callers load it with `importRuntime`, and it devDepends on `@uncage/testkit`) |
| `packages/runtime-acp` | 3 (back on design/1.0, as above; the ACP registry, discovery and consent return with the CLI in phase 6) |
| `packages/client` | 5 (back on design/1.0, rebuilt on the 1.0 browser API; devDepends on `@uncage/hub` and `@uncage/testkit` for its real-hub tests) |
| `packages/react` | 5 (Task 7; back on design/1.0, rebuilt on `@uncage/client` 1.0 with `/web` and `/native` adapter subpaths; devDepends on `@uncage/hub` and `@uncage/testkit` for its real-hub tests) |
| `packages/react-ui` | 5 (Task 8; back on design/1.0, ported onto `@uncage/react` 1.0 with the Kumi CSS kept; devDepends on `@uncage/hub` and `@uncage/testkit` for its real-hub tests and `demo`; `ConnectMachine` stays until the pairing UI, Task 9) |
| `examples/connected-expo` | 5 (Task 10; back in the workspace on `@uncage/client` / `@uncage/react` 1.0 with `@uncage/react/native`, bearer app tokens; preview, not verified on device; the site routes it signs in with come with `connected-demo` in phase 6) |
| `examples/connected-extension` | 5 (Task 10; back in the workspace on `@uncage/react-ui` 1.0 with the site cookie and `createHub({ trustedOrigins })`; preview, not verified on device; its `extension-mock` e2e returns with `e2e` in phase 6) |
| `packages/cli` | 6 (Task 2; back on design/1.0, rewritten: the 1.0 foundation and the `uncage agent` daemon with its control socket; the runtime packages are optional dependencies loaded with `importRuntime`; the other commands return in Tasks 3-7, the 0.4 service and dashboard are ported from `main` in Tasks 5 and 6) |
| `examples/connected-cloudflare`, `connected-demo`, `nextjs-default-chat`, `react-headless-chat` | 6 |
| `e2e` | 6 |
| `packages/core` | deleted, not coming back |
| `packages/server` | deleted, not coming back |
| `apps/site` | 7 |
| `apps/docs` | 7 |
