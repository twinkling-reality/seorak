/**
 * SQLite database initialization, schema versioning, and connection opening
 * for `history.sqlite`.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "../sqlite.ts";
import { localHistoryDatabasePath } from "../paths.ts";
import { isMissing } from "../fs-utils.ts";
import { applyWalJournal, restoreWalFileModes } from "../sqlite-journal.ts";
import {
  ensureSessionLineageColumns,
  LOCAL_EVENT_INTEGRITY_INDEX_V15,
  LOCAL_EVENT_MACHINE_INDEX_V14,
  LOCAL_EVENT_QUOTA_INDEX_V9,
  LOCAL_EVENT_SCALE_INDEXES_V17,
  LOCAL_EVENT_SCALE_INDEXES_V19,
  LOCAL_HOUR_SCALE_INDEXES_V19,
  LOCAL_IMPORT_STATE_V6,
  LOCAL_INTEGRATION_EPOCH_TRIGGERS,
  LOCAL_QUERY_AUDIT_V8,
  LOCAL_SESSION_LAUNCHER_V8,
  LOCAL_SESSION_SCALE_INDEXES_V17,
  LOCAL_SESSION_SCALE_INDEXES_V19,
  UPGRADE_TO_V10,
  UPGRADE_TO_V11,
  UPGRADE_TO_V12,
  UPGRADE_TO_V13,
  UPGRADE_TO_V14,
  UPGRADE_TO_V15,
  UPGRADE_TO_V16,
  UPGRADE_TO_V17,
  UPGRADE_TO_V18,
  UPGRADE_TO_V2,
  UPGRADE_TO_V3,
  UPGRADE_TO_V4,
  UPGRADE_TO_V5,
  UPGRADE_TO_V7,
  UPGRADE_TO_V8,
  UPGRADE_TO_V9,
  upgradeImportStateToV6,
} from "./migrations.ts";
import {
  LOCAL_HISTORY_SCHEMA_VERSION,
  SQLITE_BUSY_TIMEOUT_MS,
  transaction,
} from "./types.ts";


/**
 * An installed release refuses a history whose version it does not know, and
 * its hooks then store nothing. So only what replaces that release may upgrade
 * the file: setup, the daemon, and the hooks. Every other command runs inside
 * `withoutHistoryUpgrade`.
 */
let upgradeAllowed = true;

export class LocalHistoryOutdatedError extends Error {
  constructor(version: number) {
    super(
      `the local history is still at version ${version}, and only \`seorak setup\` upgrades it to ${LOCAL_HISTORY_SCHEMA_VERSION}`,
    );
    this.name = "LocalHistoryOutdatedError";
  }
}

export async function withoutHistoryUpgrade<T>(command: () => Promise<T>): Promise<T> {
  const before = upgradeAllowed;
  upgradeAllowed = false;
  try {
    return await command();
  } finally {
    upgradeAllowed = before;
  }
}

/** Whether this thread may upgrade. A thread it starts has to be told (`forbidHistoryUpgrade`). */
export const historyUpgradeAllowed = (): boolean => upgradeAllowed;

/** For the whole life of this thread. */
export function forbidHistoryUpgrade(): void {
  upgradeAllowed = false;
}

let creationAllowed = true;

/**
 * For a command that only reads. Where there is no history file it reads an empty history
 * in memory, so it makes neither the file nor a state folder that a purge took away.
 */
export async function withoutNewHistory<T>(command: () => Promise<T>): Promise<T> {
  const before = creationAllowed;
  creationAllowed = false;
  try {
    return await command();
  } finally {
    creationAllowed = before;
  }
}

/** What `read` finds in the history file, which it neither creates nor changes. Null when it cannot be read. */
function readHistoryFile<T>(directory: string | undefined, read: (database: DatabaseSync) => T): T | null {
  try {
    // `readOnly` is a runtime option the bundled Node typings predate (as in resources/store.ts).
    const database = new DatabaseSync(localHistoryDatabasePath(directory), {
      readOnly: true,
    } as unknown as ConstructorParameters<typeof DatabaseSync>[1]);
    try {
      database.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
      return read(database);
    } finally {
      database.close();
    }
  } catch {
    return null;
  }
}

