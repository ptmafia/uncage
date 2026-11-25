import { fakeRuntime, type FakeRuntime } from './fake-runtime.js';

/** The JSON-serializable options of `fakeRuntime` (no scripts): what a config file can pass. */
export type FakeRuntimeModuleOptions = Omit<NonNullable<Parameters<typeof fakeRuntime>[0]>, 'script'>;

/**
 * `@uncage/testkit/fake-runtime`: the fake runtime as a module a runtime loader can import
 * (`importRuntime(id, specifier, { options })`, the CLI's `config.runtimes.extra`). Its default export
 * is a factory; without options it is the scenario-mode fake (`simple`, `slow`, `approval`, …, see
 * `fakeRuntime`) with id `fake`.
 */
export default function createFakeRuntime(options: FakeRuntimeModuleOptions = {}): FakeRuntime {
  return fakeRuntime(options);
}
