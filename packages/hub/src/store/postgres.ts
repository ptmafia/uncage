import type { Command, HubEvent, RuntimeView } from '@uncage/protocol';
import { cleanText, storableJson } from '../text.js';
import { sqlBlobStore } from './blob.js';
import { migrations, tableNames, type Tables } from './sql.js';
import {
  TERMINAL_RUN_STATES,
  isTerminalRunState,
  type ApprovalRecord,
  type FileRecord,
  type HubStore,
  type HubTx,
  type MachinePatch,
  type MachineRecord,
  type RunRecord,
  type RunState,
  type SessionPatch,
  type SessionRecord,
  type SqlClient,
  type SqlPool,
  type ToolCallRecord,
} from './types.js';

type Row = Record<string, unknown>;

const json = (v: unknown): string => storableJson(v ?? null);
/** `undefined` becomes SQL NULL (read back as absent); anything else, including `null`, is stored as JSON. */
const jsonOrNull = (v: unknown): string | null => (v === undefined ? null : storableJson(v));
/** Text parameters are cleaned (no NUL, no lone surrogate), so no value can make a statement fail on encoding. */
const cleanParam = (p: unknown): unknown =>
  typeof p === 'string' ? cleanText(p) : Array.isArray(p) ? p.map(cleanParam) : p;
/**
 * Select list for a table whose jsonb columns may hold SQL NULL: `col IS NULL AS col__absent` lets the
 * mappers tell SQL NULL (absent) from a JSON `null`, which drivers both return as `null`.
 */
const withAbsent = (...cols: string[]): string => ['*', ...cols.map((c) => `(${c} IS NULL) AS ${c}__absent`)].join(', ');
/** Copies jsonb column `col` to `key` of `out` unless it is SQL NULL. */
const setJson = (out: Record<string, unknown>, key: string, r: Row, col: string): void => {
  if (r[`${col}__absent`] !== true) out[key] = r[col];
};
const opt = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v));
const withOpt = <T extends object>(base: T, extra: Record<string, string | undefined>): T => {
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) out[k] = v;
  return out as T;
};

const toMachine = (r: Row): MachineRecord => {
  const m = withOpt(
    {
      id: String(r.id),
      userId: String(r.user_id),
      tokenHash: String(r.token_hash),
      name: String(r.name),
      os: String(r.os),
      agentVersion: String(r.agent_version),
      protocol: [Number(r.protocol_major), Number(r.protocol_minor)] as const,
      createdAt: String(r.created_at),
      lastSeenAt: r.last_seen_at === null || r.last_seen_at === undefined ? null : String(r.last_seen_at),
    },
    {
      revokedAt: opt(r.revoked_at),
      connectIp: opt(r.connect_ip),
      connectedVia: opt(r.connected_via),
      grantState: opt(r.grant_state),
      grantHash: opt(r.grant_hash),
    },
  ) as MachineRecord;
  if (r.grant_version !== null && r.grant_version !== undefined) m.grantVersion = Number(r.grant_version);
  if (Array.isArray(r.runtimes)) m.runtimes = r.runtimes as RuntimeView[];
  return withOpt(m, { runtimesReportedAt: opt(r.runtimes_reported_at) });
};

const toFile = (r: Row): FileRecord => ({
  id: String(r.id),
  sessionId: String(r.session_id),
  name: String(r.name),
  mediaType: String(r.media_type),
  bytes: Number(r.bytes),
  sha256: String(r.sha256),
  state: String(r.state),
  origin: String(r.origin),
  createdAt: String(r.created_at),
  userId: String(r.user_id),
  runId: opt(r.run_id) ?? null,
  machineId: opt(r.machine_id) ?? null,
  chunks: Number(r.chunks),
  idempotencyKey: opt(r.idempotency_key) ?? null,
});

/** ISO-8601 in UTC (`Z`): stored expiry timestamps are compared as text, so they must all share one form. */
const utcIso = (s: string): string => new Date(s).toISOString();
/** A push ticket taken for its receipt is due again this long after, unless it is deleted. */
const PUSH_RETRY_MS = 5 * 60_000;
/** Rows that expired more than a day before `expiresAt` (UTC ISO) are purged. */
const purgeBefore = (expiresAt: string): string => new Date(Date.parse(expiresAt) - 86_400_000).toISOString();