const schemaVersionOf = (database: DatabaseSync): number =>
  Number(
    (database.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined)
      ?.user_version,
  );

/**
 * Whether SQLite keeps this build's history without a write-ahead log, although
 * every open asks for one. It refuses where the folder's file system has no
 * shared memory, as network volumes do, and a long read then locks hooks out.
 */
export function localHistoryLacksWal(directory?: string): boolean {
  return (
    readHistoryFile(directory, (database) => {
      const row = database.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown };
      return (
        schemaVersionOf(database) === LOCAL_HISTORY_SCHEMA_VERSION && row.journal_mode !== "wal"
      );
    }) ?? false
  );
}

/** The words of `seorak status`, the daemon and every command that opens such a history. */
export const NEWER_HISTORY =
  "this history is from a newer Seorak, and this version cannot read or add to it. Install the newest version and run its setup.";

export class LocalHistoryNewerError extends Error {
  constructor() {
    super(NEWER_HISTORY);
    this.name = "LocalHistoryNewerError";
  }
}

const unsupportedHistory = (version: number): Error =>
  version > LOCAL_HISTORY_SCHEMA_VERSION
    ? new LocalHistoryNewerError()
    : new Error(`unsupported local history database version ${String(version)}`);

/**
 * How the history file relates to this build, without changing it: `absent`
 * also for a file that holds no schema yet, `unknown` for one that cannot be
 * read, which the command that needs it reports in its own words.
 */
export function localHistoryState(
  directory?: string,
): "absent" | "outdated" | "current" | "newer" | "unknown" {
  if (!existsSync(localHistoryDatabasePath(directory))) return "absent";
  const version = readHistoryFile(directory, schemaVersionOf);
  if (version === null) return "unknown";
  if (version === 0) return "absent";
  if (version === LOCAL_HISTORY_SCHEMA_VERSION) return "current";
  return version < LOCAL_HISTORY_SCHEMA_VERSION ? "outdated" : "newer";
}

const verifiedLineagePaths = new Map<string, string>();

function inodeStamp(path: string): string | null {
  try {
    const stat = lstatSync(path);
    return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
  } catch {
    return null;
  }
}

