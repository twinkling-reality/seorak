/**
 * Historical SQLite schema upgrade scripts and migration helpers (v2 through v18)
 * for `history.sqlite`.
 */
import type { DatabaseSync } from "node:sqlite";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { transaction } from "./types.ts";


export const UPGRADE_TO_V2 = `
  ALTER TABLE local_sync_state ADD COLUMN installation_id TEXT;
  ALTER TABLE local_sync_state ADD COLUMN next_sequence INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE local_sync_state ADD COLUMN previous_batch_sha256 TEXT;
  ALTER TABLE local_sync_state ADD COLUMN pending_batch_json TEXT;
  ALTER TABLE local_sync_state ADD COLUMN pending_candidate_json TEXT;
  ALTER TABLE local_sync_state ADD COLUMN cached_entitlement_json TEXT;
  ALTER TABLE local_sync_state ADD COLUMN entitlement_expires_at TEXT;
  CREATE TABLE local_archive_checkpoint (
    session_id TEXT PRIMARY KEY,
    last_local_sequence INTEGER NOT NULL CHECK (last_local_sequence >= 0),
    updated_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
`;

/**
 * v2 -> v3: the coverage a surface can actually show, and the rebaseline epoch.
 *
 * `synchronized_through` is recorded at acknowledgement rather than recomputed,
 * because the honest answer to "what does the remote copy hold?" is the newest
 * instant a RECEIPT covered, not the newest instant that happens to look clean.
 * `baseline_epoch` is the monotonic guard that makes a replayed rebaseline
 * directive inert.
 */
export const UPGRADE_TO_V3 = `
  ALTER TABLE local_sync_state ADD COLUMN synchronized_through TEXT;
  ALTER TABLE local_sync_state ADD COLUMN last_accepted_at TEXT;
  ALTER TABLE local_sync_state ADD COLUMN last_attempt_at TEXT;
  ALTER TABLE local_sync_state ADD COLUMN last_error_reason TEXT;
  ALTER TABLE local_sync_state ADD COLUMN last_error_at TEXT;
  ALTER TABLE local_sync_state ADD COLUMN last_error_retriable INTEGER;
  ALTER TABLE local_sync_state ADD COLUMN baseline_epoch INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE local_sync_state ADD COLUMN cached_data_plane_json TEXT;
  ALTER TABLE local_sync_state ADD COLUMN cached_data_plane_at TEXT;
`;

/**
 * v3 -> v4: the local intervention ledger.
 *
 * A fire is RECORDED here whether or not it was delivered, because the history
 * view and the delivery decision are different questions: a fire held by quiet
 * hours still happened, and a plane with no delivery path at all still measured
 * the crossing. `dedupe_key` carries the rolling-window identity so the same
 * crossing cannot be recorded twice by two ticks.
 */
export const UPGRADE_TO_V4 = `
  CREATE TABLE local_intervention_fire (
    fire_id TEXT PRIMARY KEY,
    dedupe_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    session_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    intervention_json TEXT NOT NULL CHECK (json_valid(intervention_json)),
    held INTEGER NOT NULL CHECK (held IN (0, 1)),
    triggered_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX idx_local_intervention_fire_dedupe
    ON local_intervention_fire (dedupe_key, triggered_at);
  CREATE INDEX idx_local_intervention_fire_triggered
    ON local_intervention_fire (triggered_at);
`;

/**
 * v4 -> v5: account-free private integration authority and opaque query state.
 *
 * Raw integration secrets and cursors never enter this database. Credentials
 * retain only the secret half's SHA-256 digest; cursors retain only the whole
 * opaque token's digest. External project/session references are random stored
 * mappings rather than encodings of the local identifiers they name.
 *
 * `local_integration_projection_epoch` is advanced by every visible-session
 * mutation. A cursor therefore resumes only the exact snapshot it was minted
 * against, or fails and asks the caller to restart instead of returning a
 * plausible partial traversal.
 */
