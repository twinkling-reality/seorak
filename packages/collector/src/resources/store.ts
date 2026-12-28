/**
 * The resource ledger store (ADR 011 decision 11): `resources.sqlite` beside
 * the collector's other state, with its own schema version.
 *
 * Everything in it can be rebuilt by rescanning, so it never stops the daemon:
 * a store with an unknown schema version, or a file that is not a database, is
 * moved aside (`resources.sqlite.unusable-<time>`) and rebuilt. Opening never
 * throws; it answers with the store or with the reason there is none.
 *
 * This is the only file the ledger ever renames, and only its own. It never
 * opens `history.sqlite`; owner state reads of `local_session` go through a
 * separate read-only handle elsewhere.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
} from "node:fs";
import { homedir } from "node:os";
import { DatabaseSync } from "../sqlite.ts";
import { collectorDir } from "../paths.ts";
import { restoreWalFileModes } from "../sqlite-journal.ts";
import { resourcesDatabasePath } from "./paths.ts";
import {
  MEMBER_SELECT,
  RESOURCE_COLUMNS,
  ROOT_NO,
  locationInText,
  numOrNull,
  recordToParams,
  refuseLocation,
  rowToLeak,
  rowToMember,
  rowToRecord,
  str,
  type Row,
} from "./store-rows.ts";
import { ensureSchema, runInTransaction } from "./store-schema.ts";
import {
  RESOURCE_REMEASURE_MS,
  RESOURCE_STORE_SCHEMA_VERSION,
  TEMP_MEMBER_ENTRIES_MAX,
  TEMP_MEMBER_FLAGS,
  TEMP_MEMBER_FLAGS_ALL,
  sizeDue,
  type BedrockRecord,
  type LeakRecord,
  type OpenResourceStoreResult,
  type ResourceRecord,
  type ResourceStore,
  type TempEligibility,
  type TempEligibilityQuery,
  type TempGroupTotals,
  type TempMember,
  type TempMemberMeasure,
  type TempMemberSighting,
} from "./store-types.ts";

export {
  RESOURCE_REMEASURE_MS,
  RESOURCE_STORE_SCHEMA_VERSION,
  TEMP_MEMBER_ENTRIES_MAX,
  TEMP_MEMBER_FLAGS,
  TEMP_MEMBER_FLAGS_ALL,
  locationInText,
  rowToRecord,
  sizeDue,
  type BedrockRecord,
  type LeakRecord,
  type OpenResourceStoreResult,
  type ResourceRecord,
  type ResourceStore,
  type TempEligibility,
  type TempEligibilityQuery,
  type TempGroupTotals,
  type TempMember,
  type TempMemberMeasure,
  type TempMemberSighting,
};

const BUSY_TIMEOUT_MS = 5_000;

/** SQLite result codes that mean the file itself is unusable, not busy. */
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sqliteCode(error: unknown): number | null {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" ? code & 0xff : null;
}

/** Refuse anything at the store path that is not our regular file. Touches nothing. */
function refusal(path: string): string | null {
  if (!existsSync(path)) return null;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return `resource store path is not a regular file: ${path}`;
  }
  return null;
}

type Attempt =
  | { ok: true; store: ResourceStore }
  | { ok: false; unusable: boolean; reason: string };

function attemptOpen(path: string, home: string): Attempt {
  const existed = existsSync(path);
  let db: DatabaseSync | undefined;
  try {
    if (existed) restoreWalFileModes(path);
    db = new DatabaseSync(path);
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    db.prepare("PRAGMA journal_mode = WAL").get();
    db.exec("PRAGMA synchronous = NORMAL;");
    const outcome = ensureSchema(db);
    if (outcome === "unknown") {
      db.close();
      return { ok: false, unusable: true, reason: "resource store has an unknown schema" };
    }
    if (!existed) chmodSync(path, 0o600);
    return { ok: true, store: makeStore(db, path, false, home) };
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Already failing.
    }
    const code = sqliteCode(error);
    const unusable = code === SQLITE_NOTADB || code === SQLITE_CORRUPT;
    return { ok: false, unusable, reason: `resource store could not open: ${describe(error)}` };
  }
}

