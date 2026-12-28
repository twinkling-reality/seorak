import type { DatabaseSync } from "node:sqlite";
import {
  LEAK_CONFIDENCES,
  LEAK_STATUSES,
  RESOURCE_ATTRIBUTIONS,
  RESOURCE_FIX_ACTIONS,
  RESOURCE_KINDS,
  RESOURCE_LAYERS,
  RESOURCE_OWNER_STATES,
  RESOURCE_PREVENT_ACTIONS,
  RESOURCE_SCOPES,
  RESOURCE_STATES,
} from "@seorak/types";
import { RESOURCE_BYTES_BASES, RESOURCE_LOCATION_TYPES } from "./model.ts";
import { RESOURCE_STORE_SCHEMA_VERSION } from "./store-types.ts";

function inList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(", ");
}

/** The resource table under a given name, so an upgrade can rebuild it beside the old one. */
function resourceTable(name: string): string {
  return `
  CREATE TABLE ${name} (
    resource_id TEXT PRIMARY KEY CHECK (resource_id GLOB 'rsc_*' AND length(resource_id) = 36),
    kind TEXT NOT NULL CHECK (kind IN (${inList(RESOURCE_KINDS)})),
    -- An open union, like AgentId: length-checked only.
    tool TEXT NOT NULL CHECK (length(tool) BETWEEN 1 AND 64),
    scope TEXT NOT NULL CHECK (scope IN (${inList(RESOURCE_SCOPES)})),
    repo_id TEXT,
    repo_label TEXT,
    location_type TEXT NOT NULL CHECK (location_type IN (${inList(RESOURCE_LOCATION_TYPES)})),
    path TEXT,
    pid INTEGER,
    process_started_at_ms INTEGER,
    port INTEGER,
    root TEXT,
    device INTEGER,
    inode INTEGER,
    label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 160),
    layer TEXT CHECK (layer IS NULL OR layer IN (${inList(RESOURCE_LAYERS)})),
    rule_id TEXT,
    pattern TEXT,
    owner_session_id TEXT,
    owner_agent TEXT,
    attribution TEXT NOT NULL CHECK (attribution IN (${inList(RESOURCE_ATTRIBUTIONS)})),
    owner_state TEXT NOT NULL CHECK (owner_state IN (${inList(RESOURCE_OWNER_STATES)})),
    owner_command TEXT,
    bytes_apparent INTEGER CHECK (bytes_apparent IS NULL OR bytes_apparent >= 0),
    bytes_private INTEGER CHECK (bytes_private IS NULL OR bytes_private >= 0),
    bytes_basis TEXT CHECK (bytes_basis IS NULL OR bytes_basis IN (${inList(RESOURCE_BYTES_BASES)})),
    bytes_measured_at TEXT,
    bytes_top_mtime_ms INTEGER,
    clone_group TEXT,
    first_seen_at TEXT NOT NULL,
    born_at TEXT,
    last_activity_at TEXT,
    last_seen_at TEXT NOT NULL,
    gone_at TEXT,
    state TEXT NOT NULL CHECK (state IN (${inList(RESOURCE_STATES)})),
    reasons_json TEXT NOT NULL CHECK (json_valid(reasons_json) AND json_type(reasons_json) = 'array'),
    checked_at TEXT NOT NULL,
    fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
    fix TEXT CHECK (fix IS NULL OR fix IN (${inList(RESOURCE_FIX_ACTIONS)})),
    prevent TEXT CHECK (prevent IS NULL OR prevent IN (${inList(RESOURCE_PREVENT_ACTIONS)})),
    facts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(facts_json)),
    -- A temp group: its pattern (null: the entries no pattern matched) and member counts.
    group_pattern TEXT,
    group_members INTEGER,
    group_measured INTEGER,
    -- How many members were eligible when the row was last classified, and the bytes those hold; null while not established.
    group_eligible INTEGER,
    group_eligible_bytes INTEGER,
    CHECK ((location_type = 'path') = (path IS NOT NULL)),
    CHECK ((location_type IN ('process', 'port')) = (pid IS NOT NULL AND process_started_at_ms IS NOT NULL)),
    CHECK ((location_type = 'port') = (port IS NOT NULL)),
    CHECK ((location_type = 'group') = (group_members IS NOT NULL)),
    CHECK ((group_members IS NULL) = (group_measured IS NULL)),
    CHECK (group_members IS NULL OR (group_members >= 0 AND group_measured BETWEEN 0 AND group_members)),
    CHECK (group_eligible IS NULL OR (group_members IS NOT NULL AND group_eligible BETWEEN 0 AND group_measured)),
    CHECK ((group_eligible IS NULL) = (group_eligible_bytes IS NULL)),
    CHECK (group_eligible_bytes IS NULL OR group_eligible_bytes >= 0),
    CHECK (group_eligible IS NULL OR group_eligible > 0 OR group_eligible_bytes = 0),
    CHECK (location_type = 'group' OR group_pattern IS NULL),
    CHECK (location_type <> 'group' OR root IS NOT NULL),
    CHECK ((scope = 'project') = (repo_id IS NOT NULL))
  ) STRICT, WITHOUT ROWID;`;
}

