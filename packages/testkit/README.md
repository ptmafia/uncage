# @uncage/testkit

Contract suites and test doubles for the Uncage 1.0 delivery kernel (private, workspace only):

- `hubStoreContract(make)`: behaviour every `HubStore` must have.
- `busContract(make)`: behaviour every wake-only `Bus` must have.
- `kernelScenarios(make)`: hub-level races (concurrent decisions, reports racing cancel and decide)
  over two hub nodes sharing a store.
- `startHubHarness(opts)`: hub nodes over one store, with a registered machine.
- `FakeAgent`: a scripted agent speaking the 1.0 HTTP protocol.
- `fakeRuntime({ script? })` / `fakeRuntimeSource(rt)` / `FAKE_CAPABILITIES`: a scriptable
  `Runtime` for the real `@uncage/agent` (emit, approval, site tool, wait for cancel, end, fail,
  throw, sleep, gate, return without end), used by
  `src/agent.e2e.test.ts` (the agent against two real hub nodes over HTTP and WebSocket). Every run
  starts one real backend process; without a script it plays the runtime contract scenarios.
- `runtimeContract(name, make)`: behaviour every runtime adapter must have (spec §7, I6), run
  against a scripted backend, with `contractExec` / `contractInput` / `contractContext` / `collect`
  and `recordingTarget(runtime)` (reads the `BackendObservation` each scripted backend appends to
  `UNCAGE_FAKE_RECORD`). `src/runtime.contract.test.ts` runs it against `fakeRuntime`.
- `fakeCodexCommand()` / `fakeAcpCommand()`: the scripted `codex` (app-server protocol of
  codex-cli 0.170.0, types in `src/fake-codex/protocol.ts`) and ACP v1 agent, as `node` + the built
  script. They play the same scenario words (`simple`, `background`, `approval`, `site-tool`,
  `slow`, `crash`, `shell`, `unknown-native`, `remember <w>` / `recall`, `not-logged-in`); their
  `UNCAGE_FAKE_*` env knobs are listed at the top of each `server.ts`. In `background` and `slow`
  the backend starts a child it leaves running in its process group (`childPids` in its
  observation); the contract requires that child, like the backend, to be gone after the run
  (POSIX).

- `runtimeLiveSuite(name, make, opts)` / `liveAgentE2e(name, specifier, opts)`: the live suite each runtime
  package runs against its real backend (`src/*.live.test.ts`, `pnpm --filter <runtime> live`).
  It runs only with `UNCAGE_LIVE=1` (`LIVE`), never in CI; results are in `docs/compatibility.md`.

`UNCAGE_PG_URL=postgres://… pnpm --filter @uncage/testkit test` also runs the store and bus
contracts and the kernel scenarios against a real Postgres (`src/store.docker.test.ts`).
