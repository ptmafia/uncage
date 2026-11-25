import { execFile } from 'node:child_process';
import { open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDir } from './fsutil.js';
import { silentLogger, type AgentLogger } from './logger.js';
import { agentDir } from './paths.js';

/**
 * The agent lock: `<home>/.uncage/agent.lock` (0600), one line `<pid> <start ms>`. One agent at a
 * time owns a home's run dirs; a CLI command that changes a site's files under a running daemon
 * (`uncage sites revoke`) holds the same lock when no daemon runs.
 *
 * A lock whose holder is gone is taken over. Taking over is serialized by a second O_EXCL file,
 * `agent.lock.takeover` (review B11): only its holder may remove a stale lock, after reading it again,
 * so two processes that both saw the same stale lock never both end up holding it, and one never
 * removes the lock the other has just written.
 */

/** Who holds (or held) a lock: a pid and that process's start time (epoch ms; 0 when unknown). */
export type LockOwner = { pid: number; start: number };

/** This process's identity in lock files. */
export const SELF: LockOwner = { pid: process.pid, start: Math.round(performance.timeOrigin) };

/** Agent lock files held by this process. */
const heldLocks = new Set<string>();

/** The agent lock file of `home`. */
export function agentLockFile(home: string): string {
  return join(agentDir(home), 'agent.lock');
}

const format = (o: LockOwner): string => `${o.pid} ${o.start}\n`;

/** Parses a lock file's content (`<pid>` from older agents, or `<pid> <start>`); null when unusable. */
export function parseOwner(raw: string): LockOwner | null {
  const [p, s] = raw.trim().split(/\s+/);
  const pid = Number.parseInt(p ?? '', 10);
  if (!Number.isInteger(pid) || pid <= 0 || String(pid) !== p) return null;
  const start = s === undefined ? 0 : Number.parseInt(s, 10);
  return { pid, start: Number.isFinite(start) && start > 0 ? start : 0 };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Slack between a recorded start time and the one `ps` reports (whole seconds). */
const START_SLACK_MS = 3000;

/** The start time `ps` reports for `pid` (epoch ms), or null when it cannot tell. */
function processStart(pid: number): Promise<number | null> {
  if (process.platform === 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' }, timeout: 2000 }, (err, out) => {
      if (err) return resolve(null);
      const t = Date.parse(String(out).trim().replace(/\s+/g, ' '));
      resolve(Number.isFinite(t) ? t : null);
    });
  });
}

/**
 * Whether `o` is a live process that is the one that wrote the lock. A pid that is alive but was
 * started at another time is a reused pid (after a reboot, typically): the lock is stale (review B11).
 * Without a recorded start time, or when `ps` cannot tell, a live pid counts as the holder.
 */
export async function ownerAlive(o: LockOwner): Promise<boolean> {
  if (!pidAlive(o.pid)) return false;
  if (o.pid === SELF.pid) return o.start === 0 || Math.abs(o.start - SELF.start) <= START_SLACK_MS;
  if (o.start === 0) return true;
  const started = await processStart(o.pid);
  if (started === null) return true;
  return Math.abs(started - o.start) <= START_SLACK_MS;
}

async function readOwner(file: string): Promise<{ owner: LockOwner | null; exists: boolean }> {
  try {
    return { owner: parseOwner(await readFile(file, 'utf8')), exists: true };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { owner: null, exists: false };
    throw e;
  }
}

