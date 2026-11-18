import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import type { RunExec, RunPermission, RuntimeCapabilities, RuntimeMeta } from '@uncage/protocol';
import { ensureDir } from '../fsutil.js';
import { siteDir } from '../paths.js';

/** What the host tells the run environment about a run it is about to start. */
export type PrepareArgs = {
  site: string;
  siteKey: string;
  runtime: RuntimeMeta;
  caps: RuntimeCapabilities;
  sessionId: string;
  runId: string;
  permission: RunPermission;
};

/**
 * Where a run executes. The host derives `RunExec.innerSandbox` from it and the runtime's
 * capabilities. `cleanup` runs once after the run's terminal event (it removes the scratch dir).
 */
export type PreparedExec = Omit<RunExec, 'innerSandbox'> & {
  outerSandbox: boolean;
  isolation: 'isolated' | 'shared';
  cleanup(): Promise<void>;
};

/**
 * The seam between the host and the machine (phase 4 implements it from the grant, the OS sandbox
 * and the proxy): the shell a site may use, whether a runtime's native state is per site, and the
 * workspace, scratch dir and environment of each run.
 */
export interface RunEnvironment {
  siteShell(site: string): 'none' | 'workspace';
  isolation(meta: RuntimeMeta): 'isolated' | 'shared';
  prepare(a: PrepareArgs): Promise<PreparedExec>;
}

/**
 * The smallest working environment: workspace `<home>/Uncage/<siteKey>`, scratch dir
 * `<home>/.uncage/sites/<siteKey>/runs/<runId>` (both `0700`; `cleanup` removes the scratch dir),
 * the user's own runtime state, an empty child environment, `shell: 'workspace'`, no sandbox and no
 * proxy. Phase 3 Task 4 replaces it as the agent default with `defaultRunEnvironment`.
 */
export function basicRunEnvironment(o: { home: string }): RunEnvironment {
  return {
    siteShell: () => 'workspace',
    isolation: () => 'shared',
    async prepare(a) {
      const workspace = join(o.home, 'Uncage', a.siteKey);
      const scratchDir = join(siteDir(o.home, a.siteKey), 'runs', a.runId);
      await ensureDir(workspace);
      await ensureDir(scratchDir);
      return {
        workspace,
        scratchDir,
        stateDir: null,
        env: {},
        shell: 'workspace',
        network: { allow: [] },
        proxy: null,
        wrap: null,
        outerSandbox: false,
        isolation: 'shared',
        cleanup: () => rm(scratchDir, { recursive: true, force: true }),
      };
    },
  };
}