export const UPGRADE_TO_V5 = `
  CREATE TABLE local_integration_credential (
    credential_id TEXT PRIMARY KEY CHECK (
      length(credential_id) = 32
      AND credential_id NOT GLOB '*[^0-9a-f]*'
    ),
    secret_hash TEXT NOT NULL CHECK (
      length(secret_hash) = 64
      AND secret_hash NOT GLOB '*[^0-9a-f]*'
    ),
    audience TEXT NOT NULL CHECK (length(audience) BETWEEN 1 AND 512),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    repo_id TEXT CHECK (
      repo_id IS NULL OR (
        length(repo_id) = 64
        AND repo_id NOT GLOB '*[^0-9a-f]*'
      )
    ),
    data_not_before TEXT,
    data_not_after TEXT
  ) STRICT, WITHOUT ROWID;

  CREATE INDEX idx_local_integration_credential_active
    ON local_integration_credential (revoked_at, expires_at, created_at);

  CREATE TABLE local_integration_credential_scope (
    credential_id TEXT NOT NULL
      REFERENCES local_integration_credential(credential_id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (
      scope IN ('period:read', 'sessions:read', 'replay:read')
    ),
    PRIMARY KEY (credential_id, scope)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE local_integration_denial_state (
    credential_id TEXT NOT NULL
      REFERENCES local_integration_credential(credential_id) ON DELETE CASCADE,
    reason TEXT NOT NULL CHECK (
      reason IN ('expired', 'revoked', 'audience', 'scope', 'rate_limited', 'route_rate_limited')
    ),
    at TEXT NOT NULL,
    PRIMARY KEY (credential_id, reason)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE local_integration_credential_budget (
    credential_id TEXT PRIMARY KEY
      REFERENCES local_integration_credential(credential_id) ON DELETE CASCADE,
    tokens REAL NOT NULL CHECK (tokens >= 0 AND tokens <= 60),
    updated_at TEXT NOT NULL,
    limited INTEGER NOT NULL DEFAULT 0 CHECK (limited IN (0, 1))
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE local_integration_route_budget (
    route_class TEXT PRIMARY KEY CHECK (route_class IN ('read', 'aggregate')),
    tokens REAL NOT NULL CHECK (tokens >= 0 AND tokens <= 600),
    updated_at TEXT NOT NULL,
    limited INTEGER NOT NULL DEFAULT 0 CHECK (limited IN (0, 1))
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE local_integration_clock (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    last_seen_ms INTEGER NOT NULL CHECK (last_seen_ms >= 0)
  ) STRICT, WITHOUT ROWID;
  INSERT INTO local_integration_clock (singleton, last_seen_ms) VALUES (1, 0);

  CREATE TABLE local_integration_authorization_audit (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (
      action IN ('issued', 'revoked', 'authorized', 'denied', 'rate_limited')
    ),
    scope TEXT CHECK (
      scope IS NULL OR scope IN ('period:read', 'sessions:read', 'replay:read')
    ),
    reason TEXT CHECK (
      reason IS NULL OR reason IN (
        'expired', 'revoked', 'audience', 'scope', 'rate_limited',
        'route_rate_limited'
      )
    ),
    at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX idx_local_integration_audit_credential
    ON local_integration_authorization_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_audit_bound
  AFTER INSERT ON local_integration_authorization_audit
  BEGIN
    DELETE FROM local_integration_authorization_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_authorization_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_authorization_audit
     WHERE audit_id <= NEW.audit_id - 5000;
  END;

  CREATE TABLE local_integration_query_audit (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (
      operation IN ('period_summary', 'list_sessions', 'get_session_outcome', 'replay_lens')
    ),
    result TEXT NOT NULL CHECK (
      result IN ('ok', 'unavailable', 'refused', 'protocol_error', 'internal_error', 'oversized')
    ),
    http_status INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    returned_count INTEGER CHECK (returned_count IS NULL OR returned_count >= 0),
    response_bytes INTEGER CHECK (response_bytes IS NULL OR response_bytes >= 0),
    at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX idx_local_integration_query_audit_credential
    ON local_integration_query_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_query_audit_bound
  AFTER INSERT ON local_integration_query_audit
  BEGIN
    DELETE FROM local_integration_query_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_query_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_query_audit
     WHERE audit_id <= NEW.audit_id - 5000;
  END;

  CREATE TABLE local_integration_project_ref (
    external_ref TEXT PRIMARY KEY CHECK (
      length(external_ref) = 36
      AND substr(external_ref, 1, 4) = 'prj_'
      AND substr(external_ref, 5) NOT GLOB '*[^0-9a-f]*'
    ),
    repo_id TEXT NOT NULL UNIQUE CHECK (
      length(repo_id) = 64
      AND repo_id NOT GLOB '*[^0-9a-f]*'
    ),
    created_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE local_integration_session_ref (
    external_ref TEXT PRIMARY KEY CHECK (
      length(external_ref) = 36
      AND substr(external_ref, 1, 4) = 'ses_'
      AND substr(external_ref, 5) NOT GLOB '*[^0-9a-f]*'
    ),
    session_id TEXT NOT NULL UNIQUE
      REFERENCES local_session(session_id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE local_integration_projection_epoch (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    value INTEGER NOT NULL CHECK (value >= 0)
  ) STRICT, WITHOUT ROWID;
  INSERT INTO local_integration_projection_epoch (singleton, value)
  VALUES (1, 1);

  CREATE TABLE local_integration_cursor (
    cursor_hash TEXT PRIMARY KEY CHECK (
      length(cursor_hash) = 64
      AND cursor_hash NOT GLOB '*[^0-9a-f]*'
    ),
    credential_id TEXT NOT NULL
      REFERENCES local_integration_credential(credential_id) ON DELETE CASCADE,
    projection_epoch INTEGER NOT NULL CHECK (projection_epoch >= 0),
    last_event_at TEXT NOT NULL,
    session_id TEXT NOT NULL
      REFERENCES local_session(session_id) ON DELETE CASCADE,
    repo_id TEXT CHECK (
      repo_id IS NULL OR (
        length(repo_id) = 64
        AND repo_id NOT GLOB '*[^0-9a-f]*'
      )
    ),
    requested_since TEXT NOT NULL,
    requested_until TEXT NOT NULL,
    confidential_since TEXT,
    confidential_until TEXT,
    total_matched INTEGER NOT NULL CHECK (total_matched >= 0),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE INDEX idx_local_integration_cursor_expiry
    ON local_integration_cursor (expires_at);
`;

/**
 * v5 -> v6: resume the events.jsonl reconciliation instead of replaying it.
 *
 * The import identified its work by a SHA-256 of the WHOLE log. Hooks append to
 * that log continuously, so the digest never matched at startup and every daemon
 * start re-read the file, re-parsed every line and re-attempted an insert for
 * each one, virtually all of them duplicates the UNIQUE on `event_id` then
 * rejected. Measured on a 10MB log: 4.1s of main-thread work before the local
 * plane could bind, growing with the log rather than with what was new.
 *
 * `generation` plus `bytes` replaces that with a resume point. Within one
 * generation the log is strictly append-only (a compaction renames it away and
 * bumps the generation, `compactEventLog` in event-log.ts), so bytes below the
 * recorded offset cannot have changed and only the tail can hold anything
 * unimported. A generation change, or a log shorter than the offset, falls back
 * to a full re-read, which keeps the reconciliation honest in exactly the cases
 * where the append-only assumption does not hold.
 *
 * `generation` defaults to -1, which matches no real generation, so the first
 * run after this migration re-reads once and adopts a resume point rather than
 * trusting a byte count recorded under the old meaning.
 */
export const LOCAL_IMPORT_STATE_V6 = `
  CREATE TABLE local_import_state (
    source TEXT PRIMARY KEY CHECK (source = 'events.jsonl'),
    digest TEXT NOT NULL,
    imported_at TEXT NOT NULL,
    accepted INTEGER NOT NULL CHECK (accepted >= 0),
    rejected INTEGER NOT NULL CHECK (rejected >= 0),
    generation INTEGER NOT NULL DEFAULT -1,
    bytes INTEGER NOT NULL DEFAULT 0
  ) STRICT, WITHOUT ROWID;
`;

/**
 * Apply v6 to whichever shape this database actually has.
 *
 * Three shapes reach here and SQL alone cannot express the difference, because
 * SQLite has no `ADD COLUMN IF NOT EXISTS`:
 *
 *   - No table at all. `local_import_state` was only ever created by the fresh
 *     v0 path; no upgrade block adds it, so a database that started at v1 and
 *     migrated forward never had one. The old import read it unconditionally and
 *     would have thrown `no such table` there, so creating it here also closes a
 *     pre-existing hole rather than only serving this migration.
 *   - The v5 shape, which needs the two new columns.
 *   - Already the v6 shape, if a partially applied migration is re-run. Adding a
 *     column that exists is an error, so each is added only when absent.
 */
export function upgradeImportStateToV6(database: DatabaseSync): void {
  const present = database
    .prepare(
      `SELECT 1 FROM sqlite_master
        WHERE type = 'table' AND name = 'local_import_state'`,
    )
    .get();
  if (present === undefined) {
    database.exec(LOCAL_IMPORT_STATE_V6);
    return;
  }
  const columns = new Set(
    database
      .prepare("PRAGMA table_info(local_import_state)")
      .all()
      .map((row) => String((row as { name?: unknown }).name)),
  );
  if (!columns.has("generation")) {
    database.exec(
      "ALTER TABLE local_import_state ADD COLUMN generation INTEGER NOT NULL DEFAULT -1",
    );
  }
  if (!columns.has("bytes")) {
    database.exec(
      "ALTER TABLE local_import_state ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0",
    );
  }
}

