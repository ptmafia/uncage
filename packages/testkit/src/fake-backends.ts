import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SpawnSpec } from '@uncage/protocol';

/**
 * The scripted backends (`fake-codex/server`, `fake-acp/server` and the fake runtime's child)
 * append one `BackendObservation` per run (per backend process) to the file named by this env var.
 */
export const FAKE_RECORD_ENV = 'UNCAGE_FAKE_RECORD';

/**
 * What a scripted backend saw of its own run:
 * - `spawned`: its own launch (`process.execPath`, `process.argv.slice(1)`, cwd and the full env);
 * - `nativeMode`: the native permission mode it ran under (fake runtime: the tier's
 *   `permissions[tier].native`; fake Codex: `<thread sandbox>/<approvalPolicy>`, e.g.
 *   `workspace-write/on-request`; fake ACP: the session mode at prompt time);
 * - `innerSandbox`: whether its own sandbox is on (fake Codex: `sandboxPolicy` other than
 *   `externalSandbox`), null when it has none or was not told;
 * - `resumedFrom`: the native session it resumed, if any;
 * - `skills`: the skill names it was given (fake Codex / ACP: parsed from the `<uncage-skills>` preamble);
 * - `siteToolCalls`: the site tools it called, in order; `shellRan`: whether a shell command ran;
 * - `runId`: set only by backends that know the Uncage run id (the fake runtime's child);
 * - `childPids`: processes it started in its own process group and left running (the `background`
 *   and `slow` scenarios), which must end with the run like the backend itself.
 */
export type BackendObservation = {
  runId?: string;
  spawned: { file: string; args: string[]; cwd: string; env: Record<string, string> } | null;
  nativeMode: string | null;
  innerSandbox: boolean | null;
  resumedFrom: string | null;
  skills: string[];
  siteToolCalls: string[];
  shellRan: boolean;
  pid: number | null;
  childPids?: number[];
};

/** The script of a background child: sleeps 60 s (so a leak in a broken test ends by itself). */
export const BACKGROUND_CHILD_SCRIPT = 'setTimeout(() => {}, 60_000)';

/**
 * Starts a process in the caller's process group that the caller leaves running, like a backgrounded
 * shell command (`cmd &`) or a dev server, and records its pid in `obs.childPids`.
 */
export function spawnBackgroundChild(obs: BackendObservation): number | undefined {
  const c = spawn(process.execPath, ['-e', BACKGROUND_CHILD_SCRIPT], { stdio: 'ignore', windowsHide: true });
  c.on('error', () => undefined);
  c.unref();
  if (c.pid !== undefined) (obs.childPids ??= []).push(c.pid);
  return c.pid;
}

/**
 * A backend's observation in the making. `turnStarted()` marks the process as having served a run;
 * `flush()` then appends the observation once (also run on exit and SIGTERM). A process that never
 * served a turn (a probe or capabilities handshake) records nothing, so it cannot be taken for a run.
 */
export type ObservationRecorder = { obs: BackendObservation; turnStarted(): void; flush(): void };

/**
 * Starts recording inside a scripted backend process. Once a turn has started (`turnStarted()`),
 * the line is appended at most once, by the first `flush()`, or when the process exits or is
 * terminated (SIGTERM/SIGINT/SIGHUP) before that. Without `UNCAGE_FAKE_RECORD`, or without a turn,
 * nothing is written.
 */
export function startRecording(init: Partial<BackendObservation> = {}): ObservationRecorder {
  const file = process.env[FAKE_RECORD_ENV];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const obs: BackendObservation = {
    spawned: { file: process.execPath, args: process.argv.slice(1), cwd: process.cwd(), env },
    nativeMode: null,
    innerSandbox: null,
    resumedFrom: null,
    skills: [],
    siteToolCalls: [],
    shellRan: false,
    pid: process.pid,
    ...init,
  };
  let written = false;
  let served = false;
  const flush = (): void => {
    if (written || !served || !file) return;
    written = true;
    appendFileSync(file, `${JSON.stringify(obs)}\n`);
  };
  process.on('exit', flush);
  for (const [sig, n] of [
    ['SIGTERM', 15],
    ['SIGINT', 2],
    ['SIGHUP', 1],
  ] as const) {
    process.on(sig, () => {
      flush();
      process.exit(128 + n);
    });
  }
  return {
    obs,
    turnStarted: () => {
      served = true;
    },
    flush,
  };
}

/** Every observation in `file` (empty when the file does not exist). */
export function readObservations(file: string): BackendObservation[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as BackendObservation);
}

/** Where a scripted backend keeps native sessions across its processes: next to the record file. */
export function fakeStateFile(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const record = env[FAKE_RECORD_ENV];
  return record ? join(dirname(record), name) : null;
}

/** The text that starts the skills preamble (`skillsPreamble` in `@uncage/protocol`). */
export const SKILLS_PREAMBLE_START = '<uncage-skills>';

/**
 * Splits a prompt into the skill names of a leading `<uncage-skills>` preamble and the rest (the
 * text that picks the scenario).
 */
export function splitSkillsPreamble(text: string): { skills: string[]; rest: string } {
  const start = text.indexOf(SKILLS_PREAMBLE_START);
  if (start < 0) return { skills: [], rest: text };
  const endTag = '</uncage-skills>';
  const end = text.indexOf(endTag, start);
  const block = end < 0 ? text.slice(start) : text.slice(start, end + endTag.length);
  const skills = [...block.matchAll(/<skill name="([^"]+)">/g)].map((m) => m[1]!);
  const rest = (text.slice(0, start) + (end < 0 ? '' : text.slice(end + endTag.length))).trim();
  return { skills, rest };
}

/**
 * The built script of a scripted backend: `dist/<name>.js` next to the built testkit. From the
 * sources (testkit's own tests), the copy `vitest.global-setup.ts` bundles into
 * `node_modules/.cache/uncage-testkit-fakes/`.
 */
function fakeScript(name: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const file = basename(here) === 'src' ? join(here, '..', 'node_modules', '.cache', 'uncage-testkit-fakes', `${name}.js`) : join(here, `${name}.js`);
  if (!existsSync(file)) throw new Error(`scripted backend not built: ${file} (run \`pnpm --filter @uncage/testkit build\`)`);
  return file;
}

/**
 * The scripted `codex` executable: `node <testkit>/dist/fake-codex/server.js`. With
 * `app-server` (or no argument) it serves the Codex 0.170.0 app-server protocol over stdio; it also
 * answers `--version` and `login status`. See `fake-codex/server.ts` for its env knobs.
 */
export function fakeCodexCommand(): SpawnSpec {
  return { file: process.execPath, args: [fakeScript('fake-codex/server')] };
}

/** The scripted ACP agent: `node <testkit>/dist/fake-acp/server.js` (ACP v1 over stdio). See `fake-acp/server.ts`. */
export function fakeAcpCommand(): SpawnSpec {
  return { file: process.execPath, args: [fakeScript('fake-acp/server')] };
}
