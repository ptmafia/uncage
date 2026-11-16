import type { HubEvent, ProtocolVersion } from '@uncage/protocol';

/** The subset of `pg.Pool` the hub uses. A `pg.Pool` satisfies it as is. */
export interface SqlPool {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
  connect(): Promise<SqlClient>;
}

/** The subset of `pg.PoolClient` the hub uses. */
export interface SqlClient {
  query: SqlPool['query'];
  release(): void;
}

export type MachineRecord = {
  id: string;
  userId: string;
  tokenHash: string;
  name: string;
  os: string;
  agentVersion: string;
  protocol: ProtocolVersion;
  createdAt: string;
  lastSeenAt: string;
  revokedAt?: string;
};

export type SessionStatus = 'pending' | 'ready' | 'failed';

export type SessionRecord = {
  id: string;
  userId: string;
  machineId: string;
  runtime: string;
  title?: string;
  status: SessionStatus;
  settings: Record<string, unknown>;
  lastSeq: number;
  createdAt: string;
};

export type RunState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'incomplete';

export const TERMINAL_RUN_STATES: readonly RunState[] = ['completed', 'failed', 'cancelled', 'incomplete'];

export const isTerminalRunState = (s: RunState): boolean => TERMINAL_RUN_STATES.includes(s);

export type RunRecord = {
  id: string;
  sessionId: string;
  state: RunState;
  createdAt: string;
  endedAt?: string;
};

export type MachinePatch = Partial<Pick<MachineRecord, 'name' | 'os' | 'agentVersion' | 'protocol' | 'revokedAt'>>;
export type SessionPatch = Partial<Pick<SessionRecord, 'title' | 'status' | 'settings'>>;

/** One database transaction. Every method runs inside it; nothing is visible to others until commit. */
export interface HubTx {
  insertMachine(m: MachineRecord): Promise<void>;
  getMachine(id: string): Promise<MachineRecord | null>;
  findMachineByTokenHash(tokenHash: string): Promise<MachineRecord | null>;
  listMachines(userId: string): Promise<MachineRecord[]>;
  updateMachine(id: string, patch: MachinePatch): Promise<void>;
  /** Writes `lastSeenAt = at` only when the stored value is older than `at - minIntervalMs` (batched presence). */
  touchMachine(id: string, at: string, minIntervalMs: number): Promise<void>;

  insertSession(s: SessionRecord): Promise<void>;
  getSession(id: string): Promise<SessionRecord | null>;
  /** Oldest first. */
  listSessions(userId: string): Promise<SessionRecord[]>;
  updateSession(id: string, patch: SessionPatch): Promise<void>;

  insertRun(r: RunRecord): Promise<void>;
  getRun(id: string): Promise<RunRecord | null>;
  /** Moves the run to `to` only if its state is one of `from` and not terminal. Returns whether it moved. */
  transitionRun(id: string, from: RunState[], to: RunState): Promise<boolean>;

  /** Assigns `seq = session.lastSeq + 1` (bumping the session row) and stores the event. */
  appendEvent(e: Omit<HubEvent, 'seq'>): Promise<HubEvent>;
  /** Events with `seq > after`, ascending, at most `limit`. */
  readEvents(sessionId: string, after: number, limit: number): Promise<HubEvent[]>;
}

export interface HubStore {
  /** True when several hub nodes can share this store (Postgres); false for a single-node store (PGlite). */
  readonly shared: boolean;
  tx<T>(fn: (t: HubTx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