/**
 * v6 -> v7: an ordering index on `local_session`.
 *
 * `local_session` carried only its primary key and a sync-due index, so every
 * read that asks for recent sessions was a full `SCAN local_session` plus a
 * temp b-tree for the sort, whatever LIMIT it then applied. Measured on a
 * synthetic 50,591-row table (2026-09-09): the session page went from 6.5ms to
 * 0.4ms, and `EXPLAIN QUERY PLAN` from `SCAN ... USE TEMP B-TREE FOR ORDER BY`
 * to an ordered index scan.
 *
 * The column order matches the ORDER BY that every one of those reads uses
 * (`last_event_at DESC, session_id`), so the index supplies the sort rather than
 * only the filter. Range predicates on `last_event_at` alone still use it.
 *
 * It is deliberately NOT partial on `ended_at IS NULL`. That would serve the
 * live read alone, and the live read is not sort-bound: it returns every live
 * session with no LIMIT, so at 45,005 of them it measured 240ms with the index
 * and 240ms without. Its cost is the rows it materialises, which an index cannot
 * remove; a second index would add write cost on every session update and buy
 * nothing.
 */
export const UPGRADE_TO_V7 = `
  CREATE INDEX IF NOT EXISTS idx_local_session_recent
    ON local_session (last_event_at DESC, session_id);
`;

/**
 * v7 -> v8: launcher labels, and `resolve_session` in the query audit (ADR 007).
 *
 * `local_session_launcher` holds the one label a launching program declared for a
 * session through `SEORAK_LAUNCHER`. It is a side table rather than a
 * `local_session` column for three reasons. The label is not an event: putting it
 * on `session.start` would ship it to an owner cell whose strict ingest parser
 * rejects unknown keys, which is an event-protocol change with its own release
 * order (docs/reference/event-ingest-compatibility.md), not a local one. A new
 * `local_session` column would also trip the Personal-authority provenance check,
 * which is meant to fire on authority changes, not attribution. And a label is
 * attribution the owner can lose without losing a measurement: a history rebuilt
 * from events.jsonl comes back unlabeled, which reads as null (unknown), never as
 * a wrong label. No row is deleted from `local_session`, so no cascade is needed.
 *
 * SQLite cannot widen a CHECK in place, so the query audit is rebuilt with the
 * same columns, rows, index, bounding trigger, and AUTOINCREMENT sequence, plus
 * the one new operation. The sequence is carried over so a pruned audit id is
 * never handed out again; histories that ran this step before the carry-over
 * existed kept only their highest retained id.
 */
export const LOCAL_SESSION_LAUNCHER_V8 = `
  CREATE TABLE local_session_launcher (
    session_id TEXT PRIMARY KEY CHECK (length(session_id) BETWEEN 1 AND 256),
    launcher TEXT NOT NULL CHECK (
      length(launcher) BETWEEN 1 AND 64
      AND launcher NOT GLOB '*[^a-z0-9._-]*'
      AND substr(launcher, 1, 1) NOT GLOB '[._-]'
    ),
    recorded_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
`;

export const LOCAL_QUERY_AUDIT_V8 = `
  CREATE TABLE local_integration_query_audit_v8 (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (
      operation IN (
        'period_summary', 'list_sessions', 'get_session_outcome', 'replay_lens',
        'resolve_session'
      )
    ),
    result TEXT NOT NULL CHECK (
      result IN ('ok', 'unavailable', 'refused', 'protocol_error', 'internal_error', 'oversized')
    ),
    http_status INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    returned_count INTEGER CHECK (returned_count IS NULL OR returned_count >= 0),
    response_bytes INTEGER CHECK (response_bytes IS NULL OR response_bytes >= 0),
    at TEXT NOT NULL
  ) STRICT;
  INSERT INTO local_integration_query_audit_v8 (
    audit_id, credential_id, operation, result, http_status,
    returned_count, response_bytes, at
  )
  SELECT audit_id, credential_id, operation, result, http_status,
         returned_count, response_bytes, at
    FROM local_integration_query_audit;
  INSERT INTO sqlite_sequence (name, seq)
  SELECT 'local_integration_query_audit_v8', 0
   WHERE NOT EXISTS (
     SELECT 1 FROM sqlite_sequence WHERE name = 'local_integration_query_audit_v8'
   );
  UPDATE sqlite_sequence
     SET seq = MAX(seq, COALESCE((
       SELECT seq FROM sqlite_sequence WHERE name = 'local_integration_query_audit'
     ), 0))
   WHERE name = 'local_integration_query_audit_v8';
  DROP TABLE local_integration_query_audit;
  ALTER TABLE local_integration_query_audit_v8
    RENAME TO local_integration_query_audit;

  CREATE INDEX idx_local_integration_query_audit_credential
    ON local_integration_query_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_query_audit_bound
  AFTER INSERT ON local_integration_query_audit
  BEGIN
    DELETE FROM local_integration_query_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_query_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_query_audit
     WHERE audit_id <= NEW.audit_id - 5000;
  END;
`;

export const UPGRADE_TO_V8 = `${LOCAL_QUERY_AUDIT_V8}\n${LOCAL_SESSION_LAUNCHER_V8}`;

/**
 * v8 -> v9: the provider usage-limit read and its own scope, `limits:read`.
 *
 * Three closed CHECKs gain one value each: the query audit's operation list
 * (`usage_limits`), and the scope column of the credential-scope table and of the
 * authorization audit (`limits:read`). The owner cell widens the same scope in D1
 * migration 0041. SQLite cannot widen a CHECK in place, so each table is rebuilt
 * with the same columns, rows, and indexes. No other table references these three
 * and no trigger elsewhere writes into them, so each rebuild is self-contained, and
 * the whole upgrade runs in one transaction.
 *
 * Two corrections ride the rebuild of the audit tables:
 *
 *   - AUTOINCREMENT carries over. Each new table's sqlite_sequence is raised to the
 *     old table's before the old one is dropped, so an id issued and then pruned is
 *     never issued again.
 *   - The global bound counts RETAINED rows. It was `audit_id <= NEW.audit_id -
 *     5000`, which counts inserts: one credential polling once a second issued
 *     5,000 ids in under an hour and erased every other credential's history, even
 *     though its own per-credential bound kept it to 500 rows. The bound now keeps
 *     the newest 5,000 rows, so erasing another credential's audit takes ten
 *     credentials each at their 500-row cap.
 *
 * It also adds `idx_local_event_quota_at`, a partial index on the quota rows alone,
 * so the usage-limit read walks newest-first through quota events instead of
 * through every event of the week. Built once over the existing history: 2.3 s on
 * a 598,397-row file, measured 2026-09-30.
 */
