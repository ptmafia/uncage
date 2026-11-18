import { readFile, rename } from 'node:fs/promises';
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

const fileSchema = z.object({
  v: z.literal(1),
  commandCursor: z.number(),
  recentCommandIds: z.array(z.string()),
  activeRuns: z.record(z.string(), z.string()),
  sessions: z.record(z.string(), sessionRef),
});

/** Durable per-site agent state in `<dir>/state.json`: cursor, recent command ids, active runs, session refs. */
export class SiteState {
  private cursor = 0;
  private recent: string[] = [];
  private recentSet = new Set<string>();
  private runs = new Map<string, string>();
  private sessions = new Map<string, SessionRef>();
  private chain: Promise<void> = Promise.resolve();

  private constructor(private readonly file: string) {}

  /** Load (or create) the state in `dir`. A corrupt file is renamed `state.json.corrupt-<ts>` and state starts empty. */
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
      await rename(file, `${file}.corrupt-${Date.now()}`);
      return s;
    }
    s.cursor = parsed.commandCursor;
    s.recent = parsed.recentCommandIds;
    s.recentSet = new Set(s.recent);
    s.runs = new Map(Object.entries(parsed.activeRuns));
    s.sessions = new Map(Object.entries(parsed.sessions));
    return s;
  }

  /** Highest command seq processed. */
  get commandCursor(): number {
    return this.cursor;
  }

  /** Whether this command id was already processed (within the last 4096). */
  seen(commandId: string): boolean {
    return this.recentSet.has(commandId);
  }

  /** Advance the cursor, record the command id and optionally an active run, in one atomic write. */
  commit(c: { seq: number; id: string; addRun?: { runId: string; sessionId: string } }): Promise<void> {
    return this.write(() => {
      this.cursor = c.seq;
      if (!this.recentSet.has(c.id)) {
        this.recent.push(c.id);
        this.recentSet.add(c.id);
        while (this.recent.length > MAX_RECENT_IDS) this.recentSet.delete(this.recent.shift() as string);
      }
      if (c.addRun) this.runs.set(c.addRun.runId, c.addRun.sessionId);
    });
  }

  /** Set the cursor (e.g. after the hub reports a reset). */
  resetCursor(seq: number): Promise<void> {
    return this.write(() => {
      this.cursor = seq;
    });
  }

  /** Runs started but not yet finished. */
  activeRuns(): Array<{ runId: string; sessionId: string }> {
    return [...this.runs].map(([runId, sessionId]) => ({ runId, sessionId }));
  }

  /** Forget a finished run. */
  removeRun(runId: string): Promise<void> {
    return this.write(() => {
      this.runs.delete(runId);
    });
  }

  /** The stored reference for a session. */
  session(id: string): SessionRef | undefined {
    return this.sessions.get(id);
  }

  /** Merge `patch` into a session ref; the least recently set session is evicted beyond 10 000. */
  setSession(id: string, patch: Partial<SessionRef>): Promise<void> {
    return this.write(() => {
      const prev = this.sessions.get(id);
      this.sessions.delete(id);
      const next = { ...prev, ...patch } as SessionRef;
      this.sessions.set(id, next);
      while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value as string);
    });
  }

  /** Apply a mutation and persist; writes are serialized, one in flight. */
  private write(mutate: () => void): Promise<void> {
    const run = this.chain.then(async () => {
      mutate();
      const data = {
        v: 1,
        commandCursor: this.cursor,
        recentCommandIds: this.recent,
        activeRuns: Object.fromEntries(this.runs),
        sessions: Object.fromEntries(this.sessions),
      };
      await writeFileAtomic(this.file, JSON.stringify(data));
    });
    this.chain = run.catch(() => {});
    return run;
  }
}