const toSession = (r: Row): SessionRecord =>
  withOpt(
    {
      id: String(r.id),
      userId: String(r.user_id),
      machineId: String(r.machine_id),
      runtime: String(r.runtime),
      status: r.status as SessionRecord['status'],
      settings: r.settings as Record<string, unknown>,
      lastSeq: Number(r.last_seq),
      createdAt: String(r.created_at),
    },
    { title: opt(r.title) },
  );

const toRun = (r: Row): RunRecord =>
  withOpt(
    {
      id: String(r.id),
      sessionId: String(r.session_id),
      state: r.state as RunState,
      createdAt: String(r.created_at),
      tools: Array.isArray(r.tools) ? r.tools.map(String) : [],
    },
    { endedAt: opt(r.ended_at) },
  );

const toEvent = (r: Row): HubEvent => {
  const e = withOpt(
    {
      seq: Number(r.seq),
      sessionId: String(r.session_id),
      type: String(r.type),
      v: [Number(r.v_major), Number(r.v_minor)] as const,
      at: String(r.at),
    },
    { runId: opt(r.run_id) },
  ) as Record<string, unknown>;
  setJson(e, 'payload', r, 'payload');
  return e as HubEvent;
};

const toCommand = (r: Row): Command => {
  const c: Record<string, unknown> = { seq: Number(r.seq), id: String(r.id), op: String(r.op) };
  setJson(c, 'args', r, 'args');
  c.at = String(r.at);
  return c as Command;
};

const toApproval = (r: Row): ApprovalRecord => {
  const a = withOpt(
    {
      id: String(r.id),
      sessionId: String(r.session_id),
      runId: String(r.run_id),
      machineId: String(r.machine_id),
      title: String(r.title),
      createdAt: String(r.created_at),
    },
    { decision: opt(r.decision), decidedBy: opt(r.decided_by), decidedAt: opt(r.decided_at) },
  ) as Record<string, unknown>;
  setJson(a, 'detail', r, 'detail');
  return a as ApprovalRecord;
};

const toToolCall = (r: Row): ToolCallRecord => {
  const t = withOpt(
    {
      id: String(r.id),
      sessionId: String(r.session_id),
      runId: String(r.run_id),
      machineId: String(r.machine_id),
      name: String(r.name),
      state: r.state as ToolCallRecord['state'],
      createdAt: String(r.created_at),
    },
    { claimedBy: opt(r.claimed_by), leaseUntil: opt(r.lease_until) },
  ) as Record<string, unknown>;
  setJson(t, 'input', r, 'input');
  if (r.outcome !== null && r.outcome !== undefined) t.outcome = r.outcome;
  return t as ToolCallRecord;
};

/** Builds `SET a = $2, b = $3::cast` from the defined entries of `cols` (`$1` is the id). */
function setClause(cols: [column: string, value: unknown, cast?: string][]): { sql: string; params: unknown[] } {
  const defined = cols.filter(([, v]) => v !== undefined);
  return {
    sql: defined.map(([c, , cast], i) => `${c} = $${i + 2}${cast ?? ''}`).join(', '),
    params: defined.map(([, v]) => v),
  };
}