export const UPGRADE_TO_V9 = `
  CREATE TABLE local_integration_credential_scope_v9 (
    credential_id TEXT NOT NULL
      REFERENCES local_integration_credential(credential_id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (
      scope IN ('period:read', 'sessions:read', 'replay:read', 'limits:read')
    ),
    PRIMARY KEY (credential_id, scope)
  ) STRICT, WITHOUT ROWID;
  INSERT INTO local_integration_credential_scope_v9 (credential_id, scope)
  SELECT credential_id, scope FROM local_integration_credential_scope;
  DROP TABLE local_integration_credential_scope;
  ALTER TABLE local_integration_credential_scope_v9
    RENAME TO local_integration_credential_scope;

  CREATE TABLE local_integration_authorization_audit_v9 (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (
      action IN ('issued', 'revoked', 'authorized', 'denied', 'rate_limited')
    ),
    scope TEXT CHECK (
      scope IS NULL OR scope IN ('period:read', 'sessions:read', 'replay:read', 'limits:read')
    ),
    reason TEXT CHECK (
      reason IS NULL OR reason IN (
        'expired', 'revoked', 'audience', 'scope', 'rate_limited',
        'route_rate_limited'
      )
    ),
    at TEXT NOT NULL
  ) STRICT;
  INSERT INTO local_integration_authorization_audit_v9 (
    audit_id, credential_id, action, scope, reason, at
  )
  SELECT audit_id, credential_id, action, scope, reason, at
    FROM local_integration_authorization_audit;
  INSERT INTO sqlite_sequence (name, seq)
  SELECT 'local_integration_authorization_audit_v9', 0
   WHERE NOT EXISTS (
     SELECT 1 FROM sqlite_sequence WHERE name = 'local_integration_authorization_audit_v9'
   );
  UPDATE sqlite_sequence
     SET seq = MAX(seq, COALESCE((
       SELECT seq FROM sqlite_sequence WHERE name = 'local_integration_authorization_audit'
     ), 0))
   WHERE name = 'local_integration_authorization_audit_v9';
  DROP TABLE local_integration_authorization_audit;
  ALTER TABLE local_integration_authorization_audit_v9
    RENAME TO local_integration_authorization_audit;

  CREATE INDEX idx_local_integration_audit_credential
    ON local_integration_authorization_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_audit_bound
  AFTER INSERT ON local_integration_authorization_audit
  BEGIN
    DELETE FROM local_integration_authorization_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_authorization_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_authorization_audit
     WHERE audit_id IN (
       SELECT audit_id FROM local_integration_authorization_audit
        ORDER BY audit_id DESC
        LIMIT -1 OFFSET 5000
     );
  END;

  CREATE TABLE local_integration_query_audit_v9 (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (
      operation IN (
        'period_summary', 'list_sessions', 'get_session_outcome', 'replay_lens',
        'resolve_session', 'usage_limits'
      )
    ),
    result TEXT NOT NULL CHECK (
      result IN ('ok', 'unavailable', 'refused', 'protocol_error', 'internal_error', 'oversized')
    ),
    http_status INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    returned_count INTEGER CHECK (returned_count IS NULL OR returned_count >= 0),
    response_bytes INTEGER CHECK (response_bytes IS NULL OR response_bytes >= 0),
    at TEXT NOT NULL
  ) STRICT;
  INSERT INTO local_integration_query_audit_v9 (
    audit_id, credential_id, operation, result, http_status,
    returned_count, response_bytes, at
  )
  SELECT audit_id, credential_id, operation, result, http_status,
         returned_count, response_bytes, at
    FROM local_integration_query_audit;
  INSERT INTO sqlite_sequence (name, seq)
  SELECT 'local_integration_query_audit_v9', 0
   WHERE NOT EXISTS (
     SELECT 1 FROM sqlite_sequence WHERE name = 'local_integration_query_audit_v9'
   );
  UPDATE sqlite_sequence
     SET seq = MAX(seq, COALESCE((
       SELECT seq FROM sqlite_sequence WHERE name = 'local_integration_query_audit'
     ), 0))
   WHERE name = 'local_integration_query_audit_v9';
  DROP TABLE local_integration_query_audit;
  ALTER TABLE local_integration_query_audit_v9
    RENAME TO local_integration_query_audit;

  CREATE INDEX idx_local_integration_query_audit_credential
    ON local_integration_query_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_query_audit_bound
  AFTER INSERT ON local_integration_query_audit
  BEGIN
    DELETE FROM local_integration_query_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_query_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_query_audit
     WHERE audit_id IN (
       SELECT audit_id FROM local_integration_query_audit
        ORDER BY audit_id DESC
        LIMIT -1 OFFSET 5000
     );
  END;
`;

/**
 * v9 -> v10: the live session read and its own scope, `live:read`.
 *
 * The same three closed CHECKs v9 widened gain one value each: the query audit's
 * operation list (`live_sessions`), and the scope column of the credential-scope
 * table and of the authorization audit (`live:read`). The owner cell widens the
 * same scope in D1 migration 0043. Each table is rebuilt exactly as v9 rebuilt it,
 * with the same columns, rows, indexes, bounding triggers, and carried
 * AUTOINCREMENT sequence, and the whole upgrade runs in one transaction.
 */
