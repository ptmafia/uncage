import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDir } from './fsutil.js';
import { silentLogger, type AgentLogger } from './logger.js';
import { agentDir } from './paths.js';

/**
 * The agent lock: `<home>/.uncage/agent.lock` (0600), one line `<pid> <start ms>[ <boot id>/<start
 * ticks>]`. One agent at a time owns a home's run dirs; a CLI command that changes a site's files under
 * a running daemon (`uncage sites revoke`) holds the same lock when no daemon runs.
 *
 * The lock (and the takeover guard below) is created with its content in one step: the line is
 * written to a temp file that is then hard-linked into place, so the file never exists empty (review
 * B11 fix round, I1). Where hard links are not supported it falls back to create-then-write, and an
 * unreadable lock younger than `FRESH_MS` is treated as one being written, never as stale.
 *
 * A lock whose holder is gone is taken over. Taking over is serialized by a second exclusive file,
 * `agent.lock.takeover` (review B11): only its holder may remove a stale lock, after reading it again,
 * so two processes that both saw the same stale lock never both end up holding it, and one never
 * removes the lock the other has just written. Removing a stale lock or guard renames it aside first
 * and only deletes it when it is still the stale one read before (else it is linked back).
 */

/**
 * Who holds (or held) a lock: a pid, that process's start time (epoch ms; 0 when unknown) and, on
 * Linux, its clock-independent identity `<boot id>/<start time in clock ticks since boot>`.
 */
export type LockOwner = { pid: number; start: number; ident?: string };

/** The `starttime` field (22, clock ticks since boot) of a `/proc/<pid>/stat` line, or null. */
export function procStartTicks(stat: string): string | null {
  // The command name (field 2) is in parentheses and may itself hold spaces and parentheses.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  const ticks = fields[19];
  return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : null;
}

function linuxIdentitySync(pid: number | 'self'): string | null {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const ticks = procStartTicks(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    return boot && ticks ? `${boot}/${ticks}` : null;
  } catch {
    return null;
  }
}

/** This process's identity in lock files. */
export const SELF: LockOwner = (() => {
  const ident = process.platform === 'linux' ? linuxIdentitySync('self') : null;
  return { pid: process.pid, start: Math.round(performance.timeOrigin), ...(ident && { ident }) };
})();

/** Agent lock files held by this process. */
const heldLocks = new Set<string>();

/** The agent lock file of `home`. */
export function agentLockFile(home: string): string {
  return join(agentDir(home), 'agent.lock');
}

const format = (o: LockOwner): string => `${o.pid} ${o.start}${o.ident ? ` ${o.ident}` : ''}\n`;

/** Parses a lock file's content (`<pid>` from older agents, or `<pid> <start>[ <ident>]`); null when unusable. */
export function parseOwner(raw: string): LockOwner | null {
  const [p, s, ident] = raw.trim().split(/\s+/);
  const pid = Number.parseInt(p ?? '', 10);
  if (!Number.isInteger(pid) || pid <= 0 || String(pid) !== p) return null;
  const start = s === undefined ? 0 : Number.parseInt(s, 10);
  return { pid, start: Number.isFinite(start) && start > 0 ? start : 0, ...(ident && /^[\w-]+\/\d+$/.test(ident) && { ident }) };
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

/** How a process's identity is looked up (injectable for tests). */
export type ProcessProbe = {
  platform: NodeJS.Platform;
  /** Linux: `<boot id>/<start ticks>` of `pid`, or null when it cannot tell. */
  linuxIdentity(pid: number): Promise<string | null>;
  /** The start time `ps` reports for `pid` (epoch ms), or null when it cannot tell. */
  psStart(pid: number): Promise<number | null>;
};

/** The probe of this machine. */
export const systemProbe: ProcessProbe = {
  platform: process.platform,
  linuxIdentity: async (pid) => linuxIdentitySync(pid),
  psStart: (pid) =>
    process.platform === 'win32'
      ? Promise.resolve(null)
      : new Promise((resolve) => {
          execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' }, timeout: 2000 }, (err, out) => {
            if (err) return resolve(null);
            const t = Date.parse(String(out).trim().replace(/\s+/g, ' '));
            resolve(Number.isFinite(t) ? t : null);
          });
        }),
};

/**
 * Whether `o` is a live process that is the one that wrote the lock. A pid that is alive but is
 * another process (a reused pid, after a reboot typically) is stale (review B11).
 *
 * Linux: only the clock-independent identity (`/proc/<pid>/stat` start ticks plus the boot id) is
 * compared. `ps` derives its start time from the boot time, which the kernel moves when the clock is
 * stepped, so comparing it would make a live daemon look stale (review I2). Without an identity in the
 * lock, or when `/proc` cannot tell, a live pid counts as the holder. Elsewhere (macOS, BSD: a start
 * time fixed at fork) the recorded start time is compared with `ps -o lstart=`; without one, or when
 * `ps` cannot tell, a live pid counts as the holder. Windows: pid liveness only.
 */