export function ensureSchema(database: DatabaseSync, dbPath?: string): void {
  const version = Number(
    (
      database.prepare("PRAGMA user_version").get() as
        { user_version?: unknown } | undefined
    )?.user_version,
  );
  if (version === LOCAL_HISTORY_SCHEMA_VERSION) {
    const stamp = dbPath !== undefined ? inodeStamp(dbPath) : null;
    if (dbPath === undefined || stamp === null || verifiedLineagePaths.get(dbPath) !== stamp) {
      ensureSessionLineageColumns(database);
      if (dbPath !== undefined && stamp !== null) {
        if (verifiedLineagePaths.size > 64) verifiedLineagePaths.clear();
        verifiedLineagePaths.set(dbPath, stamp);
      }
    }
    return;
  }
  // Every version below the current one is an origin. When v15 arrived, v14
  // was left off a hand-written list of origins, so a history a v14 collector
  // had written had no upgrade path and failed every daemon start with
  // "unsupported version 14". A range cannot leave one out;
  // test/local-history-upgrade.test.ts upgrades a fixture of each.
  if (
    Number.isSafeInteger(version) &&
    version >= 1 &&
    version < LOCAL_HISTORY_SCHEMA_VERSION
  ) {
    if (!upgradeAllowed) throw new LocalHistoryOutdatedError(version);
    transaction(database, () => {
      // Any opener may be the first after an update: the daemon, a hook, a
      // capacity read. One that lost the race for this lock read the version
      // before it waited, so read it again now that the lock is held, and do
      // not run steps another opener has already run.
      const lockedVersion = Number(
        (
          database.prepare("PRAGMA user_version").get() as
            { user_version?: unknown } | undefined
        )?.user_version,
      );
      if (lockedVersion === LOCAL_HISTORY_SCHEMA_VERSION) return;
      if (lockedVersion !== version) {
        throw new Error(
          `local history database changed from version ${String(version)} to ${String(lockedVersion)} during its upgrade`,
        );
      }
      database.exec(`
        ${version === 1 ? UPGRADE_TO_V2 : ""}
        ${version === 1 || version === 2 ? UPGRADE_TO_V3 : ""}
        ${version === 1 || version === 2 || version === 3 ? UPGRADE_TO_V4 : ""}
        ${version >= 5 ? "" : UPGRADE_TO_V5}
      `);
      if (version < 6) upgradeImportStateToV6(database);
      // Two separate questions, previously one. `local_session` is created only
      // by the fresh v0 path, so a database that started at v1 may not have it
      // at all, and anything hanging off it has to check.
      const hasSessions =
        database
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'local_session'",
          )
          .get() !== undefined;
      // The triggers ship WITH v5, so a database already at v5 or later has them
      // and re-creating one is an error rather than a no-op. Only a database
      // coming from below v5 needs them.
      if (hasSessions && version < 5) {
        database.exec(LOCAL_INTEGRATION_EPOCH_TRIGGERS);
      }
      // v7's index, by contrast, is wanted at every origin version that has the
      // table, including v5 and v6 which are exactly the ones that lack it.
      if (hasSessions) database.exec(UPGRADE_TO_V7);
      if (hasSessions) ensureSessionLineageColumns(database);
      if (hasSessions) database.exec(LOCAL_SESSION_SCALE_INDEXES_V17);
      if (hasSessions) database.exec(LOCAL_SESSION_SCALE_INDEXES_V19);
      // Every origin version has the v5 query audit by now (created just above
      // when it was missing), so v8's rebuild and new table apply to all of them.
      if (version < 8) database.exec(UPGRADE_TO_V8);
      if (version < 9) database.exec(UPGRADE_TO_V9);
      if (version < 10) database.exec(UPGRADE_TO_V10);
      if (version < 11) database.exec(UPGRADE_TO_V11);
      if (version < 12) database.exec(UPGRADE_TO_V12);
      if (version < 13) database.exec(UPGRADE_TO_V13);
      if (version < 14) database.exec(UPGRADE_TO_V14);
      if (version < 15) database.exec(UPGRADE_TO_V15);
      if (version < 16) database.exec(UPGRADE_TO_V16);
      database.exec(UPGRADE_TO_V17);
      database.exec(UPGRADE_TO_V18);
      const hasEvents =
        database
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'local_event'",
          )
          .get() !== undefined;
      if (hasEvents) {
        database.exec(LOCAL_EVENT_QUOTA_INDEX_V9);
        database.exec(LOCAL_EVENT_MACHINE_INDEX_V14);
        database.exec(LOCAL_EVENT_INTEGRITY_INDEX_V15);
        database.exec(LOCAL_EVENT_SCALE_INDEXES_V17);
        database.exec(LOCAL_EVENT_SCALE_INDEXES_V19);
      }
      const hasHours =
        database
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'local_hour'",
          )
          .get() !== undefined;
      if (hasHours) {
        database.exec(LOCAL_HOUR_SCALE_INDEXES_V19);
      }
      database.exec(`PRAGMA user_version = ${LOCAL_HISTORY_SCHEMA_VERSION}`);
    });
    return;
  }
  if (version !== 0) {
    throw unsupportedHistory(version);
  }
  transaction(database, () => {
    const lockedVersion = Number(
      (
        database.prepare("PRAGMA user_version").get() as
          { user_version?: unknown } | undefined
      )?.user_version,
    );
    if (lockedVersion === LOCAL_HISTORY_SCHEMA_VERSION) return;
    if (lockedVersion !== 0) {
      throw unsupportedHistory(lockedVersion);
    }
    const tables = database
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all();
    if (tables.length > 0) {
      throw new Error("local history database has an unversioned schema");
    }
    database.exec(`
      CREATE TABLE local_event (
        local_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        at TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        captured_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_local_event_session_seq
        ON local_event (session_id, local_seq);
      CREATE INDEX idx_local_event_at
        ON local_event (at, local_seq);

      CREATE TABLE local_session (
        session_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        started_at TEXT NOT NULL,
        last_event_at TEXT NOT NULL,
        ended_at TEXT,
        repo_id TEXT NOT NULL,
        repo_label TEXT NOT NULL,
        agent TEXT NOT NULL,
        awaiting_input INTEGER NOT NULL CHECK (awaiting_input IN (0, 1)),
        event_count INTEGER NOT NULL CHECK (event_count >= 0),
        tool_call_count INTEGER NOT NULL CHECK (tool_call_count >= 0),
        errored_tool_call_count INTEGER NOT NULL CHECK (errored_tool_call_count >= 0),
        prompt_count INTEGER NOT NULL CHECK (prompt_count >= 0),
        input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
        output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
        cache_read_tokens INTEGER NOT NULL CHECK (cache_read_tokens >= 0),
        cache_write_tokens INTEGER NOT NULL CHECK (cache_write_tokens >= 0),
        cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
        cost_known INTEGER NOT NULL CHECK (cost_known IN (0, 1)),
        dirty INTEGER NOT NULL CHECK (dirty IN (0, 1)),
        next_sync_at_ms INTEGER NOT NULL CHECK (next_sync_at_ms >= 0),
        synced_revision INTEGER NOT NULL DEFAULT 0 CHECK (synced_revision >= 0),
        archive_digest TEXT,
        archive_synced INTEGER NOT NULL DEFAULT 0 CHECK (archive_synced IN (0, 1)),
        parent_session_id TEXT,
        root_session_id TEXT,
        depth INTEGER NOT NULL DEFAULT 0
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX idx_local_session_sync_due
        ON local_session (dirty, next_sync_at_ms, session_id);
      -- See UPGRADE_TO_V7 for why this shape and why it is not partial.
      CREATE INDEX idx_local_session_recent
        ON local_session (last_event_at DESC, session_id);

      CREATE TABLE local_hour (
        bucket TEXT NOT NULL,
        session_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        agent TEXT NOT NULL,
        event_count INTEGER NOT NULL CHECK (event_count >= 0),
        tool_call_count INTEGER NOT NULL CHECK (tool_call_count >= 0),
        errored_tool_call_count INTEGER NOT NULL CHECK (errored_tool_call_count >= 0),
        prompt_count INTEGER NOT NULL CHECK (prompt_count >= 0),
        input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
        output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
        cache_read_tokens INTEGER NOT NULL CHECK (cache_read_tokens >= 0),
        cache_write_tokens INTEGER NOT NULL CHECK (cache_write_tokens >= 0),
        cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
        cost_known INTEGER NOT NULL CHECK (cost_known IN (0, 1)),
        dirty INTEGER NOT NULL CHECK (dirty IN (0, 1)),
        synced_revision INTEGER NOT NULL DEFAULT 0 CHECK (synced_revision >= 0),
        PRIMARY KEY (bucket, session_id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX idx_local_hour_dirty
        ON local_hour (dirty, bucket, session_id);

      CREATE TABLE local_transition (
        event_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        at TEXT NOT NULL,
        transition TEXT NOT NULL CHECK (
          transition IN ('started', 'needs-you', 'resumed', 'completed')
        ),
        synced INTEGER NOT NULL DEFAULT 0 CHECK (synced IN (0, 1))
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX idx_local_transition_pending
        ON local_transition (synced, at, event_id);

      CREATE TABLE local_import_state (
        source TEXT PRIMARY KEY CHECK (source = 'events.jsonl'),
        digest TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        accepted INTEGER NOT NULL CHECK (accepted >= 0),
        rejected INTEGER NOT NULL CHECK (rejected >= 0),
        -- The resume point. See UPGRADE_TO_V6 for why a byte offset within a
        -- generation replaces a digest of the whole log.
        generation INTEGER NOT NULL DEFAULT -1,
        bytes INTEGER NOT NULL DEFAULT 0
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE local_archive_checkpoint (
        session_id TEXT PRIMARY KEY,
        last_local_sequence INTEGER NOT NULL CHECK (last_local_sequence >= 0),
        updated_at TEXT NOT NULL
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE local_sync_state (
        scope TEXT PRIMARY KEY CHECK (scope = 'managed'),
        mode TEXT NOT NULL CHECK (mode IN ('inactive', 'compact-v1')),
        activated_at TEXT,
        installation_id TEXT,
        next_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
        previous_batch_sha256 TEXT,
        pending_batch_json TEXT CHECK (
          pending_batch_json IS NULL OR json_valid(pending_batch_json)
        ),
        pending_candidate_json TEXT CHECK (
          pending_candidate_json IS NULL OR json_valid(pending_candidate_json)
        ),
        cached_entitlement_json TEXT CHECK (
          cached_entitlement_json IS NULL OR json_valid(cached_entitlement_json)
        ),
        entitlement_expires_at TEXT,
        -- Column definitions below match UPGRADE_TO_V3 exactly. SQLite cannot
        -- add a CHECK through ALTER TABLE, so a constraint written only here
        -- would make a fresh database and an upgraded one different schemas.
        synchronized_through TEXT,
        last_accepted_at TEXT,
        last_attempt_at TEXT,
        last_error_reason TEXT,
        last_error_at TEXT,
        last_error_retriable INTEGER,
        baseline_epoch INTEGER NOT NULL DEFAULT 0,
        cached_data_plane_json TEXT,
        cached_data_plane_at TEXT
      ) STRICT, WITHOUT ROWID;
      INSERT INTO local_sync_state (scope, mode, activated_at)
      VALUES ('managed', 'inactive', NULL);

      ${UPGRADE_TO_V4}

      ${UPGRADE_TO_V5}

      ${UPGRADE_TO_V8}

      ${UPGRADE_TO_V9}

      ${UPGRADE_TO_V10}

      ${UPGRADE_TO_V11}

      ${UPGRADE_TO_V12}

      ${UPGRADE_TO_V13}

      ${UPGRADE_TO_V14}

      ${UPGRADE_TO_V15}

      ${UPGRADE_TO_V16}

      ${UPGRADE_TO_V17}

      ${UPGRADE_TO_V18}

      ${LOCAL_EVENT_QUOTA_INDEX_V9}

      ${LOCAL_EVENT_MACHINE_INDEX_V14}

      ${LOCAL_EVENT_INTEGRITY_INDEX_V15}

      ${LOCAL_EVENT_SCALE_INDEXES_V17}

      ${LOCAL_EVENT_SCALE_INDEXES_V19}

      ${LOCAL_SESSION_SCALE_INDEXES_V17}

      ${LOCAL_SESSION_SCALE_INDEXES_V19}

      ${LOCAL_HOUR_SCALE_INDEXES_V19}

      ${LOCAL_INTEGRATION_EPOCH_TRIGGERS}

      PRAGMA user_version = ${LOCAL_HISTORY_SCHEMA_VERSION};
    `);
  });
}

export function openLocalHistory(
  directory?: string,
  busyMs: number = SQLITE_BUSY_TIMEOUT_MS,
): DatabaseSync {
  const path = localHistoryDatabasePath(directory);
  if (!creationAllowed && isMissing(path)) {
    const empty = new DatabaseSync(":memory:");
    ensureSchema(empty);
    return empty;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const existed = existsSync(path);
  if (existed) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`local history database is not a regular file: ${path}`);
    }
    restoreWalFileModes(path);
  }
  const database = new DatabaseSync(path);
  try {
    database.exec(`PRAGMA busy_timeout = ${busyMs};`);
    applyWalJournal(database);
    database.exec(`
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA cache_size = -16000;
      PRAGMA temp_store = MEMORY;
    `);
    ensureSchema(database, path);
    if (!existed) chmodSync(path, 0o600);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