export const UPGRADE_TO_V10 = `
  CREATE TABLE local_integration_credential_scope_v10 (
    credential_id TEXT NOT NULL
      REFERENCES local_integration_credential(credential_id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (
      scope IN (
        'period:read', 'sessions:read', 'replay:read', 'limits:read', 'live:read'
      )
    ),
    PRIMARY KEY (credential_id, scope)
  ) STRICT, WITHOUT ROWID;
  INSERT INTO local_integration_credential_scope_v10 (credential_id, scope)
  SELECT credential_id, scope FROM local_integration_credential_scope;
  DROP TABLE local_integration_credential_scope;
  ALTER TABLE local_integration_credential_scope_v10
    RENAME TO local_integration_credential_scope;

  CREATE TABLE local_integration_authorization_audit_v10 (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (
      action IN ('issued', 'revoked', 'authorized', 'denied', 'rate_limited')
    ),
    scope TEXT CHECK (
      scope IS NULL OR scope IN (
        'period:read', 'sessions:read', 'replay:read', 'limits:read', 'live:read'
      )
    ),
    reason TEXT CHECK (
      reason IS NULL OR reason IN (
        'expired', 'revoked', 'audience', 'scope', 'rate_limited',
        'route_rate_limited'
      )
    ),
    at TEXT NOT NULL
  ) STRICT;
  INSERT INTO local_integration_authorization_audit_v10 (
    audit_id, credential_id, action, scope, reason, at
  )
  SELECT audit_id, credential_id, action, scope, reason, at
    FROM local_integration_authorization_audit;
  INSERT INTO sqlite_sequence (name, seq)
  SELECT 'local_integration_authorization_audit_v10', 0
   WHERE NOT EXISTS (
     SELECT 1 FROM sqlite_sequence WHERE name = 'local_integration_authorization_audit_v10'
   );
  UPDATE sqlite_sequence
     SET seq = MAX(seq, COALESCE((
       SELECT seq FROM sqlite_sequence WHERE name = 'local_integration_authorization_audit'
     ), 0))
   WHERE name = 'local_integration_authorization_audit_v10';
  DROP TABLE local_integration_authorization_audit;
  ALTER TABLE local_integration_authorization_audit_v10
    RENAME TO local_integration_authorization_audit;

  CREATE INDEX idx_local_integration_audit_credential
    ON local_integration_authorization_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_audit_bound
  AFTER INSERT ON local_integration_authorization_audit
  BEGIN
    DELETE FROM local_integration_authorization_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_authorization_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_authorization_audit
     WHERE audit_id IN (
       SELECT audit_id FROM local_integration_authorization_audit
        ORDER BY audit_id DESC
        LIMIT -1 OFFSET 5000
     );
  END;

  CREATE TABLE local_integration_query_audit_v10 (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (
      operation IN (
        'period_summary', 'list_sessions', 'get_session_outcome', 'replay_lens',
        'resolve_session', 'usage_limits', 'live_sessions'
      )
    ),
    result TEXT NOT NULL CHECK (
      result IN ('ok', 'unavailable', 'refused', 'protocol_error', 'internal_error', 'oversized')
    ),
    http_status INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    returned_count INTEGER CHECK (returned_count IS NULL OR returned_count >= 0),
    response_bytes INTEGER CHECK (response_bytes IS NULL OR response_bytes >= 0),
    at TEXT NOT NULL
  ) STRICT;
  INSERT INTO local_integration_query_audit_v10 (
    audit_id, credential_id, operation, result, http_status,
    returned_count, response_bytes, at
  )
  SELECT audit_id, credential_id, operation, result, http_status,
         returned_count, response_bytes, at
    FROM local_integration_query_audit;
  INSERT INTO sqlite_sequence (name, seq)
  SELECT 'local_integration_query_audit_v10', 0
   WHERE NOT EXISTS (
     SELECT 1 FROM sqlite_sequence WHERE name = 'local_integration_query_audit_v10'
   );
  UPDATE sqlite_sequence
     SET seq = MAX(seq, COALESCE((
       SELECT seq FROM sqlite_sequence WHERE name = 'local_integration_query_audit'
     ), 0))
   WHERE name = 'local_integration_query_audit_v10';
  DROP TABLE local_integration_query_audit;
  ALTER TABLE local_integration_query_audit_v10
    RENAME TO local_integration_query_audit;

  CREATE INDEX idx_local_integration_query_audit_credential
    ON local_integration_query_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_query_audit_bound
  AFTER INSERT ON local_integration_query_audit
  BEGIN
    DELETE FROM local_integration_query_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_query_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_query_audit
     WHERE audit_id IN (
       SELECT audit_id FROM local_integration_query_audit
        ORDER BY audit_id DESC
        LIMIT -1 OFFSET 5000
     );
  END;
`;

/**
 * v10 -> v11: the projects read, its own scope `repos:read`, and where a session's
 * opt-in GitHub name lives.
 *
 * The same three closed CHECKs gain one value each, `repos:read` and the query
 * audit's `list_projects`, rebuilt exactly as v10 rebuilt them. The owner cell
 * widens the same scope in D1 migration 0044.
 *
 * `local_session_github_repository` holds the `owner/name` a session's latest
 * `session.start` carried under the default-OFF `githubRepository` capture opt-in.
 * It is a side table for the reason `local_session_launcher` is one: a new
 * `local_session` column would trip the Personal-authority provenance check, which
 * fires on authority changes, not on attribution. The name IS on the event, so a
 * history rebuilt from events.jsonl gets it back. `IF NOT EXISTS`, because every
 * older origin version reaches this step and none of them has the table.
 */
export const UPGRADE_TO_V11 = `
  CREATE TABLE local_integration_credential_scope_v11 (
    credential_id TEXT NOT NULL
      REFERENCES local_integration_credential(credential_id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (
      scope IN (
        'period:read', 'sessions:read', 'replay:read', 'limits:read', 'live:read',
        'repos:read'
      )
    ),
    PRIMARY KEY (credential_id, scope)
  ) STRICT, WITHOUT ROWID;
  INSERT INTO local_integration_credential_scope_v11 (credential_id, scope)
  SELECT credential_id, scope FROM local_integration_credential_scope;
  DROP TABLE local_integration_credential_scope;
  ALTER TABLE local_integration_credential_scope_v11
    RENAME TO local_integration_credential_scope;

  CREATE TABLE local_integration_authorization_audit_v11 (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (
      action IN ('issued', 'revoked', 'authorized', 'denied', 'rate_limited')
    ),
    scope TEXT CHECK (
      scope IS NULL OR scope IN (
        'period:read', 'sessions:read', 'replay:read', 'limits:read', 'live:read',
        'repos:read'
      )
    ),
    reason TEXT CHECK (
      reason IS NULL OR reason IN (
        'expired', 'revoked', 'audience', 'scope', 'rate_limited',
        'route_rate_limited'
      )
    ),
    at TEXT NOT NULL
  ) STRICT;
  INSERT INTO local_integration_authorization_audit_v11 (
    audit_id, credential_id, action, scope, reason, at
  )
  SELECT audit_id, credential_id, action, scope, reason, at
    FROM local_integration_authorization_audit;
  INSERT INTO sqlite_sequence (name, seq)
  SELECT 'local_integration_authorization_audit_v11', 0
   WHERE NOT EXISTS (
     SELECT 1 FROM sqlite_sequence WHERE name = 'local_integration_authorization_audit_v11'
   );
  UPDATE sqlite_sequence
     SET seq = MAX(seq, COALESCE((
       SELECT seq FROM sqlite_sequence WHERE name = 'local_integration_authorization_audit'
     ), 0))
   WHERE name = 'local_integration_authorization_audit_v11';
  DROP TABLE local_integration_authorization_audit;
  ALTER TABLE local_integration_authorization_audit_v11
    RENAME TO local_integration_authorization_audit;

  CREATE INDEX idx_local_integration_audit_credential
    ON local_integration_authorization_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_audit_bound
  AFTER INSERT ON local_integration_authorization_audit
  BEGIN
    DELETE FROM local_integration_authorization_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_authorization_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_authorization_audit
     WHERE audit_id IN (
       SELECT audit_id FROM local_integration_authorization_audit
        ORDER BY audit_id DESC
        LIMIT -1 OFFSET 5000
     );
  END;

  CREATE TABLE local_integration_query_audit_v11 (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (
      operation IN (
        'period_summary', 'list_sessions', 'get_session_outcome', 'replay_lens',
        'resolve_session', 'usage_limits', 'live_sessions', 'list_projects'
      )
    ),
    result TEXT NOT NULL CHECK (
      result IN ('ok', 'unavailable', 'refused', 'protocol_error', 'internal_error', 'oversized')
    ),
    http_status INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    returned_count INTEGER CHECK (returned_count IS NULL OR returned_count >= 0),
    response_bytes INTEGER CHECK (response_bytes IS NULL OR response_bytes >= 0),
    at TEXT NOT NULL
  ) STRICT;
  INSERT INTO local_integration_query_audit_v11 (
    audit_id, credential_id, operation, result, http_status,
    returned_count, response_bytes, at
  )
  SELECT audit_id, credential_id, operation, result, http_status,
         returned_count, response_bytes, at
    FROM local_integration_query_audit;
  INSERT INTO sqlite_sequence (name, seq)
  SELECT 'local_integration_query_audit_v11', 0
   WHERE NOT EXISTS (
     SELECT 1 FROM sqlite_sequence WHERE name = 'local_integration_query_audit_v11'
   );
  UPDATE sqlite_sequence
     SET seq = MAX(seq, COALESCE((
       SELECT seq FROM sqlite_sequence WHERE name = 'local_integration_query_audit'
     ), 0))
   WHERE name = 'local_integration_query_audit_v11';
  DROP TABLE local_integration_query_audit;
  ALTER TABLE local_integration_query_audit_v11
    RENAME TO local_integration_query_audit;

  CREATE INDEX idx_local_integration_query_audit_credential
    ON local_integration_query_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_query_audit_bound
  AFTER INSERT ON local_integration_query_audit
  BEGIN
    DELETE FROM local_integration_query_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_query_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_query_audit
     WHERE audit_id IN (
       SELECT audit_id FROM local_integration_query_audit
        ORDER BY audit_id DESC
        LIMIT -1 OFFSET 5000
     );
  END;

  CREATE TABLE IF NOT EXISTS local_session_github_repository (
    session_id TEXT PRIMARY KEY CHECK (length(session_id) BETWEEN 1 AND 256),
    github_repository TEXT NOT NULL CHECK (
      length(github_repository) BETWEEN 3 AND 140
      AND github_repository NOT GLOB '*[^a-z0-9._/-]*'
      AND github_repository GLOB '?*/?*'
    ),
    recorded_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
`;