const RESOURCE_INDEXES = `
  CREATE INDEX idx_resource_present ON resource (gone_at, bytes_private DESC, resource_id);
  CREATE INDEX idx_resource_repo ON resource (repo_id, layer) WHERE gone_at IS NULL;
  CREATE INDEX idx_resource_owner ON resource (owner_session_id) WHERE owner_session_id IS NOT NULL;
  CREATE INDEX idx_resource_pattern ON resource (tool, kind, pattern, born_at) WHERE pattern IS NOT NULL;
`;

/** The member table under `name`, so an upgrade can build the new shape beside the old. */
function tempMemberTable(name: string): string {
  return `
  CREATE TABLE ${name} (
    root_no INTEGER NOT NULL,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 1024 AND instr(name, '/') = 0),
    group_no INTEGER NOT NULL,
    inode INTEGER NOT NULL,
    born_ms INTEGER,
    first_seen_ms INTEGER NOT NULL,
    seen_ms INTEGER NOT NULL,
    gone_ms INTEGER,
    top_mtime_ms INTEGER NOT NULL,
    measured_ms INTEGER,
    bytes_private INTEGER CHECK (bytes_private IS NULL OR bytes_private >= 0),
    bytes_apparent INTEGER CHECK (bytes_apparent IS NULL OR bytes_apparent >= 0),
    newest_ms INTEGER,
    flags INTEGER NOT NULL DEFAULT 0 CHECK (flags BETWEEN 0 AND 511),
    PRIMARY KEY (root_no, name)
  ) STRICT, WITHOUT ROWID;
`;
}

const TEMP_TABLES =
  `
  CREATE TABLE temp_root (
    root_no INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE CHECK (substr(path, 1, 1) = '/')
  ) STRICT;

  CREATE TABLE temp_group (
    group_no INTEGER PRIMARY KEY,
    resource_id TEXT NOT NULL UNIQUE CHECK (resource_id GLOB 'rsc_*' AND length(resource_id) = 36),
    other INTEGER NOT NULL CHECK (other IN (0, 1))
  ) STRICT;
` + tempMemberTable("temp_member");

const OTHER_TABLES = `
  CREATE TABLE scan_state (
    key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 128),
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    updated_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE bedrock (
    repo_id TEXT PRIMARY KEY,
    repo_label TEXT NOT NULL,
    private_bytes INTEGER CHECK (private_bytes IS NULL OR private_bytes >= 0),
    measured_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE leak_finding (
    leak_id TEXT NOT NULL CHECK (leak_id GLOB 'leak_*' AND length(leak_id) = 37),
    window_days INTEGER NOT NULL CHECK (window_days IN (7, 30)),
    pattern TEXT NOT NULL CHECK (length(pattern) BETWEEN 1 AND 160),
    kind TEXT NOT NULL CHECK (kind IN (${inList(RESOURCE_KINDS)})),
    tool TEXT NOT NULL CHECK (length(tool) BETWEEN 1 AND 64),
    repo_id TEXT,
    repo_label TEXT,
    command TEXT,
    session_ids_json TEXT NOT NULL CHECK (json_valid(session_ids_json) AND json_type(session_ids_json) = 'array'),
    confidence TEXT NOT NULL CHECK (confidence IN (${inList(LEAK_CONFIDENCES)})),
    born_per_day REAL NOT NULL CHECK (born_per_day >= 0),
    bytes_per_day REAL CHECK (bytes_per_day IS NULL OR bytes_per_day >= 0),
    survival_rate REAL NOT NULL CHECK (survival_rate BETWEEN 0 AND 1),
    first_seen_at TEXT NOT NULL,
    last_born_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (${inList(LEAK_STATUSES)})),
    fix_pull_request_url TEXT,
    fix_started_at TEXT,
    fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
    computed_at TEXT NOT NULL,
    PRIMARY KEY (leak_id, window_days)
  ) STRICT, WITHOUT ROWID;
`;

const SCHEMA_CURRENT = resourceTable("resource") + RESOURCE_INDEXES + OTHER_TABLES + TEMP_TABLES;

