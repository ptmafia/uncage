import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SELF, acquireLock, agentLockFile, agentLockHolder, ownerAlive, parseOwner, takeAgentLock, type LockOwner } from './lock.js';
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

  it('a live pid started at another time (a reused pid) does not hold the lock', async () => {
    const other = liveChild();
    // The pid is alive, but the lock was written by a process started a day earlier.
    expect(await ownerAlive({ pid: other, start: Date.now() - 86_400_000 })).toBe(false);
    expect(await ownerAlive({ pid: other, start: Date.now() })).toBe(true);
    const home = await newHome();
    await writeFile(agentLockFile(home), `${other} ${Date.now() - 86_400_000}\n`);
    const release = await takeAgentLock(home);
    expect(release).not.toBeNull();
    await release!();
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
});