/**
 * v11 -> v12: how each session's last reported turn ended.
 *
 * `local_session_turn` holds the outcome and time of the newest `session.turn` a
 * session reported (Claude Code's Stop and StopFailure). It is a side table for the
 * reason the launcher and GitHub-name tables are: a `local_session` column would trip
 * the Personal-authority provenance check. The outcome IS on the event, so a history
 * rebuilt from events.jsonl gets it back. `IF NOT EXISTS`, because every older origin
 * version reaches this step and none of them has the table.
 */
export const UPGRADE_TO_V12 = `
  CREATE TABLE IF NOT EXISTS local_session_turn (
    session_id TEXT PRIMARY KEY CHECK (length(session_id) BETWEEN 1 AND 256),
    outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'failed')),
    ended_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
`;

/**
 * v12 -> v13: when each session's newest prompt was submitted.
 *
 * `local_session_prompt` holds the time of the newest `session.prompt` a session
 * reported (Claude Code's UserPromptSubmit, a Codex user message). The event is an
 * envelope, so a time is all there is to keep. A side table for the reason the turn
 * table is one: a `local_session` column would trip the Personal-authority provenance
 * check. The time IS on the event, so a history rebuilt from events.jsonl gets it
 * back. `IF NOT EXISTS`, because every older origin version reaches this step.
 */
export const UPGRADE_TO_V13 = `
  CREATE TABLE IF NOT EXISTS local_session_prompt (
    session_id TEXT PRIMARY KEY CHECK (length(session_id) BETWEEN 1 AND 256),
    prompted_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
`;

/**
 * v13 -> v14: session-to-PID bindings, per-session full-machine start facts, and
 * rolling hourly machine-load state.
 *
 * Kept in side tables rather than `local_session` columns so the Personal-authority
 * provenance check (`assertLocalIntegrationPersonalAuthority`) remains untouched.
 */
export const UPGRADE_TO_V14 = `
  CREATE TABLE IF NOT EXISTS local_session_pid (
    session_id TEXT PRIMARY KEY CHECK (length(session_id) BETWEEN 1 AND 256),
    pid INTEGER NOT NULL CHECK (pid > 1),
    process_started_at_ms INTEGER NOT NULL CHECK (process_started_at_ms >= 0),
    source TEXT NOT NULL CHECK (source IN ('hook', 'rollout-fd', 'proc-cwd')),
    recorded_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS local_session_machine_start (
    session_id TEXT PRIMARY KEY CHECK (length(session_id) BETWEEN 1 AND 256),
    started_into_full_machine INTEGER NOT NULL CHECK (started_into_full_machine IN (0, 1)),
    recorded_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS local_machine_hour_state (
    bucket TEXT PRIMARY KEY CHECK (length(bucket) = 13),
    state_json TEXT NOT NULL CHECK (json_valid(state_json)),
    dirty INTEGER NOT NULL DEFAULT 1 CHECK (dirty IN (0, 1)),
    updated_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
`;

/** v9's partial index. Separate because not every origin version has `local_event`. */
export const LOCAL_EVENT_QUOTA_INDEX_V9 = `
  CREATE INDEX IF NOT EXISTS idx_local_event_quota_at
    ON local_event (at) WHERE kind = 'agent.quota';
`;

export const LOCAL_EVENT_MACHINE_INDEX_V14 = `
  CREATE INDEX IF NOT EXISTS idx_local_event_machine_at
    ON local_event (at) WHERE kind IN ('machine.load', 'machine.command');
`;

/**
 * v14 -> v15: widen `local_integration_query_audit.operation` CHECK to include
 * the three agent-native workflow MCP/HTTP operations (`preflight`, `verify_run`,
 * `repo_scoreboard`, ADR 010) and add a partial index for `session.integrity`.
 */
export const UPGRADE_TO_V15 = `
  DROP TRIGGER IF EXISTS local_integration_query_audit_bound;
  DROP INDEX IF EXISTS idx_local_integration_query_audit_credential;

  CREATE TABLE local_integration_query_audit_v15 (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (
      operation IN (
        'period_summary', 'list_sessions', 'get_session_outcome', 'replay_lens',
        'resolve_session', 'usage_limits', 'live_sessions', 'list_projects',
        'preflight', 'verify_run', 'repo_scoreboard'
      )
    ),
    result TEXT NOT NULL CHECK (
      result IN ('ok', 'unavailable', 'refused', 'protocol_error', 'internal_error', 'oversized')
    ),
    http_status INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    returned_count INTEGER CHECK (returned_count IS NULL OR returned_count >= 0),
    response_bytes INTEGER CHECK (response_bytes IS NULL OR response_bytes >= 0),
    at TEXT NOT NULL
  ) STRICT;
  INSERT INTO local_integration_query_audit_v15 (
    audit_id, credential_id, operation, result, http_status,
    returned_count, response_bytes, at
  )
  SELECT audit_id, credential_id, operation, result, http_status,
         returned_count, response_bytes, at
    FROM local_integration_query_audit;
  INSERT INTO sqlite_sequence (name, seq)
  SELECT 'local_integration_query_audit_v15', 0
   WHERE NOT EXISTS (
     SELECT 1 FROM sqlite_sequence WHERE name = 'local_integration_query_audit_v15'
   );
  UPDATE sqlite_sequence
     SET seq = MAX(seq, COALESCE((
       SELECT seq FROM sqlite_sequence WHERE name = 'local_integration_query_audit'
     ), 0))
   WHERE name = 'local_integration_query_audit_v15';
  DROP TABLE local_integration_query_audit;
  ALTER TABLE local_integration_query_audit_v15
    RENAME TO local_integration_query_audit;

  CREATE INDEX idx_local_integration_query_audit_credential
    ON local_integration_query_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_query_audit_bound
  AFTER INSERT ON local_integration_query_audit
  BEGIN
    DELETE FROM local_integration_query_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_query_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_query_audit
     WHERE audit_id IN (
       SELECT audit_id FROM local_integration_query_audit
        ORDER BY audit_id DESC
        LIMIT -1 OFFSET 5000
     );
  END;
`;

