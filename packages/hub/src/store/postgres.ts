import type { HubEvent } from '@uncage/protocol';
import { migrations, tableNames, type Tables } from './sql.js';
import {
  TERMINAL_RUN_STATES,
  isTerminalRunState,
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
} from './types.js';

type Row = Record<string, unknown>;

const json = (v: unknown): string => JSON.stringify(v ?? null);
const opt = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v));
const withOpt = <T extends object>(base: T, extra: Record<string, string | undefined>): T => {
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) out[k] = v;
  return out as T;
};

const toMachine = (r: Row): MachineRecord =>
  withOpt(
    {
      id: String(r.id),
      userId: String(r.user_id),
      tokenHash: String(r.token_hash),
      name: String(r.name),
      os: String(r.os),
      agentVersion: String(r.agent_version),
      protocol: [Number(r.protocol_major), Number(r.protocol_minor)] as const,
      createdAt: String(r.created_at),
      lastSeenAt: String(r.last_seen_at),
    },
    { revokedAt: opt(r.revoked_at) },
  );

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
    { id: String(r.id), sessionId: String(r.session_id), state: r.state as RunState, createdAt: String(r.created_at) },
    { endedAt: opt(r.ended_at) },
  );

const toEvent = (r: Row): HubEvent =>
  withOpt(
    {
      seq: Number(r.seq),
      sessionId: String(r.session_id),
      type: String(r.type),
      v: [Number(r.v_major), Number(r.v_minor)] as const,
      at: String(r.at),
      payload: r.payload,
    },
    { runId: opt(r.run_id) },
  );

/** Builds `SET a = $2, b = $3::cast` from the defined entries of `cols` (`$1` is the id). */
function setClause(cols: [column: string, value: unknown, cast?: string][]): { sql: string; params: unknown[] } {
  const defined = cols.filter(([, v]) => v !== undefined);
  return {
    sql: defined.map(([c, , cast], i) => `${c} = $${i + 2}${cast ?? ''}`).join(', '),
    params: defined.map(([, v]) => v),
  };
}

function hubTx(c: SqlClient, t: Tables): HubTx {
  const one = async <R>(text: string, params: unknown[], map: (r: Row) => R): Promise<R | null> => {
    const { rows } = await c.query<Row>(text, params);
    return rows[0] ? map(rows[0]) : null;
  };
  const all = async <R>(text: string, params: unknown[], map: (r: Row) => R): Promise<R[]> =>
    (await c.query<Row>(text, params)).rows.map(map);

  return {
    async insertMachine(m) {
      await c.query(
        `INSERT INTO ${t.machines} (id, user_id, token_hash, name, os, agent_version, protocol_major, protocol_minor, created_at, last_seen_at, revoked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [m.id, m.userId, m.tokenHash, m.name, m.os, m.agentVersion, m.protocol[0], m.protocol[1], m.createdAt, m.lastSeenAt, m.revokedAt ?? null],
      );
    },
    getMachine: (id) => one(`SELECT * FROM ${t.machines} WHERE id = $1`, [id], toMachine),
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
      ]);
      if (!set.sql) return;
      await c.query(`UPDATE ${t.machines} SET ${set.sql} WHERE id = $1`, [id, ...set.params]);
    },
    async touchMachine(id, at, minIntervalMs) {
      const before = new Date(Date.parse(at) - minIntervalMs).toISOString();
      await c.query(
        `UPDATE ${t.machines} SET last_seen_at = $2 WHERE id = $1 AND last_seen_at::timestamptz < $3::timestamptz`,
        [id, at, before],
      );
    },

    async insertSession(s) {
      await c.query(
        `INSERT INTO ${t.sessions} (id, user_id, machine_id, runtime, title, status, settings, last_seq, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
        [s.id, s.userId, s.machineId, s.runtime, s.title ?? null, s.status, json(s.settings), s.lastSeq, s.createdAt],
      );
    },
    getSession: (id) => one(`SELECT * FROM ${t.sessions} WHERE id = $1`, [id], toSession),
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
      await c.query(`INSERT INTO ${t.runs} (id, session_id, state, created_at, ended_at) VALUES ($1, $2, $3, $4, $5)`, [
        r.id,
        r.sessionId,
        r.state,
        r.createdAt,
        r.endedAt ?? null,
      ]);
    },
    getRun: (id) => one(`SELECT * FROM ${t.runs} WHERE id = $1`, [id], toRun),
    async transitionRun(id, from, to) {
      const allowed = from.filter((s) => !isTerminalRunState(s));
      if (allowed.length === 0) return false;
      const endedAt = isTerminalRunState(to) ? new Date().toISOString() : null;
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
        [e.sessionId, seq, e.runId ?? null, e.type, e.v[0], e.v[1], e.at, json(e.payload)],
      );
      return e.runId === undefined ? { ...e, seq } : { ...e, runId: e.runId, seq };
    },
    readEvents: (sessionId, after, limit) =>
      all(
        `SELECT * FROM ${t.events} WHERE session_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
        [sessionId, after, limit],
        toEvent,
      ),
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
