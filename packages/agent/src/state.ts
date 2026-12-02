import { lstat, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { ensureDir, writeFileAtomic } from './fsutil.js';

const MAX_RECENT_IDS = 4096;
const MAX_SESSIONS = 10_000;

/** What the agent remembers about a session; the session data itself lives on the hub (I1). */
export type SessionRef = { runtime: string; nativeRef?: string; settings?: Record<string, unknown> };

const sessionRef = z.object({
  runtime: z.string(),
  nativeRef: z.string().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});

/** `base`, or `base-<n>` for the first n >= 1 that names no file yet. */
async function freeName(base: string): Promise<string> {
  for (let n = 0; ; n++) {
    const name = n === 0 ? base : `${base}-${n}`;
    try {
      await lstat(name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return name;
      throw e;
    }
  }
}

const fileSchema = z.object({
  v: z.literal(1),
  commandCursor: z.number(),
  recentCommandIds: z.array(z.string()),
  activeRuns: z.record(z.string(), z.string()),
  sessions: z.record(z.string(), sessionRef),
  replayFloor: z.number().optional(),
});

type Snap = {
  cursor: number;
  floor: number;
  recent: string[];
  recentSet: Set<string>;
  runs: Map<string, string>;
  sessions: Map<string, SessionRef>;
};

/**
 * Durable per-site agent state in `<dir>/state.json`: cursor, recent command ids, active runs, session refs.
 *
 * Every mutator applies lazily on a serialized queue, so callers MUST await a mutator before
 * reading (`seen`, `commandCursor`, `activeRuns`, `session`) to observe its effect. After the await
 * the change is on disk and in memory; if the write fails the promise rejects and nothing changed.
 */
export class SiteState {
  private snap: Snap = { cursor: 0, floor: 0, recent: [], recentSet: new Set(), runs: new Map(), sessions: new Map() };
  private chain: Promise<void> = Promise.resolve();
  private pending: Array<{ mutate: (draft: Snap) => void; resolve: () => void; reject: (e: unknown) => void }> = [];
  private empty = true;

  private constructor(private readonly file: string) {}

  /**
   * Load (or create) the state in `dir`. A corrupt file is renamed `state.json.corrupt-<ts>` (with a
   * `-<n>` suffix when that name is taken) and state starts empty.
   */
  static async open(dir: string): Promise<SiteState> {
    await ensureDir(dir);
    const file = join(dir, 'state.json');
    const s = new SiteState(file);
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return s;
      throw e;
    }
    let parsed: z.infer<typeof fileSchema> | undefined;
    try {
      const r = fileSchema.safeParse(JSON.parse(raw));
      if (r.success) parsed = r.data;
    } catch {
      /* corrupt */
    }
    if (!parsed) {
      await rename(file, await freeName(`${file}.corrupt-${Date.now()}`));
      return s;
    }
    s.empty = false;
    s.snap = {
      cursor: parsed.commandCursor,
      floor: parsed.replayFloor ?? 0,
      recent: parsed.recentCommandIds,
      recentSet: new Set(parsed.recentCommandIds),
      runs: new Map(Object.entries(parsed.activeRuns)),
      sessions: new Map(Object.entries(parsed.sessions)),
    };
    return s;
  }

  /** True when `open` found no state file (fresh, or lost) or a corrupt one: nothing was remembered. */
  get startedEmpty(): boolean {
    return this.empty;
  }

  /** Highest command seq processed. */
  get commandCursor(): number {
    return this.snap.cursor;
  }

  /**
   * Commands at or below this seq were redelivered after the agent lost track of the log (state lost,
   * or the hub's log reset): a `startRun` among them is never launched. 0 = none.
   */
  get replayFloor(): number {
    return this.snap.floor;
  }

  /** Set the replay floor (see `replayFloor`). */
  setReplayFloor(seq: number): Promise<void> {
    return this.write((d) => {
      d.floor = seq;
    });
  }

  /** Whether this command id was already processed (within the last 4096). */
  seen(commandId: string): boolean {
    return this.snap.recentSet.has(commandId);
  }

  /**
   * Advance the cursor, record the command id and optionally an active run, in one atomic write. A
   * `seq` past the replay floor clears it: every command above it is new to this agent.
   */
  commit(c: { seq: number; id: string; addRun?: { runId: string; sessionId: string } }): Promise<void> {
    return this.write((d) => {
      d.cursor = c.seq;
      if (c.seq > d.floor) d.floor = 0;
      if (!d.recentSet.has(c.id)) {
        d.recent.push(c.id);
        d.recentSet.add(c.id);
        while (d.recent.length > MAX_RECENT_IDS) d.recentSet.delete(d.recent.shift() as string);
      }
      if (c.addRun) d.runs.set(c.addRun.runId, c.addRun.sessionId);
    });
  }

  /** Set the cursor (e.g. after the hub reports a reset). */
  resetCursor(seq: number): Promise<void> {
    return this.write((d) => {
      d.cursor = seq;
    });
  }

  /** Runs started but not yet finished. */
  activeRuns(): Array<{ runId: string; sessionId: string }> {
    return [...this.snap.runs].map(([runId, sessionId]) => ({ runId, sessionId }));
  }

  /** Forget a finished run. */
  removeRun(runId: string): Promise<void> {
    return this.write((d) => {
      d.runs.delete(runId);
    });
  }

  /** The stored reference for a session. */
  session(id: string): SessionRef | undefined {
    return this.snap.sessions.get(id);
  }

  /** Merge `patch` into a session ref; the least recently set session is evicted beyond 10 000. */
  setSession(id: string, patch: Partial<SessionRef>): Promise<void> {
    return this.write((d) => {
      const prev = d.sessions.get(id);
      d.sessions.delete(id);
      const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      d.sessions.set(id, { ...prev, ...defined } as SessionRef);
      while (d.sessions.size > MAX_SESSIONS) d.sessions.delete(d.sessions.keys().next().value as string);
    });
  }

  /** Forget a session's native ref (the runtime lost that native session); the next run starts a new one. */
  clearNativeRef(id: string): Promise<void> {
    return this.write((d) => {
      const prev = d.sessions.get(id);
      if (!prev || prev.nativeRef === undefined) return;
      const next = { ...prev };
      delete next.nativeRef;
      d.sessions.set(id, next);
    });
  }

  /**
   * Copy-on-write: mutate a copy, persist it (fsynced), and only then make it current. On failure
   * memory stays unchanged and the returned promise rejects. Writes are serialized, one in flight;
   * mutations queued while one is in flight are applied together in the next single write. A
   * mutator that throws rejects its own write only: the copy it touched is discarded and the
   * others are applied again to a fresh copy (if one of those throws on replay, the whole batch
   * rejects, so no write is left pending).
   */
  private write(mutate: (draft: Snap) => void): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.pending.push({ mutate, resolve, reject });
      // `drain` handles its own failures; the catch only keeps the chain alive whatever happens.
      if (this.pending.length === 1) this.chain = this.chain.then(() => this.drain()).catch(() => {});
    });
  }

  private copy(): Snap {
    return {
      cursor: this.snap.cursor,
      floor: this.snap.floor,
      recent: [...this.snap.recent],
      recentSet: new Set(this.snap.recentSet),
      runs: new Map(this.snap.runs),
      sessions: new Map(this.snap.sessions),
    };
  }

  private async drain(): Promise<void> {
    let batch = this.pending.splice(0);
    let d = this.copy();
    for (let i = 0; i < batch.length; ) {
      const p = batch[i] as (typeof batch)[number];
      try {
        p.mutate(d);
        i++;
      } catch (e) {
        p.reject(e);
        // The throw may have left the copy half-changed: start over without it.
        batch = batch.filter((q) => q !== p);
        d = this.copy();
        try {
          for (let j = 0; j < i; j++) (batch[j] as (typeof batch)[number]).mutate(d);
        } catch (again) {
          // A mutator that succeeded once threw on replay: nothing in this batch can be applied.
          for (const q of batch) q.reject(again);
          return;
        }
      }
    }
    if (batch.length === 0) return;
    const data = {
      v: 1,
      commandCursor: d.cursor,
      recentCommandIds: d.recent,
      activeRuns: Object.fromEntries(d.runs),
      sessions: Object.fromEntries(d.sessions),
      ...(d.floor > 0 && { replayFloor: d.floor }),
    };
    try {
      await writeFileAtomic(this.file, JSON.stringify(data));
    } catch (e) {
      for (const p of batch) p.reject(e);
      return;
    }
    this.snap = d;
    for (const p of batch) p.resolve();
  }
}
