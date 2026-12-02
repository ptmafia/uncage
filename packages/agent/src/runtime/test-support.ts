// Test helpers for the agent's own tests (not exported from the package).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunContext, RunInput, Runtime, RuntimeCapabilities, RuntimeEvent, RuntimeProbe } from '@uncage/protocol';
import type { PrepareArgs, RunEnvironment } from './environment.js';

/** Valid capabilities: in-process site tools, every must supported. */
export const TEST_CAPABILITIES: RuntimeCapabilities = {
  siteTools: 'in-process',
  approvals: true,
  resume: true,
  cancel: true,
  skills: 'prompt',
  attachments: { images: false, files: false, maxBytes: 0 },
  models: [],
  modelsAuthoritative: false,
  efforts: [],
  permissions: {
    read: { native: 'read', exact: true },
    write: { native: 'write', exact: true },
    grant: { native: 'grant', exact: true },
  },
  enforcement: { shellNone: true, innerSandbox: 'none', settingsInjectionSafe: true, proxyEnv: false },
};

export type Script = (input: RunInput, ctx: RunContext) => AsyncIterable<RuntimeEvent>;

/** A runtime whose run is whatever the test scripts; records every input. */
export function scriptedRuntime(
  id: string,
  script: Script,
  o: { probe?: RuntimeProbe; capabilities?: () => Promise<unknown> } = {},
): Runtime & { inputs: RunInput[] } {
  const inputs: RunInput[] = [];
  return {
    meta: { id, displayName: id, stateEnv: null, credentialEnv: [], requiredEnv: [], modelHosts: [] },
    inputs,
    probe: async () => o.probe ?? { available: true, version: '1', login: 'ok' },
    capabilities: (o.capabilities as (() => Promise<RuntimeCapabilities>) | undefined) ?? (async () => TEST_CAPABILITIES),
    run(input, ctx) {
      inputs.push(input);
      return script(input, ctx);
    },
  };
}

/** A run environment over a temp dir: workspace `<root>/ws`, `env: {}`, records prepares and cleanups. */
export async function stubEnvironment(): Promise<RunEnvironment & { prepared: PrepareArgs[]; cleanedUp: string[]; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'uncage-env-'));
  const prepared: PrepareArgs[] = [];
  const cleanedUp: string[] = [];
  return {
    root,
    prepared,
    cleanedUp,
    siteShell: () => 'workspace',
    isolation: () => 'shared',
    async prepare(a) {
      prepared.push(a);
      const scratchDir = join(root, 'runs', a.runId);
      return {
        workspace: join(root, 'ws'),
        scratchDir,
        stateDir: null,
        env: {},
        shell: 'workspace',
        network: { allow: [] },
        proxy: null,
        wrap: null,
        outerSandbox: false,
        isolation: 'shared',
        cleanup: async () => {
          cleanedUp.push(a.runId);
          await rm(scratchDir, { recursive: true, force: true });
        },
      };
    },
  };
}
