import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SELF,
  acquireLock,
  agentLockFile,
  agentLockHolder,
  ownerAlive,
  parseOwner,
  procStartTicks,
  systemProbe,
  takeAgentLock,
  type LockOwner,
  type ProcessProbe,
} from './lock.js';
import { agentDir } from './paths.js';

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const newHome = async () => {
  const home = await mkdtemp(join(tmpdir(), 'uncage-lock-'));
  await mkdir(agentDir(home), { recursive: true });
  return home;
};

/** A pid that belonged to a process which has exited. */
async function deadPid(): Promise<number> {
  const c = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await once(c, 'exit');
  return c.pid!;
}

function liveChild(): number {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
  closers.push(() => void c.kill('SIGKILL'));
  return c.pid!;
}

describe('agent lock', () => {
  it('agentLockHolder returns the live pid and null after release', async () => {
    const home = await newHome();
    expect(await agentLockHolder(home)).toBeNull();
    const release = await takeAgentLock(home);
    expect(release).not.toBeNull();
    expect(await agentLockHolder(home)).toBe(process.pid);
    expect(parseOwner(readFileSync(agentLockFile(home), 'utf8'))).toEqual(SELF);
    await release!();
    expect(existsSync(agentLockFile(home))).toBe(false);
    expect(await agentLockHolder(home)).toBeNull();
    // Another live process's lock (old one-line format): its pid.
    const other = liveChild();
    await writeFile(agentLockFile(home), `${other}\n`);
    expect(await agentLockHolder(home)).toBe(other);
    // A dead holder: null.
    await writeFile(agentLockFile(home), `${await deadPid()} ${Date.now()}\n`);
    expect(await agentLockHolder(home)).toBeNull();
  });

  it('checks an external holder for PID reuse when the platform can verify it', async () => {
    const other = liveChild();
    const linux = process.platform === 'linux';
    const ident = linux ? ((await systemProbe.linuxIdentity(other)) ?? undefined) : undefined;
    // The pid is alive, but the lock was written by a process started a day earlier (another boot).
    const earlier: LockOwner = { pid: other, start: Date.now() - 86_400_000, ...(linux && { ident: 'other-boot/1' }) };
    const canCheckExternalStart = process.platform !== 'win32';
    expect(await ownerAlive(earlier)).toBe(!canCheckExternalStart);
    expect(await ownerAlive({ pid: other, start: Date.now(), ...(ident && { ident }) })).toBe(true);
    const home = await newHome();
    await writeFile(agentLockFile(home), `${other} ${earlier.start}${earlier.ident ? ` ${earlier.ident}` : ''}\n`);
    const release = await takeAgentLock(home);
    if (canCheckExternalStart) expect(release).not.toBeNull();
    else expect(release).toBeNull();
    await release?.();
  });

  it('two concurrent takers on a stale lock: exactly one holds it', async () => {
    const a: LockOwner = { pid: process.pid, start: SELF.start };
    const b: LockOwner = { pid: liveChild(), start: 0 };
    for (let i = 0; i < 40; i++) {
      const home = await newHome();
      const file = agentLockFile(home);
      await writeFile(file, `${await deadPid()} 1\n`);
      // Each taker's view: the other is alive.
      const [ra, rb] = await Promise.all([acquireLock(file, a), acquireLock(file, b)]);
      const held = [ra, rb].filter((r) => r === 'held');
      expect(held).toHaveLength(1);
      const winner = ra === 'held' ? a : b;
      // The loser was told who holds it, and the file names the winner.
      expect(ra === 'held' ? rb : ra).toEqual(winner);
      expect(parseOwner(readFileSync(file, 'utf8'))).toEqual(winner);
      expect(existsSync(`${file}.takeover`)).toBe(false);
    }
  });

  it('a slow taker that saw the stale lock never removes the lock another taker has just written', async () => {
    const a: LockOwner = { pid: process.pid, start: SELF.start };
    const b: LockOwner = { pid: liveChild(), start: 0 };
    const home = await newHome();
    const file = agentLockFile(home);
    const stale = await deadPid();
    await writeFile(file, `${stale} 1\n`);
    // B is slow to decide that the stale holder is gone; A takes over meanwhile.
    const slow = async (o: LockOwner) => {
      if (o.pid === stale) await new Promise((r) => setTimeout(r, 100));
      return o.pid === a.pid;
    };
    const [rb, ra] = await Promise.all([acquireLock(file, b, slow), acquireLock(file, a, async (o) => o.pid === b.pid)]);
    expect(ra).toBe('held');
    expect(rb).toEqual(a);
    expect(parseOwner(readFileSync(file, 'utf8'))).toEqual(a);
  });

  it('a takeover guard left by a crashed taker is cleared', async () => {
    const home = await newHome();
    const file = agentLockFile(home);
    await writeFile(file, `${await deadPid()} 1\n`);
    await writeFile(`${file}.takeover`, `${await deadPid()} 1\n`);
    const release = await takeAgentLock(home);
    expect(release).not.toBeNull();
    expect(existsSync(`${file}.takeover`)).toBe(false);
    await release!();
  });

  it('an empty lock just created (its writer has not written it yet) is not taken over (review I1)', async () => {
    const a: LockOwner = { pid: process.pid, start: SELF.start };
    const b: LockOwner = { pid: liveChild(), start: 0 };
    const home = await newHome();
    const file = agentLockFile(home);
    await writeFile(file, '');
    // B created the file and writes its line a moment later.
    setTimeout(() => void writeFile(file, `${b.pid} 0\n`), 150);
    expect(await acquireLock(file, a, async (o) => o.pid === b.pid)).toEqual(b);
    expect(parseOwner(readFileSync(file, 'utf8'))).toEqual(b);
  });

  it('an empty takeover guard just created is not removed (review I1)', async () => {
    const a: LockOwner = { pid: process.pid, start: SELF.start };
    const b: LockOwner = { pid: liveChild(), start: 0 };
    const home = await newHome();
    const file = agentLockFile(home);
    await writeFile(file, `${await deadPid()} 1\n`);
    await writeFile(`${file}.takeover`, '');
    // B is taking over: it writes its guard line, then the lock, then drops the guard.
    setTimeout(() => void writeFile(`${file}.takeover`, `${b.pid} 0\n`), 100);
    setTimeout(() => void writeFile(file, `${b.pid} 0\n`).then(() => rm(`${file}.takeover`)), 200);
    expect(await acquireLock(file, a, async (o) => o.pid === b.pid)).toEqual(b);
  });

  it('an old unreadable lock or guard is taken over', async () => {
    const home = await newHome();
    const file = agentLockFile(home);
    const old = new Date(Date.now() - 60_000);
    await writeFile(file, 'garbage');
    await writeFile(`${file}.takeover`, '');
    await utimes(file, old, old);
    await utimes(`${file}.takeover`, old, old);
    expect(await acquireLock(file, SELF)).toBe('held');
    expect(parseOwner(readFileSync(file, 'utf8'))).toEqual(SELF);
    expect(existsSync(`${file}.takeover`)).toBe(false);
  });

  it('the lock file is never seen without its line, and no temp files are left (review I1)', async () => {
    const a: LockOwner = { pid: process.pid, start: SELF.start };
    const b: LockOwner = { pid: liveChild(), start: 0 };
    for (let i = 0; i < 40; i++) {
      const home = await newHome();
      const file = agentLockFile(home);
      const seen: string[] = [];
      let done = false;
      const reader = (async () => {
        while (!done) {
          const raw = await readFile(file, 'utf8').catch(() => null);
          if (raw !== null) seen.push(raw);
          await new Promise((r) => setImmediate(r));
        }
      })();
      // Two fresh starters, no lock file yet.
      const [ra, rb] = await Promise.all([acquireLock(file, a), acquireLock(file, b)]);
      done = true;
      await reader;
      expect([ra, rb].filter((r) => r === 'held')).toHaveLength(1);
      expect(seen.filter((r) => parseOwner(r) === null)).toEqual([]);
      expect((await readdir(agentDir(home))).sort()).toEqual(['agent.lock']);
    }
  });

  it('procStartTicks reads field 22 of /proc/<pid>/stat, whatever the command name holds', () => {
    const rest = 'S 1 1234 1234 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 1 0 987654 12345678 900';
    expect(procStartTicks(`4321 (node) ${rest}`)).toBe('987654');
    expect(procStartTicks(`4321 (a) b (c) d) ${rest}`)).toBe('987654');
    expect(procStartTicks('4321 (node) S 1')).toBeNull();
  });

  describe('Linux: a clock-independent start identity (review I2)', () => {
    /** A Linux probe whose `ps` start time is off by a minute (the realtime clock was stepped). */
    const linuxProbe = (ident: string | null): ProcessProbe => ({
      platform: 'linux',
      linuxIdentity: async () => ident,
      psStart: async () => Date.now() + 60_000,
    });

    it('a live holder still holds after a clock step: /proc identity matches', async () => {
      const pid = liveChild();
      const o: LockOwner = { pid, start: Date.now() - 60_000, ident: 'boot-1/1000' };
      expect(await ownerAlive(o, linuxProbe('boot-1/1000'))).toBe(true);
    });

    it('a reused pid (another start tick or boot) is stale', async () => {
      const pid = liveChild();
      expect(await ownerAlive({ pid, start: Date.now(), ident: 'boot-1/1000' }, linuxProbe('boot-1/2000'))).toBe(false);
      expect(await ownerAlive({ pid, start: Date.now(), ident: 'boot-1/1000' }, linuxProbe('boot-2/1000'))).toBe(false);
    });

    it('without an identity in the lock, or when /proc cannot tell, a live pid holds (no ps comparison)', async () => {
      const pid = liveChild();
      expect(await ownerAlive({ pid, start: Date.now() - 86_400_000 }, linuxProbe('boot-1/1000'))).toBe(true);
      expect(await ownerAlive({ pid, start: Date.now() - 86_400_000, ident: 'boot-1/1000' }, linuxProbe(null))).toBe(true);
    });

    it('the identity is written to and read back from the lock line', () => {
      expect(parseOwner('12 1700000000000 0b1f-aa/987654\n')).toEqual({ pid: 12, start: 1700000000000, ident: '0b1f-aa/987654' });
      expect(parseOwner('12 1700000000000 junk\n')).toEqual({ pid: 12, start: 1700000000000 });
      if (process.platform === 'linux') expect(SELF.ident).toMatch(/^[\w-]+\/\d+$/);
    });
  });
});
