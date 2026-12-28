import { closeSync, openSync, unlinkSync, writeSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, normalize, resolve } from "node:path";
import { resolveCollectorLifecyclePaths } from "../collector-lifecycle.ts";
import { lstatOrNull } from "../fs-utils.ts";
import { actionAuditPath, actionRemaindersPath, actionRunnerLockPath } from "../paths.ts";
import { readProcessTable } from "../resources/platform/ps.ts";
import type { ProcessRecord } from "../resources/platform/types.ts";
import { sameProcessInstance } from "../session-pid.ts";
import { defaultTempRoot } from "./kinds.ts";
import { readRegularFile } from "./regular-file.ts";
import type { ReclaimRunOptions, ResolvedRunPaths } from "./runner-types.ts";

/** A lock younger than this that cannot be read is a run still writing it. */
const LOCK_WRITE_GRACE_MS = 10_000;

export interface LockRecord {
  pid: number;
  startedAtMs: number;
  token: string;
}

function absolute(path: string, what: string): string {
  if (!isAbsolute(path)) throw new Error(`${what} must be an absolute path`);
  return normalize(resolve(path));
}

export function resolvePaths(options: ReclaimRunOptions, env: Readonly<Record<string, string | undefined>>): ResolvedRunPaths {
  const home = absolute(options.home ?? env.HOME ?? homedir(), "home");
  const directory = absolute(options.directory ?? env.SEORAK_DIR ?? `${home}/.seorak`, "the state directory");
  if (lstatOrNull(directory)?.isSymbolicLink()) throw new Error("the state directory must not be a symbolic link");
  const tempRoot = absolute(options.tempRoot ?? defaultTempRoot(env), "the temp root");
  const configuredRoots = (options.configuredRoots ?? [tempRoot]).map((root) => absolute(root, "a configured root"));
  const lock = actionRunnerLockPath(directory);
  return { directory, home, tempRoot, configuredRoots, lock, audit: actionAuditPath(directory), remainders: actionRemaindersPath(directory) };
}

/**
 * The pid in the collector daemon's lease; null when there is no lease. The
 * daemon publishes its lease whole (a hard link to a finished file), so a
 * lease that is there and names no pid is not one it wrote, and the run
 * refuses rather than skip the ancestry check.
 */
export function daemonLeasePid(directory: string, home: string): number | null {
  const path = resolveCollectorLifecyclePaths(directory, { homeDir: home }).daemonOwner;
  const read = readRegularFile(path, 4_096);
  if (read.kind === "absent") return null;
  let pid: unknown = null;
  if (read.kind === "file") {
    try {
      pid = (JSON.parse(read.text) as { pid?: unknown } | null)?.pid;
    } catch {
      pid = null;
    }
  }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error("the collector daemon lease is there but names no pid, so the run cannot rule out running below the daemon");
  }
  return pid;
}

/**
 * True when `pid` is this run, its parent, or anywhere above them in `table`.
 * A reused pid that is an ancestor refuses too, which errs toward not running.
 */
export function isAncestor(pid: number, self: { pid: number; ppid: number }, table: readonly ProcessRecord[]): boolean {
  const parentOf = new Map(table.map((row) => [row.pid, row.ppid]));
  for (const start of [self.pid, self.ppid]) {
    const seen = new Set<number>();
    for (let at: number | undefined = start; at !== undefined && !seen.has(at); at = parentOf.get(at)) {
      if (at === pid) return true;
      seen.add(at);
    }
  }
  return false;
}

export async function processAliveFromTable(pid: number, startedAtMs: number): Promise<boolean> {
  const table = await readProcessTable(5_000, Date.now(), [pid]);
  // When the table cannot be read, the lock's run may still be going.
  if (table === null) return true;
  return table.some((row) => sameProcessInstance(row.pid, row.startedAtMs, pid, startedAtMs));
}

/**
 * The lock as it is: null when there is none; a record null when what is there
 * is not a lock this runner wrote; stats null when something is there that could
 * not even be looked at, which a run treats as held.
 */
export function readLock(path: string): { record: LockRecord | null; stats: Stats | null } | null {
  const read = readRegularFile(path, 4_096);
  if (read.kind === "absent") return null;
  if (read.kind === "other") return { record: null, stats: read.stats };
  try {
    const value = JSON.parse(read.text) as Partial<LockRecord> | null;
    if (typeof value?.pid === "number" && typeof value.startedAtMs === "number" && typeof value.token === "string") {
      return { record: { pid: value.pid, startedAtMs: value.startedAtMs, token: value.token }, stats: read.stats };
    }
  } catch {
    // Unreadable.
  }
  return { record: null, stats: read.stats };
}

function createLock(path: string, record: LockRecord): boolean {
  let descriptor: number;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    writeSync(descriptor, JSON.stringify(record));
  } finally {
    closeSync(descriptor);
  }
  return true;
}

/**
 * Whether the lock as read is held by a run still going: one whose process
 * is alive, something there that could not be looked at, or a lock this
 * runner did not write that was written within `LOCK_WRITE_GRACE_MS`.
 */
export async function heldByLiveRun(
  existing: { record: LockRecord | null; stats: Stats | null },
  processAlive: (pid: number, startedAtMs: number) => Promise<boolean>,
  nowMs: number,
): Promise<boolean> {
  if (existing.stats === null) return true;
  if (existing.record !== null) return await processAlive(existing.record.pid, existing.record.startedAtMs);
  return nowMs - existing.stats.mtimeMs < LOCK_WRITE_GRACE_MS;
}

/**
 * Take the lock; a lock whose writer is gone is replaced once. `held` when
 * `heldByLiveRun` says a live run holds it; `not_replaced` when no live run
 * was seen but the lock could not be replaced (removing it failed, or another
 * was written meanwhile).
 */
export async function acquireLock(
  path: string,
  record: LockRecord,
  processAlive: (pid: number, startedAtMs: number) => Promise<boolean>,
  nowMs: number,
): Promise<"taken" | "held" | "not_replaced"> {
  if (createLock(path, record)) return "taken";
  const existing = readLock(path);
  if (existing !== null) {
    if (await heldByLiveRun(existing, processAlive, nowMs)) return "held";
    // Remove only the lock that was read, never one written since; a lock held has stats.
    const stats = existing.stats!;
    const now = lstatOrNull(path);
    if (now !== null && now.ino === stats.ino && now.dev === stats.dev) {
      try {
        unlinkSync(path);
      } catch {
        return "not_replaced";
      }
    }
  }
  return createLock(path, record) ? "taken" : "not_replaced";
}

/** The run no longer holds its lock: another run replaced it. */
export class RunLockLostError extends Error {
  constructor() {
    super("the run no longer holds its lock");
    this.name = "RunLockLostError";
  }
}

export function releaseLock(path: string, token: string): void {
  const existing = readLock(path);
  if (existing?.record?.token !== token) return;
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}
