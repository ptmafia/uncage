/**
 * Dialect-neutral SQL for the hub store: table names (with the configurable prefix) and the ordered
 * migrations. Timestamps are ISO-8601 text written by the hub; JSON values are `jsonb`.
 */

const PREFIX_RE = /^[a-z_][a-z0-9_]{0,30}$/;

export type Tables = {
  migrations: string;
  machines: string;
  sessions: string;
  runs: string;
  events: string;
};

export function tableNames(prefix: string): Tables {
  if (!PREFIX_RE.test(prefix)) {
    throw new Error(`Invalid tablePrefix ${JSON.stringify(prefix)}: use lowercase letters, digits and _ (max 31 chars).`);
  }
  return {
    migrations: `${prefix}migrations`,
    machines: `${prefix}machines`,
    sessions: `${prefix}sessions`,
    runs: `${prefix}runs`,
    events: `${prefix}events`,
  };
}

/** `migrations[i]` is schema version `i + 1`. Each entry is a list of statements run in one transaction. */
export function migrations(t: Tables): string[][] {
  return [
    [
      `CREATE TABLE ${t.machines} (
        id text PRIMARY KEY,
        user_id text NOT NULL,
        token_hash text NOT NULL UNIQUE,
        name text NOT NULL,
        os text NOT NULL,
        agent_version text NOT NULL,
        protocol_major integer NOT NULL,
        protocol_minor integer NOT NULL,
        created_at text NOT NULL,
        last_seen_at text NOT NULL,
        revoked_at text
      )`,
      `CREATE INDEX ${t.machines}_user_idx ON ${t.machines} (user_id, created_at)`,
      `CREATE TABLE ${t.sessions} (
        id text PRIMARY KEY,
        user_id text NOT NULL,
        machine_id text NOT NULL,
        runtime text NOT NULL,
        title text,
        status text NOT NULL,
        settings jsonb NOT NULL,
        last_seq bigint NOT NULL DEFAULT 0,
        created_at text NOT NULL
      )`,
      `CREATE INDEX ${t.sessions}_user_idx ON ${t.sessions} (user_id, created_at)`,
      `CREATE TABLE ${t.runs} (
        id text PRIMARY KEY,
        session_id text NOT NULL,
        state text NOT NULL,
        created_at text NOT NULL,
        ended_at text
      )`,
      `CREATE INDEX ${t.runs}_session_idx ON ${t.runs} (session_id)`,
      `CREATE TABLE ${t.events} (
        session_id text NOT NULL,
        seq bigint NOT NULL,
        run_id text,
        type text NOT NULL,
        v_major integer NOT NULL,
        v_minor integer NOT NULL,
        at text NOT NULL,
        payload jsonb,
        PRIMARY KEY (session_id, seq)
      )`,
    ],
  ];
}

export const SCHEMA_VERSION = 1;