export async function ownerAlive(o: LockOwner, probe: ProcessProbe = systemProbe): Promise<boolean> {
  if (!pidAlive(o.pid)) return false;
  if (o.pid === SELF.pid) {
    if (o.ident && SELF.ident) return o.ident === SELF.ident;
    return o.start === 0 || Math.abs(o.start - SELF.start) <= START_SLACK_MS;
  }
  if (probe.platform === 'linux') {
    if (!o.ident) return true;
    const ident = await probe.linuxIdentity(o.pid);
    return ident === null || ident === o.ident;
  }
  if (o.start === 0) return true;
  const started = await probe.psStart(o.pid);
  if (started === null) return true;
  return Math.abs(started - o.start) <= START_SLACK_MS;
}

type Read = { owner: LockOwner | null; exists: boolean; raw: string; mtimeMs: number };

async function readOwner(file: string): Promise<Read> {
  let fh;
  try {
    fh = await open(file, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { owner: null, exists: false, raw: '', mtimeMs: 0 };
    throw e;
  }
  try {
    const raw = await fh.readFile('utf8');
    const { mtimeMs } = await fh.stat();
    return { owner: parseOwner(raw), exists: true, raw, mtimeMs };
  } finally {
    await fh.close();
  }
}

/** An unreadable lock or guard younger than this may be one being written: it is not stale. */
const FRESH_MS = 2000;

const fresh = (r: Read): boolean => Math.abs(Date.now() - r.mtimeMs) < FRESH_MS;

const tmpName = (file: string, me: LockOwner, kind: string) => `${file}.${me.pid}.${randomBytes(6).toString('hex')}.${kind}`;

const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

/**
 * Creates `file` exclusively with `me` in it; false when it exists. The content is written to a temp
 * file first and hard-linked into place, so `file` never exists without it.
 */
async function createExclusive(file: string, me: LockOwner): Promise<boolean> {
  const tmp = tmpName(file, me, 'tmp');
  await writeFile(tmp, format(me), { mode: 0o600, flag: 'wx' });
  try {
    await link(tmp, file);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return false;
    if (LINK_UNSUPPORTED.has(code)) return createThenWrite(file, me);
    throw e;
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/** Where hard links are not supported: create exclusively, then write (readers wait `FRESH_MS`). */
async function createThenWrite(file: string, me: LockOwner): Promise<boolean> {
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

/**
 * Removes `file` only while it still holds `raw`: renames it aside, compares, and links it back when
 * it is another (one created after `raw` was read). True when `raw` is gone.
 */
async function removeIf(file: string, raw: string, me: LockOwner): Promise<boolean> {
  const aside = tmpName(file, me, 'aside');
  try {
    await rename(file, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw e;
  }
  try {
    if ((await readFile(aside, 'utf8')) === raw) return true;
    await link(aside, file).catch(() => {});
    return false;
  } finally {
    await rm(aside, { force: true }).catch(() => {});
  }
}

const sameOwner = (a: LockOwner | null, b: LockOwner | null) =>
  a !== null && b !== null && a.pid === b.pid && a.start === b.start && a.ident === b.ident;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long a taker waits for another process's takeover (or write) in progress before giving up. */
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
  const wait = async (what: string) => {
    if (Date.now() > deadline) throw new Error(`${what} for too long`);
    await pause(10 + Math.random() * 20);
  };
  for (;;) {
    if (await createExclusive(file, me)) return 'held';
    const seen = await readOwner(file);
    if (!seen.exists) continue;
    if (seen.owner && (await alive(seen.owner))) return seen.owner;
    // An unreadable lock just created: its writer may still be writing it.
    if (!seen.owner && fresh(seen)) {
      await wait('the agent lock has been unreadable');
      continue;
    }
    // Stale (its process is gone, its pid was reused, or the file is old garbage): take it over,
    // holding the takeover guard so no other taker removes or writes the lock meanwhile.
    if (!(await createExclusive(guard, me))) {
      const other = await readOwner(guard);
      if (!other.exists) continue;
      const stale = other.owner ? !(await alive(other.owner)) : !fresh(other);
      // A taker crashed while taking over: its guard is stale. Removed only while it is still that one.
      if (stale) await removeIf(guard, other.raw, me);
      else await wait('another process has been taking over the agent lock');
      continue;
    }
    try {
      // Read again under the guard: only a guard holder removes the lock, so what is read now stays
      // until this taker removes it (a live owner can only have created it after a removal).
      const now = await readOwner(file);
      if (now.exists) {
        if (now.owner && !sameOwner(now.owner, seen.owner) && (await alive(now.owner))) return now.owner;
        if (!now.owner && fresh(now)) continue;
        if (!(await removeIf(file, now.raw, me))) continue;
      }
      if (await createExclusive(file, me)) return 'held';
    } finally {
      await removeIf(guard, format(me), me).catch(() => {});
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
        await removeIf(file, format(SELF), SELF).catch(() => {});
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
