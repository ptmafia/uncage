import { mkdir, mkdtemp, readFile, rm, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { siteKey } from './paths.js';
import { SiteState } from './state.js';

const tmp = () => mkdtemp(join(tmpdir(), 'uncage-state-'));

describe('SiteState', () => {
  it('commit persists cursor, id and active run in one write', async () => {
    const dir = join(await tmp(), 'site');
    const s = await SiteState.open(dir);
    expect(s.commandCursor).toBe(0);
    await s.commit({ seq: 7, id: 'c1', addRun: { runId: 'r1', sessionId: 's1' } });
    await s.setSession('s1', { runtime: 'claude' });
    await s.setSession('s1', { nativeRef: 'n1' });
    const r = await SiteState.open(dir);
    expect(r.commandCursor).toBe(7);
    expect(r.seen('c1')).toBe(true);
    expect(r.seen('c2')).toBe(false);
    expect(r.activeRuns()).toEqual([{ runId: 'r1', sessionId: 's1' }]);
    expect(r.session('s1')).toEqual({ runtime: 'claude', nativeRef: 'n1' });
    await r.removeRun('r1');
    await r.resetCursor(2);
    const r2 = await SiteState.open(dir);
    expect(r2.activeRuns()).toEqual([]);
    expect(r2.commandCursor).toBe(2);
  });

  it('a corrupt state file starts empty and is kept aside', async () => {
    const dir = await tmp();
    await writeFile(join(dir, 'state.json'), '{nope');
    const s = await SiteState.open(dir);
    expect(s.commandCursor).toBe(0);
    const files = await readdir(dir);
    expect(files.some((f) => f.startsWith('state.json.corrupt-'))).toBe(true);
    // a second corrupt file in the same millisecond keeps both copies
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      await writeFile(join(dir, 'state.json'), JSON.stringify({ v: 2 }));
      await SiteState.open(dir);
      await writeFile(join(dir, 'state.json'), '{again');
      await SiteState.open(dir);
    } finally {
      now.mockRestore();
    }
    const copies = (await readdir(dir)).filter((f) => f.startsWith('state.json.corrupt-')).sort();
    expect(copies).toHaveLength(3);
    expect(copies).toContain('state.json.corrupt-1700000000000');
    expect(copies).toContain('state.json.corrupt-1700000000000-1');
    expect(await readFile(join(dir, 'state.json.corrupt-1700000000000-1'), 'utf8')).toBe('{again');
  });

  it('startedEmpty and the replay floor survive a reopen', async () => {
    const dir = await tmp();
    const s = await SiteState.open(dir);
    expect(s.startedEmpty).toBe(true);
    expect(s.replayFloor).toBe(0);
    await s.setReplayFloor(12);
    const r = await SiteState.open(dir);
    expect(r.startedEmpty).toBe(false);
    expect(r.replayFloor).toBe(12);
    await writeFile(join(dir, 'state.json'), '{nope');
    expect((await SiteState.open(dir)).startedEmpty).toBe(true);
  });

  it('recent command ids are capped at 4096', async () => {
    const dir = await tmp();
    const s = await SiteState.open(dir);
    // Queued together (applied in order, written in batches): 4100 fsynced writes one by one are slow.
    await Promise.all(Array.from({ length: 4100 }, (_, i) => s.commit({ seq: i, id: `c${i}` })));
    expect(s.seen('c0')).toBe(false);
    expect(s.seen('c3')).toBe(false);
    expect(s.seen('c4')).toBe(true);
    const r = await SiteState.open(dir);
    expect(r.seen('c3')).toBe(false);
    expect(r.seen('c4099')).toBe(true);
    expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).recentCommandIds).toHaveLength(4096);
  }, 60_000);

  it('evicts the least recently set session beyond 10000', async () => {
    const dir = await tmp();
    const s = await SiteState.open(dir);
    await Promise.all(Array.from({ length: 10_002 }, (_, i) => s.setSession(`s${i}`, { runtime: 'x' })));
    expect(s.session('s0')).toBeUndefined();
    expect(s.session('s1')).toBeUndefined();
    expect(s.session('s2')).toBeDefined();
  }, 60_000);

  it.skipIf(process.platform === 'win32')('state files are 0600 and the site dir 0700', async () => {
    const dir = join(await tmp(), 'a', 'site');
    const s = await SiteState.open(dir);
    await s.commit({ seq: 1, id: 'x' });
    expect((await stat(join(dir, 'state.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  it('siteKey sanitizes host and port', () => {
    expect(siteKey('http://localhost:3000/x')).toBe('localhost_3000');
    expect(siteKey('https://Example.COM')).toBe('example.com');
    expect(siteKey('http://[::1]:3000')).toBe('___1__3000');
  });

  it('a failed write leaves memory unchanged and later commits succeed', async () => {
    const dir = await tmp();
    const s = await SiteState.open(dir);
    await s.commit({ seq: 1, id: 'a' });
    await rm(join(dir, 'state.json'));
    await mkdir(join(dir, 'state.json')); // rename onto a directory fails
    await expect(s.commit({ seq: 2, id: 'b', addRun: { runId: 'r', sessionId: 's' } })).rejects.toThrow();
    await expect(s.setSession('s', { runtime: 'x' })).rejects.toThrow();
    expect(s.commandCursor).toBe(1);
    expect(s.seen('b')).toBe(false);
    expect(s.activeRuns()).toEqual([]);
    expect(s.session('s')).toBeUndefined();
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    await rm(join(dir, 'state.json'), { recursive: true });
    await s.commit({ seq: 2, id: 'b' });
    const r = await SiteState.open(dir);
    expect(r.commandCursor).toBe(2);
    expect(r.seen('a')).toBe(true);
  });

  it('the replay floor clears once the cursor passes it', async () => {
    const dir = await tmp();
    const s = await SiteState.open(dir);
    await s.setReplayFloor(3);
    await s.commit({ seq: 2, id: 'a' });
    expect(s.replayFloor).toBe(3);
    await s.commit({ seq: 3, id: 'b' });
    expect(s.replayFloor).toBe(3);
    await s.commit({ seq: 4, id: 'c' });
    expect(s.replayFloor).toBe(0);
    expect((await SiteState.open(dir)).replayFloor).toBe(0);
  });

  it('a throwing mutator rejects its own write and later writes still land', async () => {
    const dir = await tmp();
    const s = await SiteState.open(dir);
    const boom = new Error('mutator bug');
    // Queued together: the throwing write shares a batch with good ones before and after it.
    const before = s.commit({ seq: 1, id: 'a' });
    // @ts-expect-error -- reach the private write to inject a mutator that throws
    const bad = (s.write as (m: (d: unknown) => void) => Promise<void>).call(s, (d: { cursor: number }) => {
      d.cursor = 99; // a partial change must be discarded with the write
      throw boom;
    });
    const after = s.commit({ seq: 2, id: 'b', addRun: { runId: 'r', sessionId: 's' } });
    await expect(bad).rejects.toBe(boom);
    await before;
    await after;
    expect(s.commandCursor).toBe(2);
    expect(s.seen('a')).toBe(true);
    // a throw alone in its batch does not wedge the chain either
    // @ts-expect-error -- see above
    await expect((s.write as (m: () => void) => Promise<void>).call(s, () => { throw boom; })).rejects.toBe(boom);
    await s.commit({ seq: 3, id: 'c' });
    const r = await SiteState.open(dir);
    expect(r.commandCursor).toBe(3);
    expect(r.activeRuns()).toEqual([{ runId: 'r', sessionId: 's' }]);
  });

  it('a mutator that throws only on replay rejects the whole batch instead of leaving it pending', async () => {
    const dir = await tmp();
    const s = await SiteState.open(dir);
    const boom = new Error('mutator bug');
    let calls = 0;
    type W = (m: (d: unknown) => void) => Promise<void>;
    // Queued together, so they share one batch.
    const first = s.commit({ seq: 1, id: 'a' });
    // @ts-expect-error -- reach the private write to inject mutators
    const flaky = (s.write as W).call(s, () => {
      if (++calls > 1) throw new Error('replay bug');
    });
    // @ts-expect-error -- see above
    const bad = (s.write as W).call(s, () => {
      throw boom;
    });
    const after = s.commit({ seq: 2, id: 'b' });
    const settled = await Promise.allSettled([first, flaky, bad, after]);
    expect(settled.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected', 'rejected']);
    expect(s.commandCursor).toBe(0);
    // The chain still works afterwards.
    await s.commit({ seq: 3, id: 'c' });
    expect(s.commandCursor).toBe(3);
  });

  it('setSession ignores undefined patch values', async () => {
    const s = await SiteState.open(await tmp());
    await s.setSession('s', { runtime: 'x', nativeRef: 'n' });
    await s.setSession('s', { nativeRef: undefined });
    expect(s.session('s')).toEqual({ runtime: 'x', nativeRef: 'n' });
  });

  it('clearNativeRef forgets only the native ref, durably', async () => {
    const dir = await tmp();
    const s = await SiteState.open(dir);
    await s.setSession('s', { runtime: 'x', nativeRef: 'n', settings: { model: 'm' } });
    await s.clearNativeRef('s');
    await s.clearNativeRef('unknown');
    expect(s.session('s')).toEqual({ runtime: 'x', settings: { model: 'm' } });
    expect(s.session('unknown')).toBeUndefined();
    expect((await SiteState.open(dir)).session('s')).toEqual({ runtime: 'x', settings: { model: 'm' } });
  });
});
