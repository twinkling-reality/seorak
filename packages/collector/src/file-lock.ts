/**
 * file-lock.ts: one process at a time for a state file that several processes change.
 */
import { accessSync, constants, existsSync } from "node:fs";
import { DatabaseSync } from "./sqlite.ts";

/** How long a process waits for its turn. A turn reads, writes and syncs one small file,
 *  so only a holder that stands still (suspended, a disk that hangs) lasts this long. */
const TURN_WAIT_MS = 2_000;

/** For this long after a wait in vain, a process asks for its turn and does not wait. One
 *  hook asks several times, and the daemon every few seconds, all for the same holder. */
const NO_WAIT_AGAIN_MS = 60_000;

const SQLITE_BUSY = 5;

/** The locks this process holds: `work` may ask for the one it already has. */
const held = new Set<string>();

/** Until when this process does not wait for a lock, by the monotonic clock. */
const noWaitUntil = new Map<string, number>();

/**
 * Run `work` while no other process does the same for `path`, and return its answer.
 * Undefined, and `work` did not run, when another process has the turn for all of `waitMs`,
 * or has it now and an earlier call already waited in vain.
 *
 * What is held is SQLite's own lock on `<path>.lock`, an empty file that never gets a table.
 * The system frees it when the process that holds it ends, killed or not. So nobody has to
 * judge whether an owner is still alive, and nobody removes another process's file.
 *
 * Where that file cannot be used (another user's, damaged), the processes of this user take
 * their turns on one of their own. Where none can be, as in a folder that takes no new file,
 * that must not end all saving for good: `work` then runs without a turn.
 */
export function withFileLock<T>(path: string, work: () => T, waitMs = TURN_WAIT_MS): T | undefined {
  if (held.has(path)) return work();
  const wait = performance.now() < (noWaitUntil.get(path) ?? 0) ? 0 : waitMs;
  const lock =
    takeLock(`${path}.lock`, wait) ?? takeLock(`${path}.lock-${process.getuid?.()}`, wait);
  if (lock === "busy") {
    if (wait > 0) noWaitUntil.set(path, performance.now() + NO_WAIT_AGAIN_MS);
    return undefined;
  }
  noWaitUntil.delete(path);
  held.add(path);
  try {
    return work();
  } finally {
    held.delete(path);
    lock?.close();
  }
}

/** The lock, "busy" when another process keeps it for all of `waitMs`, null when the file is no use. */
function takeLock(file: string, waitMs: number): DatabaseSync | "busy" | null {
  let lock: DatabaseSync | undefined;
  try {
    // SQLite opens a file it may not write all the same, and then locks nobody out.
    if (existsSync(file)) accessSync(file, constants.R_OK | constants.W_OK);
    lock = new DatabaseSync(file);
    // Nothing is ever stored, so no journal file has to appear beside it either.
    lock.exec(`PRAGMA busy_timeout = ${waitMs}; PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE;`);
    return lock;
  } catch (error) {
    lock?.close();
    const code = (error as { errcode?: unknown }).errcode;
    return typeof code === "number" && (code & 0xff) === SQLITE_BUSY ? "busy" : null;
  }
}
