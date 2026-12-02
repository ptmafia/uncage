import type { Command, ErrorBody, FileView, HubEvent, ProtocolVersion, RuntimeView } from '@uncage/protocol';
import type { BlobStore } from './blob.js';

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
  /**
   * When the agent last called the hub (hello, commands, reports; batched). `null` until its first
   * call: a machine just paired whose agent has not connected yet is never online.
   */
  lastSeenAt: string | null;
  revokedAt?: string;
  /** Source IP of the pairing exchange, when the hub's `clientIp` hook knew it. */
  connectIp?: string;
  /** How the machine was paired; absent for machines created before phase 4 (or by tests). */
  connectedVia?: 'loopback' | 'ticket';
  /** What the agent last reported holding for this site (display only, I4); absent until known. */
  grantState?: 'none' | 'pending' | 'accepted';
  grantVersion?: number;
  grantHash?: string;
  /** What the agent reported at hello (phase 5); absent until reported (old agents never do). */
  runtimes?: RuntimeView[] | null;
  runtimesReportedAt?: string | null;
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
  /** Names of the site tools offered to this run (its startRun command); tool calls for other names are refused. */
  tools: string[];
};

export type CommandInput = Omit<Command, 'seq'>;

export type ApprovalDecision = 'allow' | 'deny';

export type ApprovalRecord = {
  id: string;
  sessionId: string;
  runId: string;
  machineId: string;
  title: string;
  detail?: unknown;
  decision?: ApprovalDecision;
  decidedBy?: string;
  decidedAt?: string;
  createdAt: string;
};

export type ToolCallState = 'pending' | 'running' | 'done';

export type ToolCallOutcome = { ok: boolean; result?: unknown; error?: ErrorBody };

export type ToolCallRecord = {
  id: string;
  sessionId: string;
  runId: string;
  machineId: string;
  name: string;
  input: unknown;
  state: ToolCallState;
  claimedBy?: string;
  leaseUntil?: string;
  outcome?: ToolCallOutcome;
  createdAt: string;
};

/** `undefined` leaves a column as is; `null` clears `grantVersion` / `grantHash`. */
export type MachinePatch = Partial<
  Pick<MachineRecord, 'name' | 'os' | 'agentVersion' | 'protocol' | 'revokedAt' | 'connectIp' | 'connectedVia' | 'grantState'>
> & {
  grantVersion?: number | null;
  grantHash?: string | null;
  runtimes?: RuntimeView[] | null;
  runtimesReportedAt?: string | null;
};

/** A file entity (bytes live in the BlobStore, by chunk or whole, keyed by SHA-256). */
export type FileRecord = FileView & {
  userId: string;
  runId: string | null;
  machineId: string | null;
  /** Number of chunks an agent upload takes (1 for a browser upload). */
  chunks: number;
  /** Browser upload `idempotency-key`, unique per session. */
  idempotencyKey: string | null;
};

/** A loopback pairing code (stored by hash only) waiting for its PKCE exchange. */
export type PairCodeRecord = {
  codeHash: string;
  userId: string;
  /** PKCE S256 challenge: base64url(SHA-256(verifier)). */
  challenge: string;
  callback: string;
  expiresAt: string;
};

/** An Expo push ticket whose receipt is still to be fetched (stored so a restart keeps checking it). */
export type PushTicketRecord = {
  /** Expo's ticket id. */
  id: string;
  /** The push token the message went to (removed when its receipt says `DeviceNotRegistered`). */
  token: string;
  sentAt: string;
};

export type TicketTake = { userId: string } | { error: 'ticket_expired' | 'ticket_used' };
export type SessionPatch = Partial<Pick<SessionRecord, 'title' | 'status' | 'settings'>>;

/** One database transaction. Every method runs inside it; nothing is visible to others until commit. */
export interface HubTx {
  /**
   * Runs `fn` as a nested unit (SQL `SAVEPOINT`): when it throws, only its own writes are undone and
   * the error is rethrown; the transaction stays usable.
   */
  savepoint<T>(fn: () => Promise<T>): Promise<T>;

  insertMachine(m: MachineRecord): Promise<void>;
  getMachine(id: string): Promise<MachineRecord | null>;
  findMachineByTokenHash(tokenHash: string): Promise<MachineRecord | null>;
  listMachines(userId: string): Promise<MachineRecord[]>;
  updateMachine(id: string, patch: MachinePatch): Promise<void>;
  /** The machine row taken `FOR UPDATE` (held until the tx ends), or null when unknown. Lock order: machine before session. */
  lockMachine(id: string): Promise<MachineRecord | null>;
  /**
   * Writes `lastSeenAt = at` when it is still null (the agent's first call) or older than
   * `at - minIntervalMs` (batched presence).
   */
  touchMachine(id: string, at: string, minIntervalMs: number): Promise<void>;