function hubTx(raw: SqlClient, t: Tables): HubTx {
  const c: Pick<SqlClient, 'query'> = {
    query: (text, params) => raw.query(text, params?.map(cleanParam)),
  };
  let savepoints = 0;
  const one = async <R>(text: string, params: unknown[], map: (r: Row) => R): Promise<R | null> => {
    const { rows } = await c.query<Row>(text, params);
    return rows[0] ? map(rows[0]) : null;
  };
  const all = async <R>(text: string, params: unknown[], map: (r: Row) => R): Promise<R[]> =>
    (await c.query<Row>(text, params)).rows.map(map);

  return {
    blobs: sqlBlobStore(c, t),
    async savepoint(fn) {
      const name = `uncage_sp_${++savepoints}`;
      await c.query(`SAVEPOINT ${name}`);
      try {
        const out = await fn();
        await c.query(`RELEASE SAVEPOINT ${name}`);
        return out;
      } catch (e) {
        await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
        await c.query(`RELEASE SAVEPOINT ${name}`);
        throw e;
      }
    },
    async insertMachine(m) {
      await c.query(
        `INSERT INTO ${t.machines} (id, user_id, token_hash, name, os, agent_version, protocol_major, protocol_minor, created_at, last_seen_at, revoked_at,
           connect_ip, connected_via, grant_state, grant_version, grant_hash, runtimes, runtimes_reported_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18)`,
        [
          m.id,
          m.userId,
          m.tokenHash,
          m.name,
          m.os,
          m.agentVersion,
          m.protocol[0],
          m.protocol[1],
          m.createdAt,
          m.lastSeenAt,
          m.revokedAt ?? null,
          m.connectIp ?? null,
          m.connectedVia ?? null,
          m.grantState ?? null,
          m.grantVersion ?? null,
          m.grantHash ?? null,
          m.runtimes ? json(m.runtimes) : null,
          m.runtimesReportedAt ?? null,
        ],
      );
    },
    getMachine: (id) => one(`SELECT * FROM ${t.machines} WHERE id = $1`, [id], toMachine),
    lockMachine: (id) => one(`SELECT * FROM ${t.machines} WHERE id = $1 FOR UPDATE`, [id], toMachine),
    findMachineByTokenHash: (h) => one(`SELECT * FROM ${t.machines} WHERE token_hash = $1`, [h], toMachine),
    listMachines: (userId) =>
      all(`SELECT * FROM ${t.machines} WHERE user_id = $1 ORDER BY created_at, id`, [userId], toMachine),
    async updateMachine(id, patch: MachinePatch) {
      const set = setClause([
        ['name', patch.name],
        ['os', patch.os],
        ['agent_version', patch.agentVersion],
        ['protocol_major', patch.protocol?.[0]],
        ['protocol_minor', patch.protocol?.[1]],
        ['revoked_at', patch.revokedAt],
        ['connect_ip', patch.connectIp],
        ['connected_via', patch.connectedVia],
        ['grant_state', patch.grantState],
        ['grant_version', patch.grantVersion],
        ['grant_hash', patch.grantHash],
        ['runtimes', patch.runtimes === undefined || patch.runtimes === null ? patch.runtimes : json(patch.runtimes), '::jsonb'],
        ['runtimes_reported_at', patch.runtimesReportedAt],
      ]);
      if (!set.sql) return;
      await c.query(`UPDATE ${t.machines} SET ${set.sql} WHERE id = $1`, [id, ...set.params]);
    },
    async touchMachine(id, at, minIntervalMs) {
      const before = new Date(Date.parse(at) - minIntervalMs).toISOString();
      await c.query(
        `UPDATE ${t.machines} SET last_seen_at = $2 WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at::timestamptz < $3::timestamptz)`,
        [id, at, before],
      );
    },

    async insertPairCode(pc) {
      const expiresAt = utcIso(pc.expiresAt);
      // Text comparison (all stored expiries are UTC ISO) lets the expires_at index serve the purge.
      await c.query(`DELETE FROM ${t.pairCodes} WHERE expires_at < $1`, [purgeBefore(expiresAt)]);
      await c.query(
        `INSERT INTO ${t.pairCodes} (code_hash, user_id, challenge, callback, expires_at) VALUES ($1, $2, $3, $4, $5)`,
        [pc.codeHash, pc.userId, pc.challenge, pc.callback, expiresAt],
      );
    },
    takePairCode: (codeHash, now) =>
      // One UPDATE is the take: concurrent takers serialize on the row and only the first sees used_at IS NULL.
      one(
        `UPDATE ${t.pairCodes} SET used_at = $2
         WHERE code_hash = $1 AND used_at IS NULL AND expires_at::timestamptz > $2::timestamptz
         RETURNING code_hash, user_id, challenge, callback, expires_at`,
        [codeHash, now],
        (r) => ({
          codeHash: String(r.code_hash),
          userId: String(r.user_id),
          challenge: String(r.challenge),
          callback: String(r.callback),
          expiresAt: String(r.expires_at),
        }),
      ),
    async insertTicket(tk) {
      const expiresAt = utcIso(tk.expiresAt);
      await c.query(`DELETE FROM ${t.tickets} WHERE expires_at < $1`, [purgeBefore(expiresAt)]);
      await c.query(`INSERT INTO ${t.tickets} (ticket_hash, user_id, expires_at) VALUES ($1, $2, $3)`, [
        tk.ticketHash,
        tk.userId,
        expiresAt,
      ]);
    },
    async takeTicket(ticketHash, now) {
      const { rows } = await c.query<Row>(
        `UPDATE ${t.tickets} SET used_at = $2
         WHERE ticket_hash = $1 AND used_at IS NULL AND expires_at::timestamptz > $2::timestamptz
         RETURNING user_id`,
        [ticketHash, now],
      );
      if (rows[0]) return { userId: String(rows[0].user_id) };
      const { rows: found } = await c.query<Row>(`SELECT used_at FROM ${t.tickets} WHERE ticket_hash = $1`, [ticketHash]);
      if (!found[0]) return null;
      return { error: found[0].used_at !== null && found[0].used_at !== undefined ? 'ticket_used' : 'ticket_expired' };
    },

    async insertSession(s) {
      await c.query(
        `INSERT INTO ${t.sessions} (id, user_id, machine_id, runtime, title, status, settings, last_seq, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
        [s.id, s.userId, s.machineId, s.runtime, s.title ?? null, s.status, json(s.settings), s.lastSeq, s.createdAt],
      );
    },
    getSession: (id, options) =>
      one(`SELECT * FROM ${t.sessions} WHERE id = $1${options?.forUpdate ? ' FOR UPDATE' : ''}`, [id], toSession),
    async deleteSession({ id, machineId }) {
      // Keep cancelRun commands: a machine may already have fetched a startRun before it was cancelled.
      await c.query(
        `DELETE FROM ${t.commands} WHERE machine_id = $2 AND (
           (op IN ('createSession', 'startRun', 'updateSettings') AND args->>'sessionId' = $1)
           OR (op = 'decide' AND args->>'approvalId' IN (SELECT id FROM ${t.approvals} WHERE session_id = $1 AND machine_id = $2))
           OR (op = 'toolResult' AND args->>'toolCallId' IN (SELECT id FROM ${t.toolCalls} WHERE session_id = $1 AND machine_id = $2))
         )`,
        [id, machineId],
      );
      // File writers lock the same rows before changing a file or its chunks. Collect references
      // after taking those locks so we release the current hashes even if an upload just finished.
      const { rows: files } = await c.query<{ sha256: string }>(
        `SELECT sha256 FROM ${t.files} WHERE session_id = $1 ORDER BY id FOR UPDATE`, [id],
      );
      const { rows: chunks } = await c.query<{ sha256: string }>(
        `DELETE FROM ${t.fileChunks} WHERE file_id IN (SELECT id FROM ${t.files} WHERE session_id = $1) RETURNING sha256`, [id],
      );
      await c.query(
        `DELETE FROM ${t.runFiles} WHERE file_id IN (SELECT id FROM ${t.files} WHERE session_id = $1)
           OR run_id IN (SELECT id FROM ${t.runs} WHERE session_id = $1)`, [id],
      );
      await c.query(`DELETE FROM ${t.files} WHERE session_id = $1`, [id]);
      for (const table of [t.toolCalls, t.approvals, t.events, t.runs]) {
        await c.query(`DELETE FROM ${table} WHERE session_id = $1`, [id]);
      }
      await c.query(`DELETE FROM ${t.sessions} WHERE id = $1`, [id]);
      return [...files, ...chunks].map((row) => row.sha256);
    },
    listSessions: (userId) =>
      all(`SELECT * FROM ${t.sessions} WHERE user_id = $1 ORDER BY created_at, id`, [userId], toSession),
    async updateSession(id, patch: SessionPatch) {
      const set = setClause([
        ['title', patch.title],
        ['status', patch.status],
        ['settings', patch.settings === undefined ? undefined : json(patch.settings), '::jsonb'],
      ]);
      if (!set.sql) return;
      await c.query(`UPDATE ${t.sessions} SET ${set.sql} WHERE id = $1`, [id, ...set.params]);
    },

    async insertRun(r) {
      await c.query(
        `INSERT INTO ${t.runs} (id, session_id, state, created_at, ended_at, tools) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [r.id, r.sessionId, r.state, r.createdAt, r.endedAt ?? null, json(r.tools)],
      );
    },
    getRun: (id) => one(`SELECT * FROM ${t.runs} WHERE id = $1`, [id], toRun),
    activeRun: (sessionId) =>
      one(
        `SELECT * FROM ${t.runs} WHERE session_id = $1 AND NOT (state = ANY($2::text[])) ORDER BY created_at DESC, id DESC LIMIT 1`,
        [sessionId, [...TERMINAL_RUN_STATES]],
        toRun,
      ),
    async transitionRun(id, from, to, at) {
      const allowed = from.filter((s) => !isTerminalRunState(s));
      if (allowed.length === 0) return false;
      const endedAt = isTerminalRunState(to) ? at : null;
      const { rows } = await c.query(
        `UPDATE ${t.runs} SET state = $2, ended_at = COALESCE($3, ended_at)
         WHERE id = $1 AND state = ANY($4::text[]) AND NOT (state = ANY($5::text[]))
         RETURNING id`,
        [id, to, endedAt, allowed, [...TERMINAL_RUN_STATES]],
      );
      return rows.length > 0;
    },

    async appendEvent(e) {
      const { rows } = await c.query<{ last_seq: unknown }>(
        `UPDATE ${t.sessions} SET last_seq = last_seq + 1 WHERE id = $1 RETURNING last_seq`,
        [e.sessionId],
      );
      if (!rows[0]) throw new Error(`appendEvent: unknown session ${e.sessionId}`);
      const seq = Number(rows[0].last_seq);
      await c.query(
        `INSERT INTO ${t.events} (session_id, seq, run_id, type, v_major, v_minor, at, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [e.sessionId, seq, e.runId ?? null, e.type, e.v[0], e.v[1], e.at, jsonOrNull(e.payload)],
      );
      return e.runId === undefined ? { ...e, seq } : { ...e, runId: e.runId, seq };
    },
    readEvents: (sessionId, after, limit) =>
      all(
        `SELECT ${withAbsent('payload')} FROM ${t.events} WHERE session_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
        [sessionId, after, limit],
        toEvent,
      ),

    async appendCommand(machineId, cmd) {
      // Lock the machine row first so concurrent appends of the same id serialize on it and the
      // existence check below sees the winner's committed row (no seq gap, no unique violation).
      const { rows: locked } = await c.query(`SELECT id FROM ${t.machines} WHERE id = $1 FOR UPDATE`, [machineId]);
      if (!locked[0]) throw new Error(`appendCommand: unknown machine ${machineId}`);
      const existing = await one(
        `SELECT ${withAbsent('args')} FROM ${t.commands} WHERE machine_id = $1 AND id = $2`,
        [machineId, cmd.id],
        toCommand,
      );
      if (existing) return existing;
      const { rows } = await c.query<{ last_command_seq: unknown }>(
        `UPDATE ${t.machines} SET last_command_seq = last_command_seq + 1 WHERE id = $1 RETURNING last_command_seq`,
        [machineId],
      );
      const seq = Number(rows[0]!.last_command_seq);
      await c.query(
        `INSERT INTO ${t.commands} (machine_id, seq, id, op, args, at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [machineId, seq, cmd.id, cmd.op, jsonOrNull(cmd.args), cmd.at],
      );
      return { seq, ...cmd };
    },
    readCommands: (machineId, after, limit) =>
      all(
        `SELECT ${withAbsent('args')} FROM ${t.commands} WHERE machine_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
        [machineId, after, limit],
        toCommand,
      ),
    getCommand: (machineId, id) =>
      one(`SELECT ${withAbsent('args')} FROM ${t.commands} WHERE machine_id = $1 AND id = $2`, [machineId, id], toCommand),
    lastCommandOf: (machineId, op) =>
      one(
        `SELECT ${withAbsent('args')} FROM ${t.commands} WHERE machine_id = $1 AND op = $2 ORDER BY seq DESC LIMIT 1`,
        [machineId, op],
        toCommand,
      ),
    async lastCommandSeq(machineId) {
      const { rows } = await c.query<{ last_command_seq: unknown }>(
        `SELECT last_command_seq FROM ${t.machines} WHERE id = $1`,
        [machineId],
      );
      return rows[0] ? Number(rows[0].last_command_seq) : 0;
    },

    async getReportCursor(machineId) {
      const { rows } = await c.query<{ report_cursor: unknown }>(
        `SELECT report_cursor FROM ${t.machines} WHERE id = $1`,
        [machineId],
      );
      return rows[0] ? Number(rows[0].report_cursor) : 0;
    },
    async advanceReportCursor(machineId, from, to) {
      const { rows } = await c.query(
        `UPDATE ${t.machines} SET report_cursor = $3 WHERE id = $1 AND report_cursor = $2 RETURNING id`,
        [machineId, from, to],
      );
      return rows.length > 0;
    },

    async insertApproval(a) {
      const { rows } = await c.query(
        `INSERT INTO ${t.approvals} (id, session_id, run_id, machine_id, title, detail, decision, decided_by, decided_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
         ON CONFLICT (machine_id, id) DO NOTHING RETURNING id`,
        [
          a.id,
          a.sessionId,
          a.runId,
          a.machineId,
          a.title,
          jsonOrNull(a.detail),
          a.decision ?? null,
          a.decidedBy ?? null,
          a.decidedAt ?? null,
          a.createdAt,
        ],
      );
      return rows.length > 0 ? 'inserted' : 'exists';
    },
    getApproval: (machineId, id) =>
      one(`SELECT ${withAbsent('detail')} FROM ${t.approvals} WHERE machine_id = $1 AND id = $2`, [machineId, id], toApproval),
    findApprovalsById: (id) =>
      all(`SELECT ${withAbsent('detail')} FROM ${t.approvals} WHERE id = $1 ORDER BY created_at, machine_id`, [id], toApproval),
    async decideApproval(machineId, id, decision, by, at) {
      const { rows } = await c.query(
        `UPDATE ${t.approvals} SET decision = $3, decided_by = $4, decided_at = $5
         WHERE machine_id = $1 AND id = $2 AND decision IS NULL RETURNING id`,
        [machineId, id, decision, by, at],
      );
      if (rows.length > 0) return 'won';
      const { rows: found } = await c.query(`SELECT id FROM ${t.approvals} WHERE machine_id = $1 AND id = $2`, [machineId, id]);
      return found.length > 0 ? 'lost' : 'missing';
    },

    async insertToolCall(tc) {
      const { rows } = await c.query(
        `INSERT INTO ${t.toolCalls} (id, session_id, run_id, machine_id, name, input, state, claimed_by, lease_until, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::jsonb, $11)
         ON CONFLICT (machine_id, id) DO NOTHING RETURNING id`,
        [
          tc.id,
          tc.sessionId,
          tc.runId,
          tc.machineId,
          tc.name,
          jsonOrNull(tc.input),
          tc.state,
          tc.claimedBy ?? null,
          tc.leaseUntil ?? null,
          tc.outcome === undefined ? null : json(tc.outcome),
          tc.createdAt,
        ],
      );
      return rows.length > 0 ? 'inserted' : 'exists';
    },
    getToolCall: (machineId, id) =>
      one(`SELECT ${withAbsent('input')} FROM ${t.toolCalls} WHERE machine_id = $1 AND id = $2`, [machineId, id], toToolCall),
    async claimToolCall(machineId, id, node, leaseUntil, now) {
      const { rows } = await c.query(
        `UPDATE ${t.toolCalls} SET state = 'running', claimed_by = $3, lease_until = $4
         WHERE machine_id = $1 AND id = $2 AND state <> 'done'
           AND (claimed_by IS NULL OR lease_until IS NULL OR lease_until::timestamptz <= $5::timestamptz)
         RETURNING id`,
        [machineId, id, node, leaseUntil, now],
      );
      return rows.length > 0;
    },
    async completeToolCall(machineId, id, result, by) {
      const { rows } = await c.query(
        `UPDATE ${t.toolCalls} SET state = 'done', outcome = $3::jsonb
         WHERE machine_id = $1 AND id = $2 AND state <> 'done' AND ($4::text IS NULL OR claimed_by = $4::text) RETURNING id`,
        [machineId, id, json(result), by ?? null],
      );
      return rows.length > 0;
    },
    listRunnableToolCalls: (machineId, now, limit = 20) =>
      all(
        `SELECT ${withAbsent('input')} FROM ${t.toolCalls}
         WHERE machine_id = $1 AND state <> 'done'
           AND (state = 'pending' OR lease_until IS NULL OR lease_until::timestamptz <= $2::timestamptz)
         ORDER BY created_at, id LIMIT $3`,
        [machineId, now, limit],
        toToolCall,
      ),

    async insertFile(f) {
      const { rows } = await c.query(
        `INSERT INTO ${t.files} (id, session_id, user_id, run_id, machine_id, name, media_type, bytes, sha256, state, origin, chunks, idempotency_key, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT DO NOTHING RETURNING id`,
        [
          f.id,
          f.sessionId,
          f.userId,
          f.runId,
          f.machineId,
          f.name,
          f.mediaType,
          f.bytes,
          f.sha256,
          f.state,
          f.origin,
          f.chunks,
          f.idempotencyKey,
          f.createdAt,
        ],
      );
      return rows.length > 0 ? 'inserted' : 'exists';
    },
    getFile: (id, options) => one(`SELECT * FROM ${t.files} WHERE id = $1${options?.forUpdate ? ' FOR UPDATE' : ''}`, [id], toFile),
    async markFileReady(id) {
      const { rows } = await c.query(`UPDATE ${t.files} SET state = 'ready' WHERE id = $1 AND state = 'pending' RETURNING id`, [id]);
      return rows.length > 0;
    },
    listRunFiles: (runId) => all(`SELECT * FROM ${t.files} WHERE run_id = $1 ORDER BY created_at, id`, [runId], toFile),
    async putFileChunk(fileId, index, sha256) {
      await c.query(
        `INSERT INTO ${t.fileChunks} (file_id, idx, sha256) VALUES ($1, $2, $3)
         ON CONFLICT (file_id, idx) DO UPDATE SET sha256 = EXCLUDED.sha256`,
        [fileId, index, sha256],
      );
    },
    fileChunks: (fileId) =>
      all(`SELECT idx, sha256 FROM ${t.fileChunks} WHERE file_id = $1 ORDER BY idx`, [fileId], (r) => ({
        index: Number(r.idx),
        sha256: String(r.sha256),
      })),
    findFileByIdempotencyKey: (sessionId, key) =>
      one(`SELECT * FROM ${t.files} WHERE session_id = $1 AND idempotency_key = $2`, [sessionId, key], toFile),
    async deleteFileChunks(fileId) {
      const { rows } = await c.query<{ sha256: unknown }>(`DELETE FROM ${t.fileChunks} WHERE file_id = $1 RETURNING sha256`, [fileId]);
      return [...new Set(rows.map((r) => String(r.sha256)))];
    },
    async blobReferenced(sha256) {
      const { rows } = await c.query(
        `SELECT 1 FROM ${t.files} WHERE sha256 = $1 UNION ALL SELECT 1 FROM ${t.fileChunks} WHERE sha256 = $1 LIMIT 1`,
        [sha256],
      );
      return rows.length > 0;
    },
    async dropBlobIfUnreferenced(sha256) {
      // Lock first, then check: a concurrent put of the same bytes holds this row lock until it commits
      // (`ON CONFLICT DO UPDATE` in `sqlBlobStore.put`), and under read committed the reference check
      // below is a new statement, so it sees the rows that tx committed.
      const { rows: held } = await c.query(`SELECT 1 FROM ${t.blobs} WHERE sha256 = $1 FOR UPDATE`, [sha256]);
      if (held.length === 0) return false;
      const { rows: refs } = await c.query(
        `SELECT 1 FROM ${t.files} WHERE sha256 = $1 UNION ALL SELECT 1 FROM ${t.fileChunks} WHERE sha256 = $1 LIMIT 1`,
        [sha256],
      );
      if (refs.length > 0) return false;
      const { rows } = await c.query(`DELETE FROM ${t.blobs} WHERE sha256 = $1 RETURNING 1`, [sha256]);
      return rows.length > 0;
    },
    listStalePendingFiles: (before, limit) =>
      all(
        `SELECT * FROM ${t.files} WHERE state = 'pending' AND created_at < $1 ORDER BY created_at, id LIMIT $2`,
        [before, limit],
        toFile,
      ),
    async deleteFile(id) {
      await c.query(`DELETE FROM ${t.runFiles} WHERE file_id = $1`, [id]);
      const { rows } = await c.query(`DELETE FROM ${t.files} WHERE id = $1 RETURNING id`, [id]);
      return rows.length > 0;
    },

    async markBlobOrphans(shas, at) {
      // Sorted: two transactions recording shared hashes lock their rows in the same order.
      for (const sha of [...new Set(shas)].sort()) {
        await c.query(
          `INSERT INTO ${t.blobOrphans} (sha256, created_at) VALUES ($1, $2)
           ON CONFLICT (sha256) DO UPDATE SET created_at = EXCLUDED.created_at`,
          [sha, at],
        );
      }
    },
    async dueBlobOrphans(before, limit) {
      const { rows } = await c.query<{ sha256: unknown }>(
        `SELECT sha256 FROM ${t.blobOrphans} WHERE created_at < $1 ORDER BY created_at, sha256 LIMIT $2`,
        [before, limit],
      );
      return rows.map((r) => String(r.sha256));
    },
    async lockBlobOrphan(sha256, before) {
      const { rows } = await c.query(`SELECT 1 FROM ${t.blobOrphans} WHERE sha256 = $1 AND created_at < $2 FOR UPDATE`, [sha256, before]);
      return rows.length > 0;
    },
    async deleteBlobOrphan(sha256) {
      await c.query(`DELETE FROM ${t.blobOrphans} WHERE sha256 = $1`, [sha256]);
    },

    async putPushTickets(tickets, dueAt) {
      for (const tk of tickets) {
        await c.query(
          `INSERT INTO ${t.pushReceipts} (ticket_id, token, sent_at, due_at) VALUES ($1, $2, $3, $4) ON CONFLICT (ticket_id) DO NOTHING`,
          [tk.id, tk.token, tk.sentAt, dueAt],
        );
      }
    },
    takeDuePushTickets: (now, limit, retryAt) =>
      all(
        `UPDATE ${t.pushReceipts} SET due_at = $3
         WHERE ticket_id IN (
           SELECT ticket_id FROM ${t.pushReceipts} WHERE due_at <= $1 ORDER BY due_at, ticket_id LIMIT $2 FOR UPDATE SKIP LOCKED
         )
         RETURNING ticket_id, token, sent_at`,
        [now, limit, retryAt ?? new Date(Date.parse(now) + PUSH_RETRY_MS).toISOString()],
        (r) => ({ id: String(r.ticket_id), token: String(r.token), sentAt: String(r.sent_at) }),
      ),
    async deletePushTickets(ids) {
      if (ids.length === 0) return;
      await c.query(`DELETE FROM ${t.pushReceipts} WHERE ticket_id = ANY($1::text[])`, [ids]);
    },

    async attachRunFiles(runId, fileIds) {
      for (const fileId of fileIds) {
        await c.query(`INSERT INTO ${t.runFiles} (run_id, file_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [runId, fileId]);
      }
    },
    async fileAttachedOnMachine(fileId, machineId) {
      const { rows } = await c.query(
        `SELECT 1 FROM ${t.runFiles} rf
         JOIN ${t.runs} r ON r.id = rf.run_id
         JOIN ${t.sessions} s ON s.id = r.session_id
         WHERE rf.file_id = $1 AND s.machine_id = $2 LIMIT 1`,
        [fileId, machineId],
      );
      return rows.length > 0;
    },
  };
}

async function inTx<T>(pool: SqlPool, fn: (c: SqlClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    try {
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    }
  } finally {
    c.release();
  }
}

/** Applies pending migrations; concurrent nodes serialize on a transaction-scoped advisory lock. */
export async function migrateHubStore(pool: SqlPool, tablePrefix = 'uncage_'): Promise<void> {
  const t = tableNames(tablePrefix);
  await inTx(pool, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [t.migrations]);
    await c.query(`CREATE TABLE IF NOT EXISTS ${t.migrations} (version integer PRIMARY KEY, applied_at text NOT NULL)`);
    const { rows } = await c.query<{ v: unknown }>(`SELECT COALESCE(MAX(version), 0) AS v FROM ${t.migrations}`);
    const current = Number(rows[0]?.v ?? 0);
    const all = migrations(t);
    for (let i = current; i < all.length; i++) {
      for (const stmt of all[i]!) await c.query(stmt);
      await c.query(`INSERT INTO ${t.migrations} (version, applied_at) VALUES ($1, $2)`, [i + 1, new Date().toISOString()]);
    }
  });
}

/** Internal: a store over any `SqlPool` speaking Postgres. `close` only stops new transactions. */
export function sqlHubStore(pool: SqlPool, tablePrefix: string, shared: boolean, onClose?: () => Promise<void>): HubStore {
  const t = tableNames(tablePrefix);
  let closed: Promise<void> | undefined;
  return {
    shared,
    blobs: sqlBlobStore(pool, t),
    tx(fn) {
      if (closed) return Promise.reject(new Error('HubStore is closed'));
      return inTx(pool, (c) => fn(hubTx(c, t)));
    },
    close() {
      return (closed ??= onClose ? onClose() : Promise.resolve());
    },
  };
}

/**
 * Hub store on a shared Postgres (`pg.Pool` or anything `SqlPool`-shaped). Safe for several hub nodes.
 * The pool belongs to the caller: `close()` does not end it.
 */
export async function postgresHubStore(opts: { pool: SqlPool; tablePrefix?: string }): Promise<HubStore> {
  const prefix = opts.tablePrefix ?? 'uncage_';
  await migrateHubStore(opts.pool, prefix);
  return sqlHubStore(opts.pool, prefix, true);
}
