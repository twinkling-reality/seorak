/**
 * Every history.sqlite version ever shipped upgrades to the current one.
 *
 * The fixtures under `fixtures/history-schema/` are the schemas the shipped code
 * created, one per version, regenerated from git history by
 * `support/build-history-schema-fixtures.mjs`. A version left off the upgrade
 * path stops the daemon at start (2026-12-06: v14 had no path to v15), so this
 * file fails as soon as the current version has no fixture for the one before
 * it.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_HISTORY_SCHEMA_VERSION, openLocalHistory } from "../src/local-store.ts";
import { localHistoryDatabasePath } from "../src/paths.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/history-schema/", import.meta.url));
const CREDENTIAL = "c".repeat(32);

/** The tables v16 rebuilds, and the trigger and index each carries. */
const REBUILT = [
  "table local_integration_credential_scope",
  "table local_integration_authorization_audit",
  "table local_integration_query_audit",
  "trigger local_integration_audit_bound",
  "trigger local_integration_query_audit_bound",
  "index idx_local_integration_audit_credential",
  "index idx_local_integration_query_audit_credential",
];

/** Only the fresh v0 path ever created `local_session`; a v1 database may lack it. */
const SESSION_OBJECTS = [
  "table local_session",
  "index idx_local_session_displayable_activity",
  "index idx_local_session_displayable_agent",
  "index idx_local_session_measured_at",
  "index idx_local_session_parent",
  "index idx_local_session_recent",
  "index idx_local_session_repo_recent",
  "index idx_local_session_sync_due",
  "trigger local_integration_epoch_delete",
  "trigger local_integration_epoch_insert",
  "trigger local_integration_epoch_update",
];

/** The tables v16 rebuilds, by name. */
const REBUILT_TABLES = [
  "local_integration_credential_scope",
  "local_integration_authorization_audit",
  "local_integration_query_audit",
];

/**
 * Each audit table's AUTOINCREMENT sequence, raised well above the highest id the
 * fixture keeps. An upgrade that let the sequence fall back to the highest retained
 * id would hand out an id that was already used once and then pruned.
 */
const SEQUENCES = { authorization: 5041, query: 5073 };


const tempDirs: string[] = [];
function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-history-upgrade-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface SchemaShape {
  version: number;
  /** `type name` to its columns (tables) or owning table (indexes, triggers). */
  shape: Map<string, string>;
  /** `type name` to its stored SQL. */
  sql: Map<string, string>;
}

function readShape(path: string): SchemaShape {
  const database = new DatabaseSync(path);
  try {
    const shape = new Map<string, string>();
    const sql = new Map<string, string>();
    const objects = database
      .prepare(
        `SELECT type, name, tbl_name, sql FROM sqlite_schema
          WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
      )
      .all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>;
    for (const object of objects) {
      const key = `${object.type} ${object.name}`;
      sql.set(key, object.sql ?? "");
      if (object.type !== "table") {
        shape.set(key, object.tbl_name);
        continue;
      }
      const columns = (
        database.prepare(`PRAGMA table_xinfo(${object.name})`).all() as Array<{
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
          pk: number;
        }>
      )
        .map((c) => `${c.name}:${c.type}:${c.notnull}:${String(c.dflt_value)}:${c.pk}`)
        .sort();
      shape.set(key, columns.join(","));
    }
    const version = Number(
      (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    );
    return { version, shape, sql };
  } finally {
    database.close();
  }
}

function freshShape(): SchemaShape {
  const dir = createTempDir();
  openLocalHistory(dir).close();
  return readShape(localHistoryDatabasePath(dir));
}

function hasTable(database: DatabaseSync, name: string): boolean {
  return (
    database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

function rowCounts(database: DatabaseSync): Map<string, number> {
  const counts = new Map<string, number>();
  const tables = database
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    const row = database.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get() as {
      count: number;
    };
    counts.set(name, Number(row.count));
  }
  return counts;
}

/** Every row of each rebuilt table present, in key order. */
function rebuiltRows(database: DatabaseSync): Map<string, Array<Record<string, unknown>>> {
  const rows = new Map<string, Array<Record<string, unknown>>>();
  for (const table of REBUILT_TABLES) {
    if (!hasTable(database, table)) continue;
    rows.set(
      table,
      database.prepare(`SELECT * FROM "${table}" ORDER BY 1, 2`).all() as Array<
        Record<string, unknown>
      >,
    );
  }
  return rows;
}

interface FixtureDatabase {
  dir: string;
  before: Map<string, number>;
  rows: Map<string, Array<Record<string, unknown>>>;
  sequences: typeof SEQUENCES | null;
}

/**
 * Build a database from one fixture, give its integration tables rows, and raise
 * each audit sequence past the ids it keeps, as pruning old audit rows would.
 */
function buildFromFixture(file: string): FixtureDatabase {
  const dir = createTempDir();
  const path = localHistoryDatabasePath(dir);
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  try {
    database.exec(readFileSync(join(FIXTURES, file), "utf8"));
    if (hasTable(database, "local_integration_credential")) {
      database
        .prepare(
          `INSERT INTO local_integration_credential (
             credential_id, secret_hash, audience, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          CREDENTIAL,
          "e".repeat(64),
          "http://127.0.0.1:4318/api/v1",
          "2026-12-01T00:00:00.000Z",
          "2026-12-31T00:00:00.000Z",
        );
      database
        .prepare(
          "INSERT INTO local_integration_credential_scope (credential_id, scope) VALUES (?, ?)",
        )
        .run(CREDENTIAL, "period:read");
      database
        .prepare(
          "INSERT INTO local_integration_credential_scope (credential_id, scope) VALUES (?, ?)",
        )
        .run(CREDENTIAL, "sessions:read");
      database
        .prepare(
          `INSERT INTO local_integration_authorization_audit (
             audit_id, credential_id, action, scope, reason, at
           ) VALUES (41, ?, 'authorized', 'period:read', NULL, ?)`,
        )
        .run(CREDENTIAL, "2026-12-02T00:00:00.000Z");
      database
        .prepare(
          `INSERT INTO local_integration_query_audit (
             audit_id, credential_id, operation, result, http_status,
             returned_count, response_bytes, at
           ) VALUES (73, ?, 'period_summary', 'ok', 200, 1, 512, ?)`,
        )
        .run(CREDENTIAL, "2026-12-02T00:00:00.000Z");
      const raise = database.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = ?");
      expect(
        raise.run(SEQUENCES.authorization, "local_integration_authorization_audit").changes,
      ).toBe(1);
      expect(raise.run(SEQUENCES.query, "local_integration_query_audit").changes).toBe(1);
      return {
        dir,
        before: rowCounts(database),
        rows: rebuiltRows(database),
        sequences: SEQUENCES,
      };
    }
    return { dir, before: rowCounts(database), rows: new Map(), sequences: null };
  } finally {
    database.close();
  }
}