/**
 * v15 -> v16: the machine footprint and resource scopes, and the audit
 * operations of their reads (ADR 011).
 *
 * `footprint:read` and `resources:read` are local-only: the owner cell never
 * issues them, so no D1 migration pairs with this step. The credential-scope
 * table and the authorization audit's scope column each gain the two; the query
 * audit's operation column gains the five reads. Each table is rebuilt as v11
 * and v15 rebuilt it. The triggers and indexes go first and come back after the
 * renames, because SQLite refuses a RENAME while any trigger names a table that
 * is missing, and the audits' AUTOINCREMENT sequences carry over so no audit id
 * is ever reused.
 */
export const UPGRADE_TO_V16 = `
  DROP TRIGGER IF EXISTS local_integration_audit_bound;
  DROP INDEX IF EXISTS idx_local_integration_audit_credential;
  DROP TRIGGER IF EXISTS local_integration_query_audit_bound;
  DROP INDEX IF EXISTS idx_local_integration_query_audit_credential;

  CREATE TABLE local_integration_credential_scope_v16 (
    credential_id TEXT NOT NULL
      REFERENCES local_integration_credential(credential_id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (
      scope IN (
        'period:read', 'sessions:read', 'replay:read', 'limits:read', 'live:read',
        'repos:read', 'footprint:read', 'resources:read'
      )
    ),
    PRIMARY KEY (credential_id, scope)
  ) STRICT, WITHOUT ROWID;
  INSERT INTO local_integration_credential_scope_v16 (credential_id, scope)
  SELECT credential_id, scope FROM local_integration_credential_scope;
  DROP TABLE local_integration_credential_scope;
  ALTER TABLE local_integration_credential_scope_v16
    RENAME TO local_integration_credential_scope;

  CREATE TABLE local_integration_authorization_audit_v16 (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (
      action IN ('issued', 'revoked', 'authorized', 'denied', 'rate_limited')
    ),
    scope TEXT CHECK (
      scope IS NULL OR scope IN (
        'period:read', 'sessions:read', 'replay:read', 'limits:read', 'live:read',
        'repos:read', 'footprint:read', 'resources:read'
      )
    ),
    reason TEXT CHECK (
      reason IS NULL OR reason IN (
        'expired', 'revoked', 'audience', 'scope', 'rate_limited',
        'route_rate_limited'
      )
    ),
    at TEXT NOT NULL
  ) STRICT;
  INSERT INTO local_integration_authorization_audit_v16 (
    audit_id, credential_id, action, scope, reason, at
  )
  SELECT audit_id, credential_id, action, scope, reason, at
    FROM local_integration_authorization_audit;
  INSERT INTO sqlite_sequence (name, seq)
  SELECT 'local_integration_authorization_audit_v16', 0
   WHERE NOT EXISTS (
     SELECT 1 FROM sqlite_sequence WHERE name = 'local_integration_authorization_audit_v16'
   );
  UPDATE sqlite_sequence
     SET seq = MAX(seq, COALESCE((
       SELECT seq FROM sqlite_sequence WHERE name = 'local_integration_authorization_audit'
     ), 0))
   WHERE name = 'local_integration_authorization_audit_v16';
  DROP TABLE local_integration_authorization_audit;
  ALTER TABLE local_integration_authorization_audit_v16
    RENAME TO local_integration_authorization_audit;

  CREATE TABLE local_integration_query_audit_v16 (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    credential_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (
      operation IN (
        'period_summary', 'list_sessions', 'get_session_outcome', 'replay_lens',
        'resolve_session', 'usage_limits', 'live_sessions', 'list_projects',
        'preflight', 'verify_run', 'repo_scoreboard',
        'capacity_check', 'machine_footprint', 'list_resources',
        'session_footprint', 'leak_report'
      )
    ),
    result TEXT NOT NULL CHECK (
      result IN ('ok', 'unavailable', 'refused', 'protocol_error', 'internal_error', 'oversized')
    ),
    http_status INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    returned_count INTEGER CHECK (returned_count IS NULL OR returned_count >= 0),
    response_bytes INTEGER CHECK (response_bytes IS NULL OR response_bytes >= 0),
    at TEXT NOT NULL
  ) STRICT;
  INSERT INTO local_integration_query_audit_v16 (
    audit_id, credential_id, operation, result, http_status,
    returned_count, response_bytes, at
  )
  SELECT audit_id, credential_id, operation, result, http_status,
         returned_count, response_bytes, at
    FROM local_integration_query_audit;
  INSERT INTO sqlite_sequence (name, seq)
  SELECT 'local_integration_query_audit_v16', 0
   WHERE NOT EXISTS (
     SELECT 1 FROM sqlite_sequence WHERE name = 'local_integration_query_audit_v16'
   );
  UPDATE sqlite_sequence
     SET seq = MAX(seq, COALESCE((
       SELECT seq FROM sqlite_sequence WHERE name = 'local_integration_query_audit'
     ), 0))
   WHERE name = 'local_integration_query_audit_v16';
  DROP TABLE local_integration_query_audit;
  ALTER TABLE local_integration_query_audit_v16
    RENAME TO local_integration_query_audit;

  CREATE INDEX idx_local_integration_audit_credential
    ON local_integration_authorization_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_audit_bound
  AFTER INSERT ON local_integration_authorization_audit
  BEGIN
    DELETE FROM local_integration_authorization_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_authorization_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_authorization_audit
     WHERE audit_id IN (
       SELECT audit_id FROM local_integration_authorization_audit
        ORDER BY audit_id DESC
        LIMIT -1 OFFSET 5000
     );
  END;

  CREATE INDEX idx_local_integration_query_audit_credential
    ON local_integration_query_audit (credential_id, at DESC);

  CREATE TRIGGER local_integration_query_audit_bound
  AFTER INSERT ON local_integration_query_audit
  BEGIN
    DELETE FROM local_integration_query_audit
     WHERE credential_id = NEW.credential_id
       AND audit_id NOT IN (
         SELECT audit_id FROM local_integration_query_audit
          WHERE credential_id = NEW.credential_id
          ORDER BY audit_id DESC
          LIMIT 500
       );
    DELETE FROM local_integration_query_audit
     WHERE audit_id IN (
       SELECT audit_id FROM local_integration_query_audit
        ORDER BY audit_id DESC
        LIMIT -1 OFFSET 5000
     );
  END;
`;

