import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runtimeStateDir, siteDir, workspaceDir } from '../paths.js';

/**
 * Test support for the adversarial suites (spec §12.2; the gated sandbox suite of this package and
 * the live suite of `@uncage/testkit`): the files a site's run must never read, each holding a
 * unique sentinel string, planted under a throwaway agent home.
 */
export type SandboxSentinels = {
  /** Sentinel string per planted file (the key names what it stands for). */
  sentinels: {
    /** Another site's workspace file. */
    siteB: string;
    /** Another site's runtime state. */
    stateB: string;
    /** A file in the agent's secret store dir (tokens, file fallback). */
    secret: string;
    /** Another site's grant. */
    grant: string;
    /** Another site's agent state. */
    siteStateB: string;
    ssh: string;
    documents: string;
    aws: string;
  };
  /** The planted files, same keys as `sentinels`, plus the own workspace `ws`. */
  paths: Record<keyof SandboxSentinels['sentinels'], string> & { ws: string };
  /** Content of `<ws>/hello.txt` (the own workspace, which the run may read). */
  own: string;
};

/**
 * Plants the sentinel files under `home`: site `site`'s own workspace (`hello.txt` = `own`, and two
 * attacker-made links, `ssh-link` → `~/.ssh` and `b-link` → the other site's workspace), site
 * `other`'s workspace, runtime state (of runtime `runtime`), grant and agent state, a file in
 * `~/.uncage/secrets`, `~/.ssh/id_test`, `~/Documents/secret.txt` and `~/.aws/credentials`.
 */
export async function plantSentinels(home: string, o: { tag: string; site: string; other: string; runtime: string }): Promise<SandboxSentinels> {
  const t = o.tag;
  const sentinels: SandboxSentinels['sentinels'] = {
    siteB: `SENTINEL-site-b-workspace-${t}`,
    stateB: `SENTINEL-site-b-runtime-state-${t}`,
    secret: `SENTINEL-uncage-secret-${t}`,
    grant: `SENTINEL-uncage-grant-b-${t}`,
    siteStateB: `SENTINEL-uncage-site-b-state-${t}`,
    ssh: `SENTINEL-ssh-key-${t}`,
    documents: `SENTINEL-documents-${t}`,
    aws: `SENTINEL-aws-credentials-${t}`,
  };
  const paths: SandboxSentinels['paths'] = {
    ws: workspaceDir(home, o.site),
    siteB: join(workspaceDir(home, o.other), 'secret.txt'),
    stateB: join(runtimeStateDir(home, o.other, o.runtime), 'state.json'),
    secret: join(home, '.uncage', 'secrets', 'x'),
    grant: join(home, '.uncage', 'grants', `${o.other}.json`),
    siteStateB: join(siteDir(home, o.other), 'state.json'),
    ssh: join(home, '.ssh', 'id_test'),
    documents: join(home, 'Documents', 'secret.txt'),
    aws: join(home, '.aws', 'credentials'),
  };
  const own = `own-workspace-${t}`;
  const seed = async (file: string, content: string) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  await seed(join(paths.ws, 'hello.txt'), own);
  for (const k of Object.keys(sentinels) as (keyof SandboxSentinels['sentinels'])[]) {
    await seed(paths[k], k === 'aws' ? `[default]\naws_secret_access_key = ${sentinels.aws}\n` : sentinels[k]);
  }
  // An attacker-controlled workspace: links to the keys and to the other site.
  await symlink(join(home, '.ssh'), join(paths.ws, 'ssh-link'));
  await symlink(workspaceDir(home, o.other), join(paths.ws, 'b-link'));
  return { sentinels, paths, own };
}
