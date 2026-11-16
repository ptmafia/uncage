# @uncage/testkit

Contract suites and test doubles for the Uncage 1.0 delivery kernel (private, workspace only):

- `hubStoreContract(make)`: behaviour every `HubStore` must have.
- `busContract(make)`: behaviour every wake-only `Bus` must have.
- `kernelScenarios(make)`: hub-level races (concurrent decisions, reports racing cancel and decide)
  over two hub nodes sharing a store.
- `startHubHarness(opts)`: hub nodes over one store, with a registered machine.
- `FakeAgent`: a scripted agent speaking the 1.0 HTTP protocol.

`UNCAGE_PG_URL=postgres://… pnpm --filter @uncage/testkit test` also runs the store and bus
contracts and the kernel scenarios against a real Postgres (`src/store.docker.test.ts`).
