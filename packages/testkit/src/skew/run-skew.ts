import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import * as agent from '@uncage/agent';
import * as hub from '@uncage/hub';
import * as hubNode from '@uncage/hub/node';
import { PROTOCOL, type ProtocolRange } from '@uncage/protocol';
import { scenario, type SkewResult } from './scenario.js';
import { previousMinors } from './versions.js';

const exec = promisify(execFile);
const packages = ['@uncage/agent', '@uncage/hub', '@uncage/protocol'];
const WORKSPACE = { agent, hub, hubNode, PROTOCOL };

type Build = typeof WORKSPACE;

export type RunSkewOptions = {
  /** `workspace` or an exact published package version. */
  agentFrom: string;
  /** `workspace` or an exact published package version. */
  hubFrom: string;
  agentRange?: ProtocolRange;
  hubRange?: ProtocolRange;
  injectFuture?: boolean;
};

export type { SkewResult } from './scenario.js';

function npm(args: string[], cwd?: string) {
  return exec('npm', [...args, '--fetch-retries=1', '--fetch-timeout=15000'], {
    cwd, shell: process.platform === 'win32', timeout: 90_000,
  });
}

async function install(root: string, version: string): Promise<Build> {
  assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/, 'Use an exact published package version');
  const cwd = await mkdtemp(join(root, 'npm-'));
  await npm([
    'install', '--no-save', '--no-package-lock', '--ignore-scripts', '--no-audit', '--no-fund',
    ...packages.map((name) => `${name}@${version}`), '@electric-sql/pglite', 'ws@^8',
  ], cwd);
  // Resolve import-only exports from this installation, with its own transitive and peer dependencies.
  const entry = join(cwd, 'imports.mjs');
  await writeFile(entry, `
export * as agent from '@uncage/agent';
export * as hub from '@uncage/hub';
export * as hubNode from '@uncage/hub/node';
export { PROTOCOL } from '@uncage/protocol';
`);
  return (await import(pathToFileURL(entry).href)) as Build;
}

/** Exercise one version pairing without sharing a database or agent home with any other run. */
export async function runSkew(o: RunSkewOptions): Promise<SkewResult> {
  const root = await mkdtemp(join(tmpdir(), 'uncage-skew-'));
  try {
    const load = (from: string) => (from === 'workspace' ? WORKSPACE : install(root, from));
    const agentBuild = await load(o.agentFrom);
    const hubBuild = o.agentFrom === o.hubFrom ? agentBuild : await load(o.hubFrom);
    return await scenario({
      home: root,
      agent: agentBuild.agent,
      hub: hubBuild.hub,
      hubNode: hubBuild.hubNode,
      agentRange: o.agentRange ?? agentBuild.PROTOCOL,
      hubRange: o.hubRange ?? hubBuild.PROTOCOL,
      overrideAgentRange: o.agentRange,
      overrideHubRange: o.hubRange,
      injectFuture: o.injectFuture ?? false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function publishedVersions(name: string): Promise<string[]> {
  const { stdout } = await npm(['view', name, 'versions', '--json']);
  const versions: unknown = JSON.parse(stdout);
  if (typeof versions === 'string') return [versions];
  assert(Array.isArray(versions) && versions.every((value: unknown) => typeof value === 'string'), `Invalid version list for ${name}`);
  return versions as string[];
}

async function main(): Promise<void> {
  // testkit is private and its package version does not advance with the released packages.
  const current = agent.AGENT_VERSION;
  const [major, minor] = current.split('.');
  const releases = minor === '0' ? [] : await Promise.all(packages.map(publishedVersions));
  const published = releases[0]?.filter((version) => releases.every((versions) => versions.includes(version))) ?? [];
  const previous = previousMinors(published, current);
  const workspace = { agentFrom: 'workspace', hubFrom: 'workspace' };
  assert.equal((await runSkew(workspace)).status, 'compatible');
  for (const version of previous) {
    assert.equal((await runSkew({ ...workspace, agentFrom: version })).status, 'compatible');
    assert.equal((await runSkew({ ...workspace, hubFrom: version })).status, 'compatible');
    console.info(`passed version skew in both directions for ${version}`);
  }
  if (previous.length === 0) {
    const older = { min: [1, 0], max: [1, 0] } as const;
    const newer = { min: [1, 0], max: [1, 1] } as const;
    const disjoint = { min: [2, 0], max: [2, 0] } as const;
    assert.equal((await runSkew({ ...workspace, agentRange: older, hubRange: newer, injectFuture: true })).status, 'compatible');
    assert.equal((await runSkew({ ...workspace, agentRange: newer, hubRange: older, injectFuture: true })).status, 'compatible');
    assert.equal((await runSkew({ ...workspace, agentRange: disjoint, hubRange: newer })).status, 'incompatible');
    console.info(`no previous minors published for ${major}.${minor}; ran workspace×workspace and simulated minors`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
