# Rebuild: which phase brings each package back

On `design/1.0` the pnpm workspace contains `protocol`, `hub`, `testkit` and (from phase 2) `agent`. Everything else stays on disk untouched but is outside `pnpm-workspace.yaml` until its phase. Old 0.4 code stays on `main` and in history; later phases port from there.

| Package / app | Phase |
| --- | --- |
| `packages/protocol` | 1 (rebuilt) |
| `packages/hub` | 1 (rebuilt) |
| `packages/testkit` | 1 (rebuilt) |
| `packages/agent` | 2 (back on design/1.0; `@uncage/testkit` depends on `@uncage/agent`, so contracts and e2e run in testkit) |
| `packages/runtime-claude` | 3 |
| `packages/runtime-codex` | 3 |
| `packages/runtime-acp` | 3 |
| `packages/client` | 5 |
| `packages/react` | 5 |
| `packages/react-ui` | 5 |
| `examples/connected-expo` | 5 |
| `examples/connected-extension` | 5 |
| `packages/cli` | 6 |
| `examples/connected-cloudflare`, `connected-demo`, `nextjs-default-chat`, `react-headless-chat` | 6 |
| `e2e` | 6 |
| `packages/core` | deleted, not coming back |
| `packages/server` | deleted, not coming back |
| `apps/site` | 7 |
| `apps/docs` | 7 |