const V1_RESOURCE_COLUMNS = [
  "resource_id", "kind", "tool", "scope", "repo_id", "repo_label", "location_type", "path", "pid",
  "process_started_at_ms", "port", "root", "device", "inode", "label", "layer", "rule_id", "pattern",
  "owner_session_id", "owner_agent", "attribution", "owner_state", "owner_command", "bytes_apparent",
  "bytes_private", "bytes_basis", "bytes_measured_at", "bytes_top_mtime_ms", "clone_group", "first_seen_at",
  "born_at", "last_activity_at", "last_seen_at", "gone_at", "state", "reasons_json", "checked_at",
  "fingerprint", "fix", "prevent", "facts_json",
].join(", ");

const UPGRADE_1_TO_2 =
  resourceTable("resource_v2") +
  `
  INSERT INTO resource_v2 (${V1_RESOURCE_COLUMNS})
    SELECT ${V1_RESOURCE_COLUMNS} FROM resource WHERE NOT (kind = 'temp_dir' AND location_type = 'path');
  DROP TABLE resource;
  ALTER TABLE resource_v2 RENAME TO resource;
` +
  RESOURCE_INDEXES +
  TEMP_TABLES;

const MEMBER_COLUMNS = [
  "root_no", "name", "group_no", "inode", "born_ms", "first_seen_ms", "seen_ms", "gone_ms", "top_mtime_ms",
  "measured_ms", "bytes_private", "bytes_apparent", "newest_ms", "flags",
].join(", ");

const UPGRADE_2_TO_3 =
  tempMemberTable("temp_member_v3") +
  `
  INSERT INTO temp_member_v3 (${MEMBER_COLUMNS}) SELECT ${MEMBER_COLUMNS.replace("measured_ms", "NULL")} FROM temp_member;
  DROP TABLE temp_member;
  ALTER TABLE temp_member_v3 RENAME TO temp_member;
`;

const V3_RESOURCE_COLUMNS = `${V1_RESOURCE_COLUMNS}, group_pattern, group_members, group_measured`;

const UPGRADE_3_TO_4 =
  resourceTable("resource_v4") +
  `
  INSERT INTO resource_v4 (${V3_RESOURCE_COLUMNS}) SELECT ${V3_RESOURCE_COLUMNS} FROM resource;
  DROP TABLE resource;
  ALTER TABLE resource_v4 RENAME TO resource;
` +
  RESOURCE_INDEXES;

const UPGRADE_4_TO_5 =
  tempMemberTable("temp_member_v5") +
  `
  INSERT INTO temp_member_v5 (${MEMBER_COLUMNS}) SELECT ${MEMBER_COLUMNS.replace("measured_ms", "NULL")} FROM temp_member;
  DROP TABLE temp_member;
  ALTER TABLE temp_member_v5 RENAME TO temp_member;
  UPDATE resource SET group_eligible = NULL, group_eligible_bytes = NULL WHERE location_type = 'group';
`;

const UPGRADE_5_TO_6 = `
  UPDATE temp_member SET measured_ms = NULL;
  UPDATE resource SET group_eligible = NULL, group_eligible_bytes = NULL WHERE location_type = 'group';
  UPDATE resource SET facts_json = json_set(facts_json, '$.remeasure', json('true')) WHERE location_type = 'path';
  UPDATE resource SET checked_at = '1970-01-01T00:00:00.000Z' WHERE location_type = 'path' AND state = 'safe';
`;

const UPGRADES: Readonly<Record<number, string>> = {
  1: UPGRADE_1_TO_2,
  2: UPGRADE_2_TO_3,
  3: UPGRADE_3_TO_4,
  4: UPGRADE_4_TO_5,
  5: UPGRADE_5_TO_6,
};

export type SchemaOutcome = "ready" | "unknown";

export function runInTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The original error is the one worth reporting.
    }
    throw error;
  }
}

export function ensureSchema(db: DatabaseSync): SchemaOutcome {
  const version = Number(
    (db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined)
      ?.user_version,
  );
  if (version === RESOURCE_STORE_SCHEMA_VERSION) return "ready";
  if (version === 0) {
    const tables = db
      .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'")
      .get() as { n: number };
    if (tables.n !== 0) return "unknown";
    runInTransaction(db, () => {
      db.exec(SCHEMA_CURRENT);
      db.exec(`PRAGMA user_version = ${RESOURCE_STORE_SCHEMA_VERSION}`);
    });
    return "ready";
  }
  if (version > 0 && version < RESOURCE_STORE_SCHEMA_VERSION) {
    const chain: string[] = [];
    for (let from = version; from < RESOURCE_STORE_SCHEMA_VERSION; from += 1) {
      const step = UPGRADES[from];
      if (step === undefined) return "unknown";
      chain.push(step);
    }
    runInTransaction(db, () => {
      for (const step of chain) db.exec(step);
      db.exec(`PRAGMA user_version = ${RESOURCE_STORE_SCHEMA_VERSION}`);
    });
    return "ready";
  }
  return "unknown";
}
