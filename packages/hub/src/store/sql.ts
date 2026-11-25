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
  commands: string;
  approvals: string;
  toolCalls: string;
  pairCodes: string;
  tickets: string;
  blobs: string;
  files: string;
  fileChunks: string;
  runFiles: string;
  blobOrphans: string;
  pushReceipts: string;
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
    commands: `${prefix}commands`,
    approvals: `${prefix}approvals`,
    toolCalls: `${prefix}tool_calls`,
    pairCodes: `${prefix}pair_codes`,
    tickets: `${prefix}tickets`,
    blobs: `${prefix}blobs`,
    files: `${prefix}files`,
    fileChunks: `${prefix}file_chunks`,
    runFiles: `${prefix}run_files`,
    blobOrphans: `${prefix}blob_orphans`,
    pushReceipts: `${prefix}push_receipts`,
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
    [
      `ALTER TABLE ${t.machines} ADD COLUMN last_command_seq bigint NOT NULL DEFAULT 0`,
      `ALTER TABLE ${t.machines} ADD COLUMN report_cursor bigint NOT NULL DEFAULT 0`,
      `CREATE TABLE ${t.commands} (
        machine_id text NOT NULL,
        seq bigint NOT NULL,
        id text NOT NULL,
        op text NOT NULL,
        args jsonb,
        at text NOT NULL,
        PRIMARY KEY (machine_id, seq),
        UNIQUE (machine_id, id)
      )`,
      `CREATE TABLE ${t.approvals} (
        id text PRIMARY KEY,
        session_id text NOT NULL,
        run_id text NOT NULL,
        machine_id text NOT NULL,
        title text NOT NULL,
        detail jsonb,
        decision text,
        decided_by text,
        decided_at text,
        created_at text NOT NULL
      )`,
      `CREATE INDEX ${t.approvals}_session_idx ON ${t.approvals} (session_id)`,
      `CREATE TABLE ${t.toolCalls} (
        id text PRIMARY KEY,
        session_id text NOT NULL,
        run_id text NOT NULL,
        machine_id text NOT NULL,
        name text NOT NULL,
        input jsonb,
        state text NOT NULL,
        claimed_by text,
        lease_until text,
        outcome jsonb,
        created_at text NOT NULL
      )`,
      `CREATE INDEX ${t.toolCalls}_run_idx ON ${t.toolCalls} (run_id)`,
    ],
    [
      // Names of the site tools the run's startRun offered; a call to any other name is refused.
      `ALTER TABLE ${t.runs} ADD COLUMN tools jsonb NOT NULL DEFAULT '[]'::jsonb`,
      `CREATE INDEX ${t.toolCalls}_runnable_idx ON ${t.toolCalls} (machine_id, created_at) WHERE state <> 'done'`,
    ],
    [
      // Approval and tool-call ids are chosen by agents: unique per machine, not globally, so one
      // machine cannot claim (or block) another machine's id.
      `ALTER TABLE ${t.approvals} DROP CONSTRAINT ${t.approvals}_pkey`,
      `ALTER TABLE ${t.approvals} ADD PRIMARY KEY (machine_id, id)`,
      `CREATE INDEX ${t.approvals}_id_idx ON ${t.approvals} (id)`,
      `ALTER TABLE ${t.toolCalls} DROP CONSTRAINT ${t.toolCalls}_pkey`,
      `ALTER TABLE ${t.toolCalls} ADD PRIMARY KEY (machine_id, id)`,
    ],
    [
      // Phase 4 (trust): how a machine was paired and what grant its agent reports (display only, I4).
      `ALTER TABLE ${t.machines} ADD COLUMN connect_ip text`,
      `ALTER TABLE ${t.machines} ADD COLUMN connected_via text`,
      `ALTER TABLE ${t.machines} ADD COLUMN grant_state text`,
      `ALTER TABLE ${t.machines} ADD COLUMN grant_version integer`,
      `ALTER TABLE ${t.machines} ADD COLUMN grant_hash text`,
      // Pairing codes and headless tickets are stored only as SHA-256 hashes.
      `CREATE TABLE ${t.pairCodes} (
        code_hash text PRIMARY KEY,
        user_id text NOT NULL,
        challenge text NOT NULL,
        callback text NOT NULL,
        expires_at text NOT NULL,
        used_at text
      )`,
      `CREATE INDEX ${t.pairCodes}_expires_idx ON ${t.pairCodes} (expires_at)`,
      `CREATE TABLE ${t.tickets} (
        ticket_hash text PRIMARY KEY,
        user_id text NOT NULL,
        expires_at text NOT NULL,
        used_at text
      )`,
      `CREATE INDEX ${t.tickets}_expires_idx ON ${t.tickets} (expires_at)`,
    ],
    [
      // Phase 5 (additive): content-addressed blobs, file entities and chunk lists, the runtimes a
      // machine reported at hello. Existing rows and columns are untouched.
      `CREATE TABLE ${t.blobs} (
        sha256 text PRIMARY KEY,
        bytes bytea NOT NULL,
        size integer NOT NULL,
        created_at text NOT NULL
      )`,
      `CREATE TABLE ${t.files} (
        id text PRIMARY KEY,
        session_id text NOT NULL,
        user_id text NOT NULL,
        run_id text,
        machine_id text,
        name text NOT NULL,
        media_type text NOT NULL,
        bytes bigint NOT NULL,
        sha256 text NOT NULL,
        state text NOT NULL,
        origin text NOT NULL,
        chunks integer NOT NULL,
        idempotency_key text,
        created_at text NOT NULL
      )`,
      `CREATE INDEX ${t.files}_session_idx ON ${t.files} (session_id, created_at)`,
      `CREATE INDEX ${t.files}_run_idx ON ${t.files} (run_id, created_at)`,
      `CREATE UNIQUE INDEX ${t.files}_idem_idx ON ${t.files} (session_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
      `CREATE TABLE ${t.fileChunks} (
        file_id text NOT NULL,
        idx integer NOT NULL,
        sha256 text NOT NULL,
        PRIMARY KEY (file_id, idx)
      )`,
      `ALTER TABLE ${t.machines} ADD COLUMN runtimes jsonb`,
      `ALTER TABLE ${t.machines} ADD COLUMN runtimes_reported_at text`,
    ],
    [
      // Phase 5 (additive): which files a run was started with (the agent may download only those),
      // and lookups by hash so a shared blob is deleted only when nothing references it.
      `CREATE TABLE ${t.runFiles} (
        run_id text NOT NULL,
        file_id text NOT NULL,
        PRIMARY KEY (run_id, file_id)
      )`,
      `CREATE INDEX ${t.runFiles}_file_idx ON ${t.runFiles} (file_id)`,
      `CREATE INDEX ${t.files}_sha_idx ON ${t.files} (sha256)`,
      `CREATE INDEX ${t.fileChunks}_sha_idx ON ${t.fileChunks} (sha256)`,
    ],
    [
      // Phase 5: a machine just paired has no `last_seen_at` until its agent first calls the hub, so it
      // is not shown online before then. Existing rows keep their value.
      `ALTER TABLE ${t.machines} ALTER COLUMN last_seen_at DROP NOT NULL`,
    ],
    [
      // Phase 6 (additive): hashes of external (S3) blobs that may be unused, deleted by `Hub.sweep`
      // after a grace period; Expo push tickets whose receipts are still to be fetched; the sweep's
      // lookup of uploads that never completed.
      `CREATE TABLE ${t.blobOrphans} (
        sha256 text PRIMARY KEY,
        created_at text NOT NULL
      )`,
      `CREATE INDEX ${t.blobOrphans}_created_idx ON ${t.blobOrphans} (created_at)`,
      `CREATE TABLE ${t.pushReceipts} (
        ticket_id text PRIMARY KEY,
        token text NOT NULL,
        sent_at text NOT NULL,
        due_at text NOT NULL
      )`,
      `CREATE INDEX ${t.pushReceipts}_due_idx ON ${t.pushReceipts} (due_at)`,
      `CREATE INDEX ${t.files}_pending_idx ON ${t.files} (created_at) WHERE state = 'pending'`,
      // Expiries are compared as text, so every stored one must be UTC `...Z`: rewrite any legacy value
      // written with an offset (e.g. `+00:00`), which would otherwise be purged or refused late.
      ...[t.pairCodes, t.tickets].map(
        (table) =>
          `UPDATE ${table} SET expires_at = to_char(expires_at::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
           WHERE expires_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?[+-][0-9]{2}(:?[0-9]{2})?$'`,
      ),
    ],
  ];
}

export const SCHEMA_VERSION = 9;