export const LOCAL_EVENT_INTEGRITY_INDEX_V15 = `
  CREATE INDEX IF NOT EXISTS idx_local_event_integrity_at
    ON local_event (at) WHERE kind = 'session.integrity';
`;

/**
 * v16 -> v17: covering and sparse partial indexes for 10x-scale read paths
 * (500k+ events, 10k+ sessions). Each index is strictly additive (no table
 * column changes, so Personal-authority provenance checks remain untouched)
 * and was chosen only where measured speedup on the 500k+/10k+ benchmark
 * exceeded 2x without regressing any active-session or specialized index plan.
 */
export const LOCAL_EVENT_SCALE_INDEXES_V17 = `
  CREATE INDEX IF NOT EXISTS idx_local_event_tokens_at
    ON local_event (at, local_seq) WHERE kind = 'session.tokens';
  CREATE INDEX IF NOT EXISTS idx_local_event_start_at
    ON local_event (at, local_seq) WHERE kind = 'session.start';
  CREATE INDEX IF NOT EXISTS idx_local_event_survival_at
    ON local_event (at, local_seq) WHERE kind = 'session.linesurvival';
  CREATE INDEX IF NOT EXISTS idx_local_event_machine_load_at
    ON local_event (at, local_seq) WHERE kind = 'machine.load';
  CREATE INDEX IF NOT EXISTS idx_local_event_session_start_seq
    ON local_event (session_id, local_seq) WHERE kind = 'session.start';
  CREATE INDEX IF NOT EXISTS idx_local_event_session_tokens_at
    ON local_event (session_id, at, local_seq) WHERE kind = 'session.tokens';
`;

export const LOCAL_SESSION_SCALE_INDEXES_V17 = `
  CREATE INDEX IF NOT EXISTS idx_local_session_repo_recent
    ON local_session (repo_id, last_event_at DESC, session_id);
  -- Partial predicate matches DISPLAYABLE_SESSION_SQL verbatim so SQLite
  -- avoids re-evaluating NOT GLOB per row on hot displayable session reads.
  CREATE INDEX IF NOT EXISTS idx_local_session_displayable_activity
    ON local_session (last_event_at DESC, session_id, repo_id, ended_at)
    WHERE length(repo_id) = 64 AND repo_id NOT GLOB '*[^0-9a-f]*';
  CREATE INDEX IF NOT EXISTS idx_local_session_displayable_agent
    ON local_session (agent, started_at, repo_id)
    WHERE length(repo_id) = 64 AND repo_id NOT GLOB '*[^0-9a-f]*';
  CREATE INDEX IF NOT EXISTS idx_local_session_measured_at
    ON local_session (last_event_at DESC, session_id, tool_call_count)
    WHERE tool_call_count > 0;
`;

export const UPGRADE_TO_V17 = `
  CREATE INDEX IF NOT EXISTS idx_local_session_pid_pid
    ON local_session_pid (pid, process_started_at_ms);
`;

/**
 * v17 -> v18: per-session opaque salted account attribution (`local_session_account`).
 *
 * Stored as a side table (same pattern as `local_session_github_repository`) so
 * `local_session` columns stay unchanged for Personal-authority provenance checks.
 * Holds ONLY the opaque salted `acct_<32 hex>` id, never credentials, labels, or paths.
 */
export const UPGRADE_TO_V18 = `
  CREATE TABLE IF NOT EXISTS local_session_account (
    session_id TEXT PRIMARY KEY CHECK (length(session_id) BETWEEN 1 AND 256),
    account_ref TEXT NOT NULL CHECK (
      length(account_ref) = 37
      AND substr(account_ref, 1, 5) = 'acct_'
      AND substr(account_ref, 6) NOT GLOB '*[^0-9a-f]*'
    ),
    recorded_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_local_session_account_ref
    ON local_session_account (account_ref, session_id);
`;

/**
 * v18 -> v19: additive read-path scale indexes for desktop multi-repo 7d/30d/90d
 * projections, per-session lineage walks, and account-hour joins. Strictly
 * additive (zero column changes) and safe across all origin schema versions.
 *
 * `idx_local_event_session_kind_at` is intentionally a sparse partial index over
 * per-session lifecycle/outcome kinds only, keeping disk footprint tiny and
 * never shadowing `idx_local_event_session_tokens_at`, `idx_local_event_session_start_seq`,
 * or `idx_local_event_session_seq`.
 */
export const LOCAL_EVENT_SCALE_INDEXES_V19 = `
  CREATE INDEX IF NOT EXISTS idx_local_event_session_kind_at
    ON local_event (session_id, kind, at, local_seq)
    WHERE kind IN ('session.delta', 'session.end', 'session.integrity', 'session.linesurvival');
`;

export const LOCAL_SESSION_SCALE_INDEXES_V19 = `
  CREATE INDEX IF NOT EXISTS idx_local_session_parent
    ON local_session (parent_session_id, started_at, session_id)
    WHERE parent_session_id IS NOT NULL;
`;

export const LOCAL_HOUR_SCALE_INDEXES_V19 = `
  CREATE INDEX IF NOT EXISTS idx_local_hour_session_bucket
    ON local_hour (session_id, bucket);
`;

export const LOCAL_INTEGRATION_EPOCH_TRIGGERS = `
  CREATE TRIGGER local_integration_epoch_insert
  AFTER INSERT ON local_session
  BEGIN
    UPDATE local_integration_projection_epoch SET value = value + 1 WHERE singleton = 1;
  END;

  CREATE TRIGGER local_integration_epoch_update
  AFTER UPDATE ON local_session
  BEGIN
    UPDATE local_integration_projection_epoch SET value = value + 1 WHERE singleton = 1;
  END;

  CREATE TRIGGER local_integration_epoch_delete
  AFTER DELETE ON local_session
  BEGIN
    UPDATE local_integration_projection_epoch SET value = value + 1 WHERE singleton = 1;
  END;
`;

export function ensureSessionLineageColumns(database: DatabaseSync): void {
  const present = database
    .prepare(
      `SELECT 1 FROM sqlite_master
        WHERE type = 'table' AND name = 'local_session'`,
    )
    .get();
  if (present === undefined) return;
  const columns = new Set(
    database
      .prepare("PRAGMA table_info(local_session)")
      .all()
      .map((row) => String((row as { name?: unknown }).name)),
  );
  if (!columns.has("parent_session_id")) {
    database.exec("ALTER TABLE local_session ADD COLUMN parent_session_id TEXT");
  }
  if (!columns.has("root_session_id")) {
    database.exec("ALTER TABLE local_session ADD COLUMN root_session_id TEXT");
  }
  if (!columns.has("depth")) {
    database.exec(
      "ALTER TABLE local_session ADD COLUMN depth INTEGER NOT NULL DEFAULT 0",
    );
  }
}