  /** Stores a pairing code. Also drops codes that expired more than a day before `expiresAt`. */
  insertPairCode(c: PairCodeRecord): Promise<void>;
  /**
   * Takes the code: marks it used and returns it when it is unused and `now < expiresAt`; otherwise
   * null. Exactly one of any number of concurrent takes gets the record.
   */
  takePairCode(codeHash: string, now: string): Promise<PairCodeRecord | null>;
  /** Stores a headless connection ticket. Also drops tickets that expired more than a day before `expiresAt`. */
  insertTicket(t: { ticketHash: string; userId: string; expiresAt: string }): Promise<void>;
  /**
   * Takes the ticket: marks it used and returns its user when unused and `now < expiresAt`. A used
   * ticket answers `ticket_used`, an expired one `ticket_expired`, an unknown one null. Exactly one of
   * any number of concurrent takes gets the user.
   */
  takeTicket(ticketHash: string, now: string): Promise<TicketTake | null>;

  insertSession(s: SessionRecord): Promise<void>;
  getSession(id: string, options?: { forUpdate?: boolean }): Promise<SessionRecord | null>;
  /** With the machine and session rows locked: deletes session data and returns file and chunk hashes for release. */
  deleteSession(session: SessionRecord): Promise<string[]>;
  /** Oldest first. */
  listSessions(userId: string): Promise<SessionRecord[]>;
  updateSession(id: string, patch: SessionPatch): Promise<void>;

  insertRun(r: RunRecord): Promise<void>;
  getRun(id: string): Promise<RunRecord | null>;
  /** The session's newest run that is not terminal (queued or running), or null. */
  activeRun(sessionId: string): Promise<RunRecord | null>;
  /**
   * Moves the run to `to` only if its state is one of `from` and not terminal. Returns whether it
   * moved. A move to a terminal state sets `endedAt = at`.
   */
  transitionRun(id: string, from: RunState[], to: RunState, at: string): Promise<boolean>;

  /** Assigns `seq = session.lastSeq + 1` (bumping the session row) and stores the event. */
  appendEvent(e: Omit<HubEvent, 'seq'>): Promise<HubEvent>;
  /** Events with `seq > after`, ascending, at most `limit`. */
  readEvents(sessionId: string, after: number, limit: number): Promise<HubEvent[]>;

  /**
   * Assigns the machine's next command `seq` and stores the command. `id` is unique per machine:
   * re-appending an existing id returns the stored command unchanged and takes no new seq.
   * Fails for an unknown machine.
   */
  appendCommand(machineId: string, c: CommandInput): Promise<Command>;
  /** Commands with `seq > after`, ascending, at most `limit`. */
  readCommands(machineId: string, after: number, limit: number): Promise<Command[]>;
  /** The command with this id in the machine's log, or null. */
  getCommand(machineId: string, id: string): Promise<Command | null>;
  /** The machine's newest command with this `op`, or null. */
  lastCommandOf(machineId: string, op: string): Promise<Command | null>;
  /** The newest command seq of the machine's log (0 when empty or unknown). */
  lastCommandSeq(machineId: string): Promise<number>;

  /** The last report seq the hub has applied for this machine (0 when none or unknown). */
  getReportCursor(machineId: string): Promise<number>;
  /** Compare-and-set: moves the cursor to `to` only if it is exactly `from`. Returns whether it moved. */
  advanceReportCursor(machineId: string, from: number, to: number): Promise<boolean>;

  /*
   * Approval and tool-call ids come from agents, so they are unique per machine only: every lookup
   * names the machine, and one machine can never claim or shadow another machine's id.
   */

  /** Inserts the approval unless the machine already has one with this id (then nothing changes). */
  insertApproval(a: ApprovalRecord): Promise<'inserted' | 'exists'>;
  getApproval(machineId: string, id: string): Promise<ApprovalRecord | null>;
  /** Every machine's approval with this id (oldest first); the caller picks the one it may see. */
  findApprovalsById(id: string): Promise<ApprovalRecord[]>;
  /** Records the decision only if none exists yet: exactly one caller ever gets `'won'`. */
  decideApproval(machineId: string, id: string, decision: ApprovalDecision, by: string, at: string): Promise<'won' | 'lost' | 'missing'>;

  /** Inserts the tool call unless the machine already has one with this id (then nothing changes). */
  insertToolCall(t: ToolCallRecord): Promise<'inserted' | 'exists'>;
  getToolCall(machineId: string, id: string): Promise<ToolCallRecord | null>;
  /**
   * Claims the call for `node` until `leaseUntil` when it is not done and either unclaimed or its
   * lease has expired at `now` (`leaseUntil <= now`). Returns whether this node now holds it.
   */
  claimToolCall(machineId: string, id: string, node: string, leaseUntil: string, now: string): Promise<boolean>;
  /**
   * Marks the call done with `result`. Only the first completion wins; later ones return false.
   * With `by`, completes only while `by` holds the claim (`claimedBy = by`): a node whose lease was
   * taken over cannot complete.
   */
  completeToolCall(machineId: string, id: string, result: ToolCallOutcome, by?: string): Promise<boolean>;
  /**
   * The machine's calls a node may claim at `now`: pending, or running with an expired lease
   * (`leaseUntil <= now`). Oldest first, at most `limit` (default 20).
   */
  listRunnableToolCalls(machineId: string, now: string, limit?: number): Promise<ToolCallRecord[]>;