/** Creates `file` exclusively with `me` in it; false when it exists. */
async function createExclusive(file: string, me: LockOwner): Promise<boolean> {
  let fh;
  try {
    fh = await open(file, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
  try {
    await fh.writeFile(format(me));
  } finally {
    await fh.close();
  }
  return true;
}

const sameOwner = (a: LockOwner | null, b: LockOwner | null) => a !== null && b !== null && a.pid === b.pid && a.start === b.start;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long a taker waits for another process's takeover in progress before giving up. */
const TAKEOVER_WAIT_MS = 5000;

/**
 * @internal The lock protocol for one owner `me` (tests run two owners in one process).
 * Resolves `'held'` (the lock now names `me`), or the live holder.
 */
export async function acquireLock(
  file: string,
  me: LockOwner,
  // A lock naming this owner's own pid is not held by it (the caller checked): left by a previous
  // process with that pid.
  alive: (o: LockOwner) => Promise<boolean> = async (o) => o.pid !== me.pid && (await ownerAlive(o)),
): Promise<'held' | LockOwner> {
  const guard = `${file}.takeover`;
  const deadline = Date.now() + TAKEOVER_WAIT_MS;
  for (;;) {
    if (await createExclusive(file, me)) return 'held';
    const seen = await readOwner(file);
    if (!seen.exists) continue;
    if (seen.owner && (await alive(seen.owner))) return seen.owner;
    // Stale (its process is gone, its pid was reused, or the file is garbage): take it over, holding
    // the takeover guard so no other taker removes or writes the lock meanwhile.
    if (!(await createExclusive(guard, me))) {
      const other = await readOwner(guard);
      if (other.exists && (!other.owner || !(await alive(other.owner)))) {
        // A taker crashed while taking over: its guard is stale. Remove it only while it still
        // names that taker.
        const again = await readOwner(guard);
        if (sameOwner(again.owner, other.owner) || (again.exists && !again.owner && !other.owner)) await rm(guard, { force: true });
      } else if (Date.now() > deadline) {
        throw new Error('another process has been taking over the agent lock for too long');
      } else {
        await pause(10 + Math.random() * 20);
      }
      continue;
    }
    try {
      // Read again under the guard: only a guard holder removes the lock, so what is read now stays
      // until this taker removes it (a live owner can only have created it after a removal).
      const now = await readOwner(file);
      if (now.exists && now.owner && !sameOwner(now.owner, seen.owner) && (await alive(now.owner))) return now.owner;
      if (now.exists) await rm(file, { force: true });
      if (await createExclusive(file, me)) return 'held';
    } finally {
      await rm(guard, { force: true }).catch(() => {});
    }
    // Someone created the lock between the removal and this create: loop to read it.
  }
}

/**
 * Takes `<home>/.uncage/agent.lock`, so one agent at a time owns the home's run dirs (and a CLI
 * command changing a site under no daemon holds it like one). A lock whose process is gone (or whose
 * pid now belongs to another process) is taken over. Resolves its release, or null when another live
 * agent (another process, or another agent of this process) holds it, or it cannot be written.
 */
export async function takeAgentLock(home: string, logger: AgentLogger = silentLogger): Promise<(() => Promise<void>) | null> {
  const file = agentLockFile(home);
  if (heldLocks.has(file)) {
    logger.warn('another agent in this process uses this home; run dirs are not swept', { lock: file });
    return null;
  }
  heldLocks.add(file);
  try {
    await ensureDir(agentDir(home));
    const got = await acquireLock(file, SELF);
    if (got === 'held') {
      return async () => {
        heldLocks.delete(file);
        const { owner } = await readOwner(file).catch(() => ({ owner: null }));
        if (sameOwner(owner, SELF)) await rm(file, { force: true }).catch(() => {});
      };
    }
    logger.warn('another agent process uses this home; run dirs are not swept', { lock: file, pid: got.pid });
  } catch (e) {
    logger.warn('could not take the agent lock; run dirs are not swept', { lock: file, error: e instanceof Error ? e.message : String(e) });
  }
  heldLocks.delete(file);
  return null;
}

/** The pid of the live process holding `home`'s agent lock (this process included), or null. */
export async function agentLockHolder(home: string): Promise<number | null> {
  const { owner } = await readOwner(agentLockFile(home)).catch(() => ({ owner: null }));
  return owner && (await ownerAlive(owner)) ? owner.pid : null;
}
