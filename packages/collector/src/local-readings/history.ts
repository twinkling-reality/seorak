/**
 * How one reading opens the history, and how it reads every row at one instant.
 */
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { openLocalHistory } from "../local-store.ts";
import { localHistoryDatabasePath } from "../paths.ts";

/**
 * Opens the history without creating it. A machine that never captured has no
 * database file, and a read must not leave an empty one behind.
 */
export function withExistingHistory<T>(
  directory: string | undefined,
  operation: (database: DatabaseSync) => T,
  whenMissing: () => T,
): T {
  const dbPath = localHistoryDatabasePath(directory);
  if (!existsSync(dbPath)) return whenMissing();
  const database = openLocalHistory(directory);
  try {
    return operation(database);
  } finally {
    database.close();
  }
}

/**
 * Runs `operation` inside one read transaction, so every row it reads comes from
 * one instant. DEFERRED takes no write lock, so in WAL mode capture keeps appending
 * meanwhile. Where SQLite refuses WAL an append waits for this to end, and fails at
 * its busy timeout, so work that reads no more rows belongs after it.
 */
export function withReadSnapshot<T>(
  database: DatabaseSync,
  operation: (database: DatabaseSync) => T,
): T {
  database.exec("BEGIN DEFERRED");
  try {
    const result = operation(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the read failure.
    }
    throw error;
  }
}

/**
 * Reads a whole window at one instant. Hooks store events while it folds, and a session
 * whose event lands between two reads would count in one number and not in the next.
 *
 * Where SQLite refused WAL there is no snapshot. It would keep every hook from storing for
 * the whole fold, which over 90 days is longer than a hook waits, and events matter more.
 */
export function withFoldSnapshot<T>(
  database: DatabaseSync,
  fold: (database: DatabaseSync) => T,
): T {
  const journal = database.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown };
  return journal.journal_mode === "wal" ? withReadSnapshot(database, fold) : fold(database);
}