  /**
   * The default blob table on this transaction's connection (committed or rolled back with it). Use this,
   * never `HubStore.blobs`, inside `store.tx`. An S3 `blobs` override has no tx handle: write it before the tx.
   */
  readonly blobs: BlobStore;

  /** Inserts the file unless its id or its (session, idempotency key) exists (then nothing changes). */
  insertFile(f: FileRecord): Promise<'inserted' | 'exists'>;
  getFile(id: string, options?: { forUpdate?: boolean }): Promise<FileRecord | null>;
  /** `pending` to `ready`, once: returns whether this call moved it (never back, never twice). */
  markFileReady(id: string): Promise<boolean>;
  /** The run's files, oldest first. */
  listRunFiles(runId: string): Promise<FileRecord[]>;
  /** Records chunk `index` with its hash; a replay of the same `(fileId, index)` replaces nothing visible. */
  putFileChunk(fileId: string, index: number, sha256: string): Promise<void>;
  fileChunks(fileId: string): Promise<Array<{ index: number; sha256: string }>>;
  findFileByIdempotencyKey(sessionId: string, key: string): Promise<FileRecord | null>;
  /** Removes the file's chunk rows and returns their (distinct) hashes. */
  deleteFileChunks(fileId: string): Promise<string[]>;
  /** True while a file (any state) or a file chunk names this hash: its blob must not be deleted. */
  blobReferenced(sha256: string): Promise<boolean>;
  /**
   * Deletes the default-table blob `sha256` when no file or chunk row names it; returns whether it was
   * deleted. Locks the blob row first (`FOR UPDATE`) and checks references after the lock, so it
   * serializes with a concurrent `HubTx.blobs.put` of the same bytes (which locks the row too): bytes a
   * committed row names are never deleted. Not for an external `blobs` override.
   */
  dropBlobIfUnreferenced(sha256: string): Promise<boolean>;
  /** Pending files (an upload never completed) created before `before`, oldest first, at most `limit`. */
  listStalePendingFiles(before: string, limit: number): Promise<FileRecord[]>;
  /**
   * Deletes the file row and its run attachments (not its chunk rows: `deleteFileChunks` first).
   * Returns whether the file existed.
   */
  deleteFile(id: string): Promise<boolean>;

  /*
   * External blob stores (S3) are never deleted inline: each hash that may have lost its last
   * reference, or was written ahead of a metadata transaction, is recorded here, and `Hub.sweep`
   * deletes it after a grace period when nothing names it.
   */

  /** Records the hashes as orphan candidates at `at` (an existing candidate is refreshed to `at`). */
  markBlobOrphans(shas: string[], at: string): Promise<void>;
  /** Candidates recorded before `before`, oldest first, at most `limit`. */
  dueBlobOrphans(before: string, limit: number): Promise<string[]>;
  /**
   * Locks the candidate row (`FOR UPDATE`, held until the tx ends) when it is still older than
   * `before`; false when it is gone or was refreshed. A concurrent `markBlobOrphans` of the same hash
   * waits for the lock, so bytes re-uploaded meanwhile are recorded again after the sweep's delete.
   */
  lockBlobOrphan(sha256: string, before: string): Promise<boolean>;
  deleteBlobOrphan(sha256: string): Promise<void>;

  /** Stores Expo push tickets whose receipts are due at `dueAt` (an existing id is left unchanged). */
  putPushTickets(tickets: PushTicketRecord[], dueAt: string): Promise<void>;
  /**
   * Takes up to `limit` tickets due at `now` (oldest due first) and moves their due time to `retryAt`
   * (default `now` + 5 min), so a concurrent taker on another node gets other tickets and a ticket whose
   * receipt is not ready yet is taken again later. Delete a ticket once its receipt is handled.
   */
  takeDuePushTickets(now: string, limit: number, retryAt?: string): Promise<PushTicketRecord[]>;
  deletePushTickets(ids: string[]): Promise<void>;

  /** Records that the run was started with these files (re-attaching is a no-op). */
  attachRunFiles(runId: string, fileIds: string[]): Promise<void>;
  /** True when the file is attached to a run of a session on this machine. */
  fileAttachedOnMachine(fileId: string, machineId: string): Promise<boolean>;
}

export interface HubStore {
  /** True when several hub nodes can share this store (Postgres); false for a single-node store (PGlite). */
  readonly shared: boolean;
  /** Where file bytes live. Never call it inside `store.tx` (hangs on one-connection pools): use `HubTx.blobs`. Default: a Postgres `bytea` table in this database; `createHub({ blobs })` overrides. */
  readonly blobs: BlobStore;
  tx<T>(fn: (t: HubTx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