function stamp(at: Date): string {
  return at.toISOString().replace(/[-:.]/g, "");
}

/** Rename our own unusable store, with its WAL and shared-memory files, aside. */
function moveAside(path: string, at: Date): string {
  let aside = `${path}.unusable-${stamp(at)}`;
  for (let n = 1; existsSync(aside); n += 1) {
    aside = `${path}.unusable-${stamp(at)}-${n}`;
  }
  renameSync(path, aside);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(path + suffix)) renameSync(path + suffix, aside + suffix);
  }
  return aside;
}

/**
 * Open (creating if needed) the read-write store. Never throws. An unknown or
 * unreadable store is moved aside once and rebuilt; a busy or unreachable one
 * is reported and left alone.
 */
export function openResourceStore(
  options: { directory?: string; now?: () => Date; home?: string } = {},
): OpenResourceStoreResult {
  const home = options.home ?? homedir();
  let path: string;
  try {
    const directory = options.directory ?? collectorDir();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    path = resourcesDatabasePath(directory);
    const refused = refusal(path);
    if (refused !== null) return { ok: false, reason: refused };
  } catch (error) {
    return { ok: false, reason: `resource store directory unusable: ${describe(error)}` };
  }

  const first = attemptOpen(path, home);
  if (first.ok) return { ok: true, store: first.store, movedAside: null };
  if (!first.unusable) return { ok: false, reason: first.reason };

  let aside: string;
  try {
    aside = moveAside(path, (options.now ?? (() => new Date()))());
  } catch (error) {
    return {
      ok: false,
      reason: `${first.reason}; moving it aside failed: ${describe(error)}`,
    };
  }
  const second = attemptOpen(path, home);
  if (second.ok) return { ok: true, store: second.store, movedAside: aside };
  return { ok: false, reason: second.reason };
}

/**
 * Open an existing store for reading only. Never creates, upgrades, or moves
 * anything: null when the store is absent, not ours, or not at this version.
 */
export function openResourceStoreReadOnly(directory?: string): ResourceStore | null {
  let db: DatabaseSync | undefined;
  try {
    const path = resourcesDatabasePath(directory ?? collectorDir());
    if (!existsSync(path) || refusal(path) !== null) return null;
    db = new DatabaseSync(path, { readOnly: true } as unknown as ConstructorParameters<
      typeof DatabaseSync
    >[1]);
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    const version = Number(
      (db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined)
        ?.user_version,
    );
    if (version !== RESOURCE_STORE_SCHEMA_VERSION) {
      db.close();
      return null;
    }
    return makeStore(db, path, true, homedir());
  } catch {
    try {
      db?.close();
    } catch {
      // Nothing to report from a read-only probe.
    }
    return null;
  }
}

