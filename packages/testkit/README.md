# @uncage/testkit

Contract suites and test doubles for the Uncage 1.0 delivery kernel (private, workspace only):

- `hubStoreContract(make)`: behaviour every `HubStore` must have.
- `busContract(make)`: behaviour every wake-only `Bus` must have.
- `kernelScenarios(make)`: hub-level races (concurrent decisions, reports racing cancel and decide)
  over two hub nodes sharing a store.
- `startHubHarness(opts)`: hub nodes over one store, with a registered machine.
- `FakeAgent`: a scripted agent speaking the 1.0 HTTP protocol.
- `fakeRuntime({ script })` / `fakeRuntimeSource(rt)` / `FAKE_CAPABILITIES`: a scriptable in-process
  `Runtime` for the real `@uncage/agent` (emit, approval, site tool, wait for cancel, end, fail,
  throw, sleep, gate, return without end), used by
  `src/agent.e2e.test.ts` (the agent against two real hub nodes over HTTP and WebSocket).

`UNCAGE_PG_URL=postgres://… pnpm --filter @uncage/testkit test` also runs the store and bus
contracts and the kernel scenarios against a real Postgres (`src/store.docker.test.ts`).
