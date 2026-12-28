import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import {
  acknowledgedEventLogPath,
  resolveEventLogPathContext,
  type EventLogPathContext,
} from "./paths.ts";

/** Healthy collectors roll over after both consumers acknowledge 16 MiB. */
export const EVENT_LOG_COMPACTION_BYTES = 16 * 1024 * 1024;
const LOCK_RETRY_MS = 10;
const LOCK_WAIT_MS = 5_000;
/** How old a lock that names no process has to be before others may take it. */
const LOCK_STALE_MS = 1_000;
/** Only of a lock older than this is it asked whether its owner's process id belongs to
 *  another program now. Whoever holds one is done in milliseconds, but for a rollover. */
const LOCK_ASK_MS = 15_000;
/** How long the name of an owner file counts while the file has no text. */
const LOCK_OWNER_NAME_MS = 30_000;
/** How much of the end of the log a writer reads before it appends. */
const EVENT_LOG_TAIL_BYTES = 64 * 1024;
/** The largest process id a system can give. `process.kill` throws for one beyond it. */
const LARGEST_PID = 0x7fff_ffff;
const LOCK_OWNER_PREFIX = "owner-";
const LOCK_OWNER_SUFFIX = ".json";

/** What a lock needs of the paths: its folder, and the folder that one is made in. */
type LockPaths = Pick<EventLogPathContext, "directory" | "lock">;

interface LockOwner {
  version: 1;
  pid: number;
  token: string;
  at: number;
}

export interface EventLogLockOptions {
  waitMs?: number;
  retryMs?: number;
  staleMs?: number;
}

export class EventLogLockTimeoutError extends Error {
  readonly lockPath: string;
  readonly waitMs: number;

  constructor(lockPath: string, waitMs: number) {
    super("timed out waiting for the local event-log writer");
    this.name = "EventLogLockTimeoutError";
    this.lockPath = lockPath;
    this.waitMs = waitMs;
  }
}

const localLockTails = new Map<string, Promise<void>>();

/**
 * Collapse same-process contenders before they reach the filesystem mutex.
 * Hook processes still coordinate through the durable lock, while daemon
 * bursts avoid a polling herd whose unlucky tail can exceed the hook budget.
 */
async function serializeLocally<T>(
  lockPath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = localLockTails.get(lockPath) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => turn);
  localLockTails.set(lockPath, tail);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (localLockTails.get(lockPath) === tail) {
      localLockTails.delete(lockPath);
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function pidOrNull(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= LARGEST_PID
    ? (value as number)
    : null;
}

function ownerPid(value: unknown): number | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return pidOrNull((value as { pid?: unknown }).pid);
}

/**
 * The text of an owner file says whose it is. Until it is written the name does,
 * so an owner is known from the moment its file exists. The dot after the
 * process id keeps that name apart from an older collector's `owner-<uuid>.json`,
 * which can begin with digits. A power cut can leave a name without its text, so
 * the name counts only for a while.
 */
async function readOwnerPid(path: string): Promise<number | null> {
  try {
    return ownerPid(JSON.parse(await readFile(path, "utf8")));
  } catch {
    const named = /^owner-([1-9]\d*)\./.exec(basename(path));
    if (named === null) return null;
    const ageMs = await pathAgeMs(path);
    return ageMs === null || ageMs > LOCK_OWNER_NAME_MS ? null : pidOrNull(Number(named[1]));
  }
}

/**
 * Asks once in a wait, however often it is called, whether the process id of a lock's owner
 * belongs to somebody else now. The answer takes a run of `ps`, which holds up everything
 * else in this process. False when it cannot be known, so that the owner counts as alive.
 */
function ownerIdReader(): (pid: number, ownerPath: string) => Promise<boolean> {
  let asked = false;
  let reused: string | undefined;
  return async (pid, ownerPath) => {
    // With the number, because an older collector's lock is a file whose path never changes.
    const owner = `${pid} ${ownerPath}`;
    if (asked) return owner === reused;
    const signed = await stat(ownerPath).catch(() => null);
    if (signed === null || Date.now() - signed.mtimeMs <= LOCK_ASK_MS) return false;
    asked = true;
    // Loaded here, so that no hook pays for it at its start.
    const { pidReuseReader } = await import("./session-pid.ts");
    if (pidReuseReader()(pid, signed.mtimeMs)) reused = owner;
    return owner === reused;
  };
}

/** A time in the future is as old as it is far away: the clock was set back since. */
async function pathAgeMs(path: string): Promise<number | null> {
  try {
    return Math.abs(Date.now() - (await stat(path)).mtimeMs);
  } catch {
    return null;
  }
}

