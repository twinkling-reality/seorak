/**
 * The resource store as schema version 4 made it, frozen, so the upgrade
 * to the current version is tested from a real v4 file. Never edit: a v4
 * store on some machine looks exactly like this. Read from a new version 4
 * store's own schema (sqlite_master), in the order it was made.
 */
export const STORE_V4_SCHEMA = `
CREATE TABLE resource (
    resource_id TEXT PRIMARY KEY CHECK (resource_id GLOB 'rsc_*' AND length(resource_id) = 36),
    kind TEXT NOT NULL CHECK (kind IN ('worktree', 'agent_data', 'dependencies', 'build_output', 'temp_dir', 'cache', 'process', 'port', 'mcp_server')),
    -- An open union, like AgentId: length-checked only.
    tool TEXT NOT NULL CHECK (length(tool) BETWEEN 1 AND 64),
    scope TEXT NOT NULL CHECK (scope IN ('project', 'machine')),
    repo_id TEXT,
    repo_label TEXT,
    location_type TEXT NOT NULL CHECK (location_type IN ('path', 'group', 'process', 'port')),
    path TEXT,
    pid INTEGER,
    process_started_at_ms INTEGER,
    port INTEGER,
    root TEXT,
    device INTEGER,
    inode INTEGER,
    label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 160),
    layer TEXT CHECK (layer IS NULL OR layer IN ('sediment', 'surface', 'water', 'machine')),
    rule_id TEXT,
    pattern TEXT,
    owner_session_id TEXT,
    owner_agent TEXT,
    attribution TEXT NOT NULL CHECK (attribution IN ('recorded', 'declared', 'lineage', 'correlated', 'pattern', 'none')),
    owner_state TEXT NOT NULL CHECK (owner_state IN ('live', 'ended', 'archived', 'unknown')),
    owner_command TEXT,
    bytes_apparent INTEGER CHECK (bytes_apparent IS NULL OR bytes_apparent >= 0),
    bytes_private INTEGER CHECK (bytes_private IS NULL OR bytes_private >= 0),
    bytes_basis TEXT CHECK (bytes_basis IS NULL OR bytes_basis IN ('apfs_private', 'allocated_unshared', 'rss')),
    bytes_measured_at TEXT,
    bytes_top_mtime_ms INTEGER,
    clone_group TEXT,
    first_seen_at TEXT NOT NULL,
    born_at TEXT,
    last_activity_at TEXT,
    last_seen_at TEXT NOT NULL,
    gone_at TEXT,
    state TEXT NOT NULL CHECK (state IN ('safe', 'needs_review', 'protected')),
    reasons_json TEXT NOT NULL CHECK (json_valid(reasons_json) AND json_type(reasons_json) = 'array'),
    checked_at TEXT NOT NULL,
    fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
    fix TEXT CHECK (fix IS NULL OR fix IN ('clean', 'trash', 'remove_worktree', 'stop', 'clear_lock')),
    prevent TEXT CHECK (prevent IS NULL OR prevent IN ('auto', 'fix_at_source', 'disable_supervisor', 'config_change')),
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
  ) STRICT, WITHOUT ROWID;
CREATE INDEX idx_resource_present ON resource (gone_at, bytes_private DESC, resource_id);
CREATE INDEX idx_resource_repo ON resource (repo_id, layer) WHERE gone_at IS NULL;
CREATE INDEX idx_resource_owner ON resource (owner_session_id) WHERE owner_session_id IS NOT NULL;
CREATE INDEX idx_resource_pattern ON resource (tool, kind, pattern, born_at) WHERE pattern IS NOT NULL;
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
    kind TEXT NOT NULL CHECK (kind IN ('worktree', 'agent_data', 'dependencies', 'build_output', 'temp_dir', 'cache', 'process', 'port', 'mcp_server')),
    tool TEXT NOT NULL CHECK (length(tool) BETWEEN 1 AND 64),
    repo_id TEXT,
    repo_label TEXT,
    command TEXT,
    session_ids_json TEXT NOT NULL CHECK (json_valid(session_ids_json) AND json_type(session_ids_json) = 'array'),
    confidence TEXT NOT NULL CHECK (confidence IN ('joined', 'correlated', 'pattern')),
    born_per_day REAL NOT NULL CHECK (born_per_day >= 0),
    bytes_per_day REAL CHECK (bytes_per_day IS NULL OR bytes_per_day >= 0),
    survival_rate REAL NOT NULL CHECK (survival_rate BETWEEN 0 AND 1),
    first_seen_at TEXT NOT NULL,
    last_born_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'fix_pending', 'fixed')),
    fix_pull_request_url TEXT,
    fix_started_at TEXT,
    fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
    computed_at TEXT NOT NULL,
    PRIMARY KEY (leak_id, window_days)
  ) STRICT, WITHOUT ROWID;
CREATE TABLE temp_root (
    root_no INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE CHECK (substr(path, 1, 1) = '/')
  ) STRICT;
CREATE TABLE temp_group (
    group_no INTEGER PRIMARY KEY,
    resource_id TEXT NOT NULL UNIQUE CHECK (resource_id GLOB 'rsc_*' AND length(resource_id) = 36),
    other INTEGER NOT NULL CHECK (other IN (0, 1))
  ) STRICT;
CREATE TABLE temp_member (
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
    flags INTEGER NOT NULL DEFAULT 0 CHECK (flags BETWEEN 0 AND 31),
    PRIMARY KEY (root_no, name)
  ) STRICT, WITHOUT ROWID;
`;