function makeStore(db: DatabaseSync, path: string, readOnly: boolean, home: string): ResourceStore {
  const placeholders = RESOURCE_COLUMNS.map(() => "?").join(", ");
  const updates = RESOURCE_COLUMNS.filter(
    (column) => column !== "resource_id" && column !== "first_seen_at",
  )
    .map((column) => `${column} = excluded.${column}`)
    .join(", ");

  // Statements are prepared lazily: a read-only handle cannot prepare writes.
  const cache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const statement = (sql: string) => {
    let prepared = cache.get(sql);
    if (prepared === undefined) {
      prepared = db.prepare(sql);
      cache.set(sql, prepared);
    }
    return prepared;
  };

  return {
    path,
    readOnly,
    db,
    transaction: <T>(work: () => T): T => runInTransaction(db, work),
    upsertResource(record) {
      refuseLocation("label", record.label, home);
      statement(
        `INSERT INTO resource (${RESOURCE_COLUMNS.join(", ")}) VALUES (${placeholders})
         ON CONFLICT (resource_id) DO UPDATE SET ${updates}`,
      ).run(...recordToParams(record));
    },
    getResource(resourceId) {
      const row = statement("SELECT * FROM resource WHERE resource_id = ?").get(resourceId) as
        | Row
        | undefined;
      return row === undefined ? null : rowToRecord(row);
    },
    markGone(resourceIds, at) {
      const update = statement(
        "UPDATE resource SET gone_at = ? WHERE resource_id = ? AND gone_at IS NULL",
      );
      let changed = 0;
      for (const id of resourceIds) changed += Number(update.run(at, id).changes);
      return changed;
    },
    readState(key) {
      const row = statement("SELECT value_json FROM scan_state WHERE key = ?").get(key) as
        | { value_json: string }
        | undefined;
      return row === undefined ? null : (JSON.parse(row.value_json) as unknown);
    },
    writeState(key, value, at) {
      if (value === null || value === undefined) {
        statement("DELETE FROM scan_state WHERE key = ?").run(key);
        return;
      }
      statement(
        `INSERT INTO scan_state (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(key, JSON.stringify(value), at);
    },
    writeBedrock(record) {
      statement(
        `INSERT INTO bedrock (repo_id, repo_label, private_bytes, measured_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (repo_id) DO UPDATE SET repo_label = excluded.repo_label,
           private_bytes = excluded.private_bytes, measured_at = excluded.measured_at`,
      ).run(record.repoId, record.repoLabel, record.privateBytes, record.measuredAt);
    },
    readBedrock(repoId) {
      const row = statement("SELECT * FROM bedrock WHERE repo_id = ?").get(repoId) as
        | Row
        | undefined;
      return row === undefined
        ? null
        : {
            repoId: str(row.repo_id),
            repoLabel: str(row.repo_label),
            privateBytes: numOrNull(row.private_bytes),
            measuredAt: str(row.measured_at),
          };
    },
    listBedrock() {
      return (statement("SELECT * FROM bedrock ORDER BY repo_id").all() as Row[]).map((row) => ({
        repoId: str(row.repo_id),
        repoLabel: str(row.repo_label),
        privateBytes: numOrNull(row.private_bytes),
        measuredAt: str(row.measured_at),
      }));
    },
    upsertLeak(record) {
      refuseLocation("leak pattern", record.pattern, home);
      refuseLocation("leak command", record.command, home);
      statement(
        `INSERT INTO leak_finding (leak_id, window_days, pattern, kind, tool, repo_id, repo_label,
           command, session_ids_json, confidence, born_per_day, bytes_per_day, survival_rate,
           first_seen_at, last_born_at, status, fix_pull_request_url, fix_started_at, fingerprint,
           computed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (leak_id, window_days) DO UPDATE SET pattern = excluded.pattern,
           kind = excluded.kind, tool = excluded.tool, repo_id = excluded.repo_id,
           repo_label = excluded.repo_label, command = excluded.command,
           session_ids_json = excluded.session_ids_json, confidence = excluded.confidence,
           born_per_day = excluded.born_per_day, bytes_per_day = excluded.bytes_per_day,
           survival_rate = excluded.survival_rate, first_seen_at = excluded.first_seen_at,
           last_born_at = excluded.last_born_at, status = excluded.status,
           fix_pull_request_url = excluded.fix_pull_request_url,
           fix_started_at = excluded.fix_started_at, fingerprint = excluded.fingerprint,
           computed_at = excluded.computed_at`,
      ).run(
        record.leakId,
        record.windowDays,
        record.pattern,
        record.kind,
        record.tool,
        record.repoId,
        record.repoLabel,
        record.command,
        JSON.stringify(record.sessionIds),
        record.confidence,
        record.bornPerDay,
        record.bytesPerDay,
        record.survivalRate,
        record.firstSeenAt,
        record.lastBornAt,
        record.status,
        record.fix?.pullRequestUrl ?? null,
        record.fix?.startedAt ?? null,
        record.fingerprint,
        record.computedAt,
      );
    },
    listLeakRecords(windowDays) {
      return (
        statement(
          "SELECT * FROM leak_finding WHERE window_days = ? ORDER BY born_per_day DESC, leak_id",
        ).all(windowDays) as Row[]
      ).map(rowToLeak);
    },
    recordTempMembers(root, members, seenMs) {
      if (members.length === 0) return;
      statement("INSERT INTO temp_root (path) VALUES (?) ON CONFLICT (path) DO NOTHING").run(root);
      const rootNo = Number((statement("SELECT root_no FROM temp_root WHERE path = ?").get(root) as Row).root_no);
      const groups = new Map<string, number>();
      const groupNo = (groupId: string, other: boolean) => {
        let number = groups.get(groupId);
        if (number === undefined) {
          statement("INSERT INTO temp_group (resource_id, other) VALUES (?, ?) ON CONFLICT (resource_id) DO NOTHING").run(
            groupId,
            other ? 1 : 0,
          );
          number = Number((statement("SELECT group_no FROM temp_group WHERE resource_id = ?").get(groupId) as Row).group_no);
          groups.set(groupId, number);
        }
        return number;
      };
      const upsert = statement(
        `INSERT INTO temp_member (root_no, name, group_no, inode, born_ms, first_seen_ms, seen_ms, top_mtime_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (root_no, name) DO UPDATE SET
           group_no = excluded.group_no,
           seen_ms = excluded.seen_ms,
           gone_ms = NULL,
           born_ms = CASE WHEN inode = excluded.inode THEN born_ms ELSE excluded.born_ms END,
           first_seen_ms = CASE WHEN inode = excluded.inode THEN first_seen_ms ELSE excluded.first_seen_ms END,
           measured_ms = CASE WHEN inode = excluded.inode AND top_mtime_ms = excluded.top_mtime_ms THEN measured_ms ELSE NULL END,
           bytes_private = CASE WHEN inode = excluded.inode THEN bytes_private ELSE NULL END,
           bytes_apparent = CASE WHEN inode = excluded.inode THEN bytes_apparent ELSE NULL END,
           newest_ms = CASE WHEN inode = excluded.inode THEN newest_ms ELSE NULL END,
           flags = CASE WHEN inode = excluded.inode THEN flags ELSE 0 END,
           top_mtime_ms = excluded.top_mtime_ms,
           inode = excluded.inode`,
      );
      for (const member of members) {
        upsert.run(rootNo, member.name, groupNo(member.groupId, member.other), member.inode, member.bornMs, seenMs, seenMs, member.topMtimeMs);
      }
    },
    sweepTempMembers(sinceMs, goneMs) {
      return Number(
        statement("UPDATE temp_member SET gone_ms = ? WHERE gone_ms IS NULL AND seen_ms < ?").run(goneMs, sinceMs).changes,
      );
    },
    markTempMemberGone(root, name, goneMs) {
      statement(`UPDATE temp_member SET gone_ms = ? WHERE root_no = ${ROOT_NO} AND name = ? AND gone_ms IS NULL`).run(
        goneMs,
        root,
        name,
      );
    },
    dueTempMembers(limit) {
      return (
        statement(
          `${MEMBER_SELECT}
           WHERE m.gone_ms IS NULL AND m.measured_ms IS NULL
           ORDER BY g.other ASC, m.born_ms IS NULL ASC, m.born_ms ASC, m.root_no ASC, m.name ASC
           LIMIT ?`,
        ).all(limit) as Row[]
      ).map(rowToMember);
    },
    storeTempMemberMeasure(root, name, measure, measuredMs) {
      statement(
        `UPDATE temp_member SET measured_ms = ?, bytes_private = ?, bytes_apparent = ?,
           newest_ms = coalesce(?, newest_ms), flags = ?
         WHERE root_no = ${ROOT_NO} AND name = ?`,
      ).run(
        measuredMs,
        measure?.privateBytes ?? null,
        measure?.apparentBytes ?? null,
        measure?.newestMs ?? null,
        measure?.flags ?? 0,
        root,
        name,
      );
    },
    tempGroupTotals() {
      return (
        statement(
          `SELECT g.resource_id AS group_id, count(*) AS members, count(m.bytes_private) AS measured,
                  sum(m.bytes_private) AS private, sum(m.bytes_apparent) AS apparent,
                  max(m.measured_ms) AS measured_ms, min(m.born_ms) AS born_ms, max(m.newest_ms) AS newest_ms
           FROM temp_member m JOIN temp_group g ON g.group_no = m.group_no
           WHERE m.gone_ms IS NULL
           GROUP BY m.group_no
           ORDER BY g.resource_id`,
        ).all() as Row[]
      ).map((row) => ({
        groupId: str(row.group_id),
        members: Number(row.members),
        measuredMembers: Number(row.measured),
        privateBytes: numOrNull(row.private),
        apparentBytes: numOrNull(row.apparent),
        measuredMs: numOrNull(row.measured_ms),
        bornMs: numOrNull(row.born_ms),
        newestMs: numOrNull(row.newest_ms),
      }));
    },
    listTempMembers(groupId, page) {
      return (
        statement(
          `${MEMBER_SELECT}
           WHERE g.resource_id = ? AND m.gone_ms IS NULL AND m.name > ?
           ORDER BY m.name ASC
           LIMIT ?`,
        ).all(groupId, page.after ?? "", Math.max(1, Math.floor(page.limit))) as Row[]
      ).map(rowToMember);
    },
    tempGroupEligibility(groupId, query) {
      const row = statement(
        `SELECT coalesce(sum(quiet AND NOT used AND NOT aside AND NOT held), 0) AS eligible,
                coalesce(sum(CASE WHEN quiet AND NOT used AND NOT aside AND NOT held THEN bytes ELSE 0 END), 0) AS eligible_bytes,
                coalesce(sum(timed AND NOT quiet AND NOT aside), 0) AS recent,
                coalesce(sum(quiet AND (used OR live) AND NOT aside), 0) AS in_use
         FROM (
           SELECT m.bytes_private AS bytes,
                  (m.born_ms IS NOT NULL AND m.newest_ms IS NOT NULL) AS timed,
                  (m.born_ms IS NOT NULL AND m.newest_ms IS NOT NULL
                    AND m.born_ms < ?1 AND m.newest_ms < ?1 AND m.top_mtime_ms < ?1) AS quiet,
                  m.name IN (SELECT value FROM json_each(?2)) AS used,
                  m.name IN (SELECT value FROM json_each(?3)) AS aside,
                  m.name IN (SELECT value FROM json_each(?6)) AS live,
                  (m.name IN (SELECT value FROM json_each(?6)) OR m.name IN (SELECT value FROM json_each(?7))) AS held
           FROM temp_member m JOIN temp_group g ON g.group_no = m.group_no
           WHERE g.resource_id = ?4 AND m.gone_ms IS NULL
             AND m.measured_ms IS NOT NULL AND m.bytes_private IS NOT NULL AND (m.flags & ?5) = 0
         )`,
      ).get(
        query.quietBeforeMs,
        JSON.stringify(query.inUse),
        JSON.stringify(query.setAside),
        groupId,
        query.flagMask,
        JSON.stringify(query.ownerLive),
        JSON.stringify(query.ownerUnknown),
      ) as Row;
      return {
        eligible: Number(row.eligible),
        eligibleBytes: Number(row.eligible_bytes),
        recent: Number(row.recent),
        inUse: Number(row.in_use),
      };
    },
    close() {
      db.close();
    },
  };
}