const fixtureFiles = readdirSync(FIXTURES)
  .filter((file) => file.endsWith(".sql"))
  .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));

describe("history.sqlite upgrade fixtures", () => {
  it("has a fixture for every version below the current one", () => {
    const expected = ["v1-minimal.sql"];
    for (let version = 1; version < LOCAL_HISTORY_SCHEMA_VERSION; version += 1) {
      expected.push(`v${version}.sql`);
    }
    expect(new Set(fixtureFiles)).toEqual(new Set(expected));
  });

  it("states each fixture's provenance and the version it is", () => {
    for (const file of fixtureFiles) {
      const text = readFileSync(join(FIXTURES, file), "utf8");
      const version = Number(/^v(\d+)/.exec(file)![1]);
      expect(text.split("\n", 1)[0], file).toMatch(
        new RegExp(`^-- history\\.sqlite schema at v${version}: .+\\.$`),
      );
      expect(text, file).toContain(
        "-- Generated by test/support/build-history-schema-fixtures.mjs. Do not edit by hand.",
      );
      expect(text.trimEnd().endsWith(`PRAGMA user_version = ${version};`), file).toBe(true);
    }
  });
});

describe.each(fixtureFiles)("upgrading %s", (file) => {
  it("reaches the current version with the fresh schema, every row kept", () => {
    const fresh = freshShape();
    const { dir, before, rows } = buildFromFixture(file);
    openLocalHistory(dir).close();
    const upgraded = readShape(localHistoryDatabasePath(dir));

    expect(upgraded.version).toBe(LOCAL_HISTORY_SCHEMA_VERSION);
    const expected = new Map(fresh.shape);
    if (file === "v1-minimal.sql") {
      for (const key of SESSION_OBJECTS) expected.delete(key);
    }
    expect(upgraded.shape).toEqual(expected);
    // The tables the last step rebuilds are rebuilt to the same SQL either way,
    // so their closed CHECK lists match the fresh path's exactly.
    for (const key of REBUILT) {
      expect(upgraded.sql.get(key), key).toBe(fresh.sql.get(key));
    }

    const database = new DatabaseSync(localHistoryDatabasePath(dir));
    try {
      const after = rowCounts(database);
      for (const [table, count] of before) {
        expect(after.get(table), table).toBe(count);
      }
      // The rebuilt tables keep each row as it was, not only how many there were.
      for (const [table, kept] of rows) {
        expect(kept.length, table).toBeGreaterThan(0);
        const columns = Object.keys(kept[0]!).map((column) => `"${column}"`).join(", ");
        expect(
          database.prepare(`SELECT ${columns} FROM "${table}" ORDER BY 1, 2`).all(),
          table,
        ).toEqual(kept);
      }
    } finally {
      database.close();
    }

    // Opening the upgraded database again changes nothing.
    openLocalHistory(dir).close();
    expect(readShape(localHistoryDatabasePath(dir)).sql).toEqual(upgraded.sql);
  });

  it("accepts the local-only read scopes and their operations, and keeps the audit sequence", () => {
    const { dir, sequences } = buildFromFixture(file);
    // Integration tables arrived at v5; a fixture from v5 on must exercise the sequence.
    expect(sequences === null, file).toBe(/^v(1|1-minimal|2|3|4)\.sql$/.test(file));
    openLocalHistory(dir).close();
    const database = new DatabaseSync(localHistoryDatabasePath(dir));
    try {
      if (!hasTable(database, "local_integration_credential") ||
        database
          .prepare("SELECT 1 FROM local_integration_credential WHERE credential_id = ?")
          .get(CREDENTIAL) === undefined) {
        database
          .prepare(
            `INSERT INTO local_integration_credential (
               credential_id, secret_hash, audience, created_at, expires_at
             ) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            CREDENTIAL,
            "e".repeat(64),
            "http://127.0.0.1:4318/api/v1",
            "2026-12-01T00:00:00.000Z",
            "2026-12-31T00:00:00.000Z",
          );
      }
      const insertScope = database.prepare(
        "INSERT INTO local_integration_credential_scope (credential_id, scope) VALUES (?, ?)",
      );
      for (const scope of ["footprint:read", "resources:read"]) {
        insertScope.run(CREDENTIAL, scope);
      }
      // Queuing an action is a first-party write, never an integration grant.
      expect(() => insertScope.run(CREDENTIAL, "actions:approve")).toThrow(/CHECK/);

      const authorization = database
        .prepare(
          `INSERT INTO local_integration_authorization_audit (
             credential_id, action, scope, reason, at
           ) VALUES (?, 'authorized', ?, NULL, '2026-12-03T00:00:00.000Z')
           RETURNING audit_id`,
        )
        .get(CREDENTIAL, "resources:read") as { audit_id: number };
      const query = database.prepare(
        `INSERT INTO local_integration_query_audit (
           credential_id, operation, result, http_status, returned_count, response_bytes, at
         ) VALUES (?, ?, 'ok', 200, 0, 0, '2026-12-03T00:00:00.000Z')
         RETURNING audit_id`,
      );
      const ids = [
        "capacity_check",
        "machine_footprint",
        "list_resources",
        "session_footprint",
        "leak_report",
      ].map((operation) => (query.get(CREDENTIAL, operation) as { audit_id: number }).audit_id);
      expect(() => query.get(CREDENTIAL, "request_action")).toThrow(/CHECK/);

      // AUTOINCREMENT carries over the rebuild: the next id passes the old sequence,
      // not merely the highest id still in the table.
      if (sequences !== null) {
        expect(authorization.audit_id).toBe(sequences.authorization + 1);
        expect(Math.min(...ids)).toBe(sequences.query + 1);
      }
    } finally {
      database.close();
    }
  });
});

describe("a fresh history", () => {
  it("is created at the current version, seventeen or later", () => {
    expect(LOCAL_HISTORY_SCHEMA_VERSION).toBeGreaterThanOrEqual(17);
    expect(freshShape().version).toBe(LOCAL_HISTORY_SCHEMA_VERSION);
  });
});

describe("an upgrade with more than one opener", () => {
  it("is not run again by an opener that read the old version and then waited for the lock", async () => {
    // The daemon, a hook, and a capacity read can each be the first to open a
    // history after an update. The one that loses the race for the write lock
    // read the old version before it waited, so it must read it again once it
    // holds the lock. Here the winner only stamps the version, so a loser that
    // ran its steps anyway would change the v5 schema underneath.
    const { dir } = buildFromFixture("v5.sql");
    const path = localHistoryDatabasePath(dir);
    const winner = new DatabaseSync(path);
    winner.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    const before = readShape(path).sql;
    winner.exec("BEGIN IMMEDIATE");

    const storeUrl = pathToFileURL(fileURLToPath(new URL("../src/local-store.ts", import.meta.url))).href;
    const loser = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(storeUrl)});
         process.stdout.write("opening");
         m.openLocalHistory(process.argv[1]).close();`,
        dir,
      ],
      { env: { PATH: process.env.PATH ?? "", HOME: dir, SEORAK_DIR: dir }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    loser.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => loser.on("exit", resolve));
    await new Promise<void>((resolve, reject) => {
      loser.stdout.on("data", (chunk) => {
        if (String(chunk).includes("opening")) resolve();
      });
      loser.on("exit", () => reject(new Error(`opener exited early: ${stderr}`)));
    });
    // Long enough for the opener to read the version and block on the lock;
    // well inside its 5 s busy timeout.
    await new Promise((resolve) => setTimeout(resolve, 400));
    winner.exec(`PRAGMA user_version = ${LOCAL_HISTORY_SCHEMA_VERSION}`);
    winner.exec("COMMIT");
    winner.close();

    expect(await exited, stderr).toBe(0);
    const after = readShape(path);
    expect(after.version).toBe(LOCAL_HISTORY_SCHEMA_VERSION);
    expect(after.sql).toEqual(before);
  });
});