async function removeLockDirectory(
  lockPath: string,
  entries: readonly string[],
): Promise<boolean> {
  let removedEntry = false;
  for (const entry of entries) {
    try {
      await unlink(join(lockPath, entry));
      removedEntry = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      // A folder in here is not Seorak's, so it is put aside with all it holds. By
      // its own name: a successor's lock has no entry of that name to lose.
      try {
        if (!(await lstat(join(lockPath, entry))).isDirectory()) return false;
        await rename(join(lockPath, entry), `${lockPath}.${randomUUID()}.aside`);
        removedEntry = true;
      } catch {
        return false;
      }
    }
  }
  // Another recovery may have removed the observed owner and a successor may
  // already occupy the canonical directory. Never rmdir that successor.
  if (entries.length > 0 && !removedEntry) return false;
  try {
    await rmdir(lockPath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * Recover only a demonstrably dead owner, also when another program has its
 * process id now, or a lock that has named no process
 * for longer than the abandonment window. Age alone never licenses stealing
 * from a live PID: event-log rollover can legitimately outlast any window. A
 * maker that was held up before it signed can lose its folder here, and
 * claimLock lets it notice that before it works.
 *
 * A legacy file lock from pre-token collectors remains readable for a safe
 * cutover. It is removed only after its PID is dead (or malformed and stale).
 */
async function recoverAbandonedLock(
  lockPath: string,
  staleMs: number,
  idWasReused: ReturnType<typeof ownerIdReader>,
): Promise<boolean> {
  const isHeldBy = async (pid: number, ownerPath: string): Promise<boolean> =>
    isProcessAlive(pid) && !(await idWasReused(pid, ownerPath));
  let lockStat;
  try {
    // The lock itself, never what it leads to: a link is no lock that Seorak made.
    lockStat = await lstat(lockPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }

  if (!lockStat.isDirectory()) {
    const pid = lockStat.isSymbolicLink() ? null : await readOwnerPid(lockPath);
    if (pid !== null) {
      if (await isHeldBy(pid, lockPath)) return false;
      try {
        await unlink(lockPath);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
    }
    if (Math.abs(Date.now() - lockStat.mtimeMs) <= staleMs) return false;
    try {
      await unlink(lockPath);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  let entries: string[];
  try {
    entries = await readdir(lockPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }

  let sawDeadOwner = false;
  for (const entry of entries) {
    const ownerPath = join(lockPath, entry);
    const pid = await readOwnerPid(ownerPath);
    if (pid === null) continue;
    if (await isHeldBy(pid, ownerPath)) return false;
    sawDeadOwner = true;
  }
  if (!sawDeadOwner) {
    const ageMs = await pathAgeMs(lockPath);
    if (ageMs === null) return true;
    if (ageMs <= staleMs) return false;
  }
  return removeLockDirectory(lockPath, entries);
}

/**
 * Make the lock folder, sign it, and only then look whether the lock is ours. It
 * is when our file is the only one in the folder. Whoever was held up between
 * making and signing may find that its folder was taken away, or that it has
 * signed its successor's. It then takes its own file back and answers false.
 * Every process signs before it looks, so of two in one folder at least one
 * sees the other.
 */
async function claimLock(lockPath: string, owner: LockOwner): Promise<string | null> {
  const ownerName = `${LOCK_OWNER_PREFIX}${owner.pid}.${owner.token}${LOCK_OWNER_SUFFIX}`;
  const ownerPath = join(lockPath, ownerName);
  try {
    await mkdir(lockPath, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return null;
  }
  let alone = false;
  try {
    const handle = await open(ownerPath, "wx", 0o600);
    try {
      // Deliberately not fsynced. Contenders read the owner through the page
      // cache, so it is visible the moment the write returns, crashed process
      // or not. Only a power loss can lose it, and recovery already treats an
      // empty or missing owner as abandoned after half a minute at most, which
      // after a reboot has in practice already passed. On macOS this sync was
      // an F_FULLFSYNC, about 6 ms per append and stronger than the plain
      // fsync SQLite gives the event it guards.
      await handle.writeFile(JSON.stringify(owner), "utf8");
    } finally {
      await handle.close();
    }
    // Only owners count. Some disks put a file of their own beside each new one.
    const owners = (await readdir(lockPath)).filter((name) => name.startsWith(LOCK_OWNER_PREFIX));
    alone = owners.length === 1 && owners[0] === ownerName;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally {
    if (!alone) {
      await unlink(ownerPath).catch(() => {});
      await rmdir(lockPath).catch(() => {});
    }
  }
  return alone ? ownerPath : null;
}

async function acquireLock(
  paths: LockPaths,
  options: EventLogLockOptions,
): Promise<{ ownerPath: string }> {
  const waitMs = Math.max(0, options.waitMs ?? LOCK_WAIT_MS);
  const retryMs = Math.max(1, options.retryMs ?? LOCK_RETRY_MS);
  const staleMs = Math.max(0, options.staleMs ?? LOCK_STALE_MS);
  // Not the clock on the wall, which can be set back while a hook waits.
  const deadline = performance.now() + waitMs;
  const idWasReused = ownerIdReader();
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });

  for (let late = false; ; ) {
    const ownerPath = await claimLock(paths.lock, {
      version: 1,
      pid: process.pid,
      token: randomUUID(),
      at: Date.now(),
    });
    if (ownerPath !== null) return { ownerPath };
    const freed = await recoverAbandonedLock(paths.lock, staleMs, idWasReused);
    // Whoever frees the lock when its time is up may try once more, not for ever.
    if (performance.now() >= deadline) {
      if (late || !freed) throw new EventLogLockTimeoutError(paths.lock, waitMs);
      late = true;
    }
    if (!freed) await delay(retryMs);
  }
}

/**
 * Token-specific cleanup cannot remove a successor lock. If stale recovery
 * replaced this owner's directory, its token path is absent and rmdir refuses
 * to remove the non-empty replacement.
 */
async function releaseLock(
  lockPath: string,
  ownerPath: string,
): Promise<void> {
  try {
    await unlink(ownerPath);
  } catch (error) {
    // A missing token means stale recovery already superseded this owner.
    // Its replacement is not ours to remove.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    await rmdir(lockPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
  }
}

export async function withEventLogLock<T>(
  paths: LockPaths,
  operation: () => Promise<T>,
  options: EventLogLockOptions = {},
): Promise<T> {
  return serializeLocally(paths.lock, async () => {
    const ownership = await acquireLock(paths, options);
    try {
      return await operation();
    } finally {
      await releaseLock(paths.lock, ownership.ownerPath);
    }
  });
}

/** The end of the log: its last whole lines, and what a write that was cut short left after them. */
export interface EventLogTail {
  lines: string;
  cut: Buffer;
}

/** A log that is missing or cannot be read has no end. The append that follows reports the second. */
export function readEventLogTail(path: string): EventLogTail {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, "r");
    const { size } = fstatSync(descriptor);
    const buffer = Buffer.alloc(Math.min(size, EVENT_LOG_TAIL_BYTES));
    const read = readSync(descriptor, buffer, 0, buffer.length, size - buffer.length);
    const bytes = buffer.subarray(0, read);
    const end = bytes.lastIndexOf("\n") + 1;
    return { lines: bytes.toString("utf8", 0, end), cut: bytes.subarray(end) };
  } catch {
    return { lines: "", cut: Buffer.alloc(0) };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/**
 * Append whole lines. What a writer needs under the lock and before its lines,
 * it does in `text`, which is given the end of the log. A line that a full disk
 * cut is finished when the text begins with it. Otherwise the text starts on a
 * line of its own, so that a cut line never takes the next event with it.
 */
export async function appendEventLine(
  text: string | ((tail: EventLogTail) => string),
  paths: EventLogPathContext = resolveEventLogPathContext(),
  lockOptions: EventLogLockOptions = {},
): Promise<void> {
  await withEventLogLock(
    paths,
    async () => {
      const tail = readEventLogTail(paths.events);
      appendAfterTail(paths, tail, typeof text === "string" ? text : text(tail));
    },
    lockOptions,
  );
}

/** Under the lock, and synchronous, so that a process does as little as it can between the
 *  commit in the history and the line that repeats it. */
function appendAfterTail(paths: EventLogPathContext, { cut }: EventLogTail, text: string): void {
  if (text === "") return;
  const bytes = Buffer.from(text, "utf8");
  const finishesCut = bytes.subarray(0, cut.length).equals(cut);
  appendFileSync(
    paths.events,
    finishesCut ? bytes.subarray(cut.length) : Buffer.concat([Buffer.from("\n"), bytes]),
    { mode: 0o600 },
  );
}

export async function readEventLogGeneration(
  paths: EventLogPathContext = resolveEventLogPathContext(),
): Promise<number> {
  try {
    const value = Number((await readFile(paths.generation, "utf8")).trim());
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

async function writeEventLogGeneration(
  paths: EventLogPathContext,
  generation: number,
): Promise<void> {
  const temporary = `${paths.generation}.${randomUUID()}.tmp`;
  await writeFile(temporary, String(generation), {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  try {
    await rename(temporary, paths.generation);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function recoverAcknowledgedGenerationsUnlocked(
  paths: EventLogPathContext,
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(paths.directory);
  } catch {
    return 0;
  }
  const acknowledged = names
    .map((name) => {
      const match = /^events\.acknowledged\.(\d+)\.jsonl$/.exec(name);
      return match ? Number(match[1]) : null;
    })
    .filter(
      (generation): generation is number =>
        generation !== null && Number.isSafeInteger(generation),
    )
    .sort((left, right) => left - right);
  if (acknowledged.length === 0) return 0;

  const newest = acknowledged.at(-1)!;
  const current = await readEventLogGeneration(paths);
  if (newest > current) await writeEventLogGeneration(paths, newest);
  for (const generation of acknowledged) {
    await unlink(acknowledgedEventLogPath(paths, generation)).catch(() => {});
  }
  return acknowledged.length;
}

/**
 * Complete cleanup after a process died between rotating an acknowledged file
 * and removing it. These archives are named only while both durable consumers
 * are exactly at EOF, so recovery never guesses whether data was consumed.
 */
export async function recoverAcknowledgedEventLogs(): Promise<number> {
  const paths = resolveEventLogPathContext();
  return withEventLogLock(paths, () =>
    recoverAcknowledgedGenerationsUnlocked(paths),
  );
}

export async function eventLogNeedsCompaction(
  minimumBytes: number = EVENT_LOG_COMPACTION_BYTES,
): Promise<boolean> {
  const paths = resolveEventLogPathContext();
  try {
    return (await stat(paths.events)).size >= minimumBytes;
  } catch {
    return false;
  }
}

export interface EventLogCompactionResult {
  compacted: boolean;
  bytesReclaimed: number;
  generation: number;
  reason?: "below-threshold" | "shipping-behind" | "attribution-behind" | "lines-owed";
}

/**
 * Rotate only when shipping and attribution have both acknowledged the exact
 * current EOF. Hooks share the same short-lived lock, so no append can land in
 * the retired generation after that proof. Offsets intentionally remain at the
 * prior EOF: both readers already implement shrink recovery and reset to zero
 * before consuming the new generation.
 */
export async function compactAcknowledgedEventLog(options: {
  shippingOffset: number;
  attributionOffset: number;
  minimumBytes?: number;
  /** The lines that stored events are owed. No later log gets them, so this one does, and it
   *  rolls over once both have read them. */
  linesOwed?: (tail: EventLogTail, paths: EventLogPathContext) => string;
  /** Test hook invoked immediately after rotating the retired log aside. */
  afterRotate?: () => void | Promise<void>;
}): Promise<EventLogCompactionResult> {
  const paths = resolveEventLogPathContext();
  return withEventLogLock(paths, async () => {
    await recoverAcknowledgedGenerationsUnlocked(paths);
    const generation = await readEventLogGeneration(paths);
    const minimumBytes =
      options.minimumBytes ?? EVENT_LOG_COMPACTION_BYTES;
    let size: number;
    try {
      size = (await stat(paths.events)).size;
    } catch {
      return { compacted: false, bytesReclaimed: 0, generation };
    }
    if (size < minimumBytes) {
      return {
        compacted: false,
        bytesReclaimed: 0,
        generation,
        reason: "below-threshold",
      };
    }
    if (options.shippingOffset !== size) {
      return {
        compacted: false,
        bytesReclaimed: 0,
        generation,
        reason: "shipping-behind",
      };
    }
    if (options.attributionOffset !== size) {
      return {
        compacted: false,
        bytesReclaimed: 0,
        generation,
        reason: "attribution-behind",
      };
    }
    const tail = readEventLogTail(paths.events);
    const owed = options.linesOwed?.(tail, paths) ?? "";
    if (owed !== "") {
      appendAfterTail(paths, tail, owed);
      return { compacted: false, bytesReclaimed: 0, generation, reason: "lines-owed" };
    }

    const nextGeneration = generation + 1;
    const acknowledgedPath = acknowledgedEventLogPath(
      paths,
      nextGeneration,
    );
    await rename(paths.events, acknowledgedPath);
    await options.afterRotate?.();
    // Every byte in acknowledgedPath is already acknowledged by both durable
    // consumers, and acknowledgedPath is the durable commit marker for
    // nextGeneration. Never unlink paths.events or move acknowledgedPath back
    // over it: a concurrent writer may have already appended new events there,
    // and recoverAcknowledgedEventLogs deterministically finishes generation
    // advancement and cleanup if a later step fails.
    await writeEventLogGeneration(paths, nextGeneration);
    try {
      await writeFile(paths.events, "", {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await unlink(acknowledgedPath).catch(() => {});
    return {
      compacted: true,
      bytesReclaimed: size,
      generation: nextGeneration,
    };
  });
}
