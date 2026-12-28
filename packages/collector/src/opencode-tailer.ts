/**
 * opencode-tailer.ts — passive daemon tailer over OpenCode 2.0+ SQLite state
 * (`~/.local/share/opencode/opencode.db`).
 *
 * Opens `opencode.db` strictly `{ readOnly: true }` via `DatabaseSync`, walks
 * `session_v2` and `session_message` from the persisted per-session `lastSeq`
 * watermark in `~/.seorak/opencode-tail.json`, and emits deterministic
 * `session.delta` + `session.integrity` once `time_idle` is set and >= 30m old.
 */
import {
  existsSync,
  mkdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { StatementSync } from "node:sqlite";
import { DatabaseSync } from "./sqlite.ts";
import {
  ABANDONED_THRESHOLD_MS,
  type AccountRef,
  type GitContext,
  type SessionEvent,
} from "@seorak/types";
import {
  canonicalizeConfigDir,
  registeredOpenCodeRoots,
} from "./accounts-registry.ts";
import {
  buildOpenCodeSessionIntegrity,
  openCodeSessionStart,
  initialOpenCodeSessionState,
  normalizeOpenCodeTimestamp,
  opencodeEventId,
  parseOpenCodeMessageRow,
  type OpenCodeMessageRow,
  type OpenCodePartRow,
  type OpenCodeModelTokens,
  type OpenCodeSessionMeta,
  type OpenCodeSessionState,
} from "./adapters/opencode.ts";
import { addReading, EndsOfTick, endsAQuarter, repoAtEnd } from "./adapters/passive.ts";
import {
  countsOf,
  sanitizeAgentVersion,
  sanitizeSessionId,
} from "./adapters/types.ts";
import { appendEvents, checkEmittable } from "./append.ts";
import { capturedSessions, forgetCapturedSessions, wentOnSince } from "./captured-sessions.ts";
import { EmitAllowlistError } from "./emit.ts";
import { awaitSteps } from "./git.ts";
import { positiveIntOr } from "./env-numbers.ts";
import { readTailedReceipt } from "./integrity/receipt.ts";
import { finiteNonNeg, isPlainObject } from "./json-guards.ts";
import { readLiveMachineFullState } from "./machine-hardware.ts";
import { collectorDir, resolveEventLogPathContext } from "./paths.ts";
import { diffAtEnd, noteEnd, noteRow, readDiffWhenQuiet } from "./tail-diff.ts";
import { countsByWireModel, HELD_CALL_LIMIT_MS, isLiveRow, isLocked, lateReceiptAt, readTailState, rollBack } from "./tail-state.ts";

const MAX_ROWS_PER_TICK = positiveIntOr(
  process.env.SEORAK_OPENCODE_MAX_ROWS_PER_TICK,
  500,
);
const LIVE_GRACE_MS = 30 * 60 * 1000;

export const OPENCODE_TAIL_STATE_VERSION = 1;

export interface OpenCodeTailSessionEntry extends OpenCodeSessionState {
  skip?: boolean;
}

export interface OpenCodeTailState {
  version: number;
  activatedAt: string;
  sessions: Record<string, OpenCodeTailSessionEntry>;
}

export interface OpenCodeTailOptions {
  /** Override OpenCode SQLite database path for hermetic tests. */
  dbPath?: string;
  /** Override watermark state file path (defaults to `<SEORAK_DIR>/opencode-tail.json`). */
  statePath?: string;
  /** Override collector state directory for event appends. */
  collectorDirectory?: string;
  /** Override current timestamp (ISO string or epoch ms). */
  nowIso?: string;
  nowMs?: number;
  /** Explicit activation timestamp for testing historical cutoffs. */
  activatedAt?: string;
  /** Ends the poll after the session it is at. The next poll reads the rest. */
  signal?: AbortSignal;
  /** Told when a session has rows left that the next poll can read at once. */
  onRowsLeft?: () => void;
  /** Told when rows wait for git or for the history. */
  onHeldUp?: () => void;
}

export function openCodeDatabasePath(): string {
  return (
    process.env.SEORAK_OPENCODE_DB ??
    join(homedir(), ".local", "share", "opencode", "opencode.db")
  );
}

export function openCodeTailEnabled(): boolean {
  return process.env.SEORAK_OPENCODE !== "0";
}

export function openCodeTailStatePath(directory: string = collectorDir()): string {
  return join(directory, "opencode-tail.json");
}

const VALID_GIT_CONTEXTS = new Set([
  "no-repo",
  "clean",
  "dirty-at-start",
  "detached",
  "no-remote",
]);

function readState(
  statePath: string,
  defaultActivatedAt: string,
): { state: OpenCodeTailState; reset: boolean } {
  const fresh = (): { state: OpenCodeTailState; reset: boolean } => ({
    state: {
      version: OPENCODE_TAIL_STATE_VERSION,
      activatedAt: defaultActivatedAt,
      sessions: {},
    },
    reset: true,
  });

  const parsed = readTailState(statePath);
  if (parsed === undefined) return fresh();

  if (
    parsed.version !== OPENCODE_TAIL_STATE_VERSION ||
    typeof parsed.activatedAt !== "string" ||
    !Number.isFinite(Date.parse(parsed.activatedAt)) ||
    !isPlainObject(parsed.sessions)
  ) {
    return fresh();
  }

  const sessions: Record<string, OpenCodeTailSessionEntry> = {};
  for (const [id, val] of Object.entries(parsed.sessions)) {
    const sessionId = sanitizeSessionId(id);
    if (!sessionId || !isPlainObject(val)) continue;
    if (typeof val.lastSeq !== "number" || !Number.isInteger(val.lastSeq) || val.lastSeq < -1) {
      continue;
    }
    const entry: OpenCodeTailSessionEntry = {
      sessionId,
      startEmitted: val.startEmitted === true,
      lastSeq: val.lastSeq,
      lastActivityAt: typeof val.lastActivityAt === "string" ? val.lastActivityAt : null,
      tokensByModel: countsByWireModel<OpenCodeModelTokens>(val.tokensByModel, [
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "cacheWriteTokens",
      ]),
      receipt: readTailedReceipt(val.receipt, val.lastSeq === -1),
    };
    if (val.lastSeq === -1) entry.countedOnce = true;
    else if (typeof val.countedOnce === "boolean") entry.countedOnce = val.countedOnce;
    if (val.skip === true) entry.skip = true;
    if (typeof val.directory === "string") entry.directory = val.directory;
    if (typeof val.startSha === "string" || val.startSha === null) {
      entry.startSha = val.startSha;
    }
    if (typeof val.startGitContext === "string" && VALID_GIT_CONTEXTS.has(val.startGitContext)) {
      entry.startGitContext = val.startGitContext as GitContext;
    }
    if (typeof val.inferredEndSeq === "number" && Number.isInteger(val.inferredEndSeq)) {
      entry.inferredEndSeq = val.inferredEndSeq;
    }
    sessions[sessionId] = entry;
  }

  return {
    state: {
      version: OPENCODE_TAIL_STATE_VERSION,
      activatedAt: parsed.activatedAt,
      sessions,
    },
    reset: false,
  };
}

function writeState(statePath: string, state: OpenCodeTailState): void {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({ ...state, version: OPENCODE_TAIL_STATE_VERSION }),
    { encoding: "utf8", flush: true },
  );
  renameSync(tmp, statePath);
}

/** Save the state, or log why it could not be saved. Returns whether it was. */
function persistState(statePath: string, state: OpenCodeTailState): boolean {
  try {
    writeState(statePath, state);
    return true;
  } catch (error) {
    console.error("[seorak/collector] opencode tail: state persist failed", error);
    return false;
  }
}

/** Databases whose failing read is already logged, so one that stays locked or
 *  unreadable logs once and not on every tick. A read that works clears it. */
const readFailureLogged = new Set<string>();

interface RawSessionV2Row {
  id?: unknown;
  directory?: unknown;
  version?: unknown;
  parent_id?: unknown;
  fork_session_id?: unknown;
  time_created?: unknown;
  time_updated?: unknown;
  time_idle?: unknown;
  idle_outcome?: unknown;
}

/** Reads every row of a query. An integer above 2^53 throws when it is read as a number,
 *  and would take the whole database with it, so it is rounded instead. */
function readRows(statement: StatementSync, ...values: (string | number)[]): unknown[] {
  statement.setReadBigInts(true);
  return statement.all(...values).map((row) =>
    Object.fromEntries(
      Object.entries(row as Record<string, unknown>).map(([name, value]) => [
        name,
        typeof value === "bigint" ? Number(value) : value,
      ]),
    ),
  );
}

function loadSessionsFromDatabase(
  db: DatabaseSync,
  fallbackIso: string,
): Map<string, OpenCodeSessionMeta> {
  const rows = readRows(db.prepare("SELECT * FROM session_v2")) as RawSessionV2Row[];
  const rawById = new Map<
    string,
    {
      directory: string;
      version: string;
      parentId?: string;
      forkedAt?: string;
      createdAt: string;
      updatedAt: string | null;
      idleAt: string | null;
      idleOutcome?: string;
    }
  >();

  for (const row of rows) {
    const id = sanitizeSessionId(row.id);
    if (!id) continue;
    const directory = typeof row.directory === "string" ? row.directory : "";
    const version = sanitizeAgentVersion(row.version);
    const parentId = sanitizeSessionId(row.parent_id);
    const createdAt = normalizeOpenCodeTimestamp(row.time_created) ?? fallbackIso;
    const updatedAt = normalizeOpenCodeTimestamp(row.time_updated);
    const idleAt = normalizeOpenCodeTimestamp(row.time_idle);
    const idleOutcome =
      typeof row.idle_outcome === "string" ? row.idle_outcome : undefined;

    rawById.set(id, {
      directory,
      version,
      ...(parentId !== undefined && parentId !== id ? { parentId } : {}),
      ...(sanitizeSessionId(row.fork_session_id) !== undefined ? { forkedAt: createdAt } : {}),
      createdAt,
      updatedAt,
      idleAt,
      ...(idleOutcome !== undefined ? { idleOutcome } : {}),
    });
  }

  const out = new Map<string, OpenCodeSessionMeta>();
  for (const [id, info] of rawById.entries()) {
    const meta: OpenCodeSessionMeta = {
      sessionId: id,
      directory: info.directory,
      agentVersion: info.version,
      ...(info.forkedAt !== undefined ? { forkedAt: info.forkedAt } : {}),
      createdAt: info.createdAt,
      updatedAt: info.updatedAt,
      idleAt: info.idleAt,
      ...(info.idleOutcome !== undefined ? { idleOutcome: info.idleOutcome } : {}),
    };

    if (info.parentId !== undefined) {
      meta.parentSessionId = info.parentId;
      const visited = new Set<string>([id]);
      let cursor: string | undefined = info.parentId;
      let rootId = info.parentId;
      let depth = 0;
      while (cursor !== undefined && !visited.has(cursor) && depth < 64) {
        visited.add(cursor);
        depth += 1;
        rootId = cursor;
        const parentRow = rawById.get(cursor);
        if (!parentRow) break;
        cursor = parentRow.parentId;
      }
      meta.rootSessionId = rootId;
      meta.depth = depth;
    }

    out.set(id, meta);
  }

  return out;
}

/** Reads the rows of a session behind `seq`, each with its blocks. */
type SelectMessages = (sessionId: string, seq: number) => OpenCodeMessageRow[];

/** 2.4.6 and newer keep the blocks of a reply in `session_part`, older ones in its row. */
function prepareSelectMessages(db: DatabaseSync): SelectMessages {
  const messages = db.prepare(
    "SELECT * FROM session_message WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
  );
  const hasParts =
    db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'session_part'").get() !== undefined;
  const parts = hasParts
    ? db.prepare("SELECT ordinal, data FROM session_part WHERE message_id = ? ORDER BY ordinal ASC")
    : undefined;
  return (sessionId, seq) => {
    const rows = readRows(messages, sessionId, seq, MAX_ROWS_PER_TICK) as OpenCodeMessageRow[];
    if (parts === undefined) return rows;
    return rows.map((row) =>
      row.type === "assistant" && typeof row.id === "string"
        ? { ...row, parts: readRows(parts, row.id) as OpenCodePartRow[] }
        : row,
    );
  };
}

/** Whether a fork copied this row from the session it was made of, where it is captured. */
function isForkCopy(row: OpenCodeMessageRow, meta: OpenCodeSessionMeta): boolean {
  if (meta.forkedAt === undefined) return false;
  const at = normalizeOpenCodeTimestamp(row.time_created);
  return at !== null && Date.parse(at) < Date.parse(meta.forkedAt);
}

/**
 * Whether an unfinished reply will not change any more. The next reply began or the
 * session went idle after it, so the program that wrote it is gone.
 */
function wasLeftUnfinished(
  rows: readonly OpenCodeMessageRow[],
  index: number,
  meta: OpenCodeSessionMeta,
): boolean {
  const later = rows.slice(index + 1);
  if (later.some((row) => row.type === "assistant" || row.type === "idle")) return true;
  const at = normalizeOpenCodeTimestamp(rows[index]!.time_created);
  return at !== null && meta.idleAt !== null && Date.parse(meta.idleAt) >= Date.parse(at);
}

/**
 * Earn the receipt again from the rows up to the watermark, for state that a build with
 * other counts, or none, left behind. The rows are parsed against a state of their own
 * and their events dropped: they are stored already.
 */
async function recountReceipt(
  selectMessages: SelectMessages,
  meta: OpenCodeSessionMeta,
  entry: OpenCodeTailSessionEntry,
): Promise<void> {
  const counted = { ...initialOpenCodeSessionState(meta.sessionId), startEmitted: true };
  for (let seq = -1; seq < entry.lastSeq; ) {
    const rows = selectMessages(meta.sessionId, seq);
    if (rows.length === 0) break;
    for (const row of rows) {
      if (row.seq > entry.lastSeq || isForkCopy(row, meta)) continue;
      parseOpenCodeMessageRow(row, meta, counted, true);
    }
    seq = rows.at(-1)!.seq;
    await nextTurn(); // the dashboard is answered between two parts
  }
  entry.receipt = counted.receipt;
}

/**
 * A session's totals, counted again from the rows that were read. "rows gone" when some of
 * them are: together they held at least what was counted before. Undefined when they cannot
 * be read now. What a reply says and does is left in the database.
 */
function recountTokens(
  db: DatabaseSync,
  meta: OpenCodeSessionMeta,
  before: OpenCodeSessionState,
): Record<string, OpenCodeModelTokens> | "rows gone" | undefined {
  try {
    const rows = readRows(
      db.prepare(
        `SELECT seq, type, time_created,
           CASE WHEN json_valid(data) THEN json_remove(data, '$.content', '$.parts') END AS data
         FROM session_message WHERE session_id = ? AND seq <= ? ORDER BY seq ASC`,
      ),
      meta.sessionId,
      before.lastSeq,
    ) as OpenCodeMessageRow[];
    const totalsOf = (counted: OpenCodeMessageRow[]) => {
      const recount = initialOpenCodeSessionState(meta.sessionId);
      for (const row of counted) parseOpenCodeMessageRow(row, meta, recount, true);
      return recount.tokensByModel;
    };
    const whole = totalsOf(rows);
    const complete = Object.entries(before.tokensByModel).every(([model, counted]) =>
      (Object.keys(counted) as (keyof OpenCodeModelTokens)[]).every(
        (field) => (countsOf(whole, model)?.[field] ?? 0) >= counted[field],
      ),
    );
    return complete ? totalsOf(rows.filter((row) => !isForkCopy(row, meta))) : "rows gone";
  } catch {
    return undefined;
  }
}

/** When OpenCode last wrote to the session, or -Infinity when it does not say. */
function updatedMs(meta: OpenCodeSessionMeta): number {
  return meta.updatedAt === null ? -Infinity : Date.parse(meta.updatedAt);
}

export async function pollOpenCodeOnce(
  options: OpenCodeTailOptions = {},
): Promise<number> {
  const dbPath = options.dbPath ?? openCodeDatabasePath();
  if (!existsSync(dbPath)) return 0;

  const stop = options.signal ?? new AbortController().signal;
  const nowMs =
    options.nowMs ??
    (options.nowIso !== undefined ? Date.parse(options.nowIso) : Date.now());
  const nowIso =
    options.nowIso ?? new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();

  const targetCollectorDir = options.collectorDirectory ?? collectorDir();
  const statePath = options.statePath ?? openCodeTailStatePath(targetCollectorDir);
  const logPaths = resolveEventLogPathContext(targetCollectorDir);
  const openCodeAccountRef: AccountRef | undefined = (() => {
    const registered = registeredOpenCodeRoots(targetCollectorDir);
    if (registered.length === 0) return undefined;
    try {
      const canonicalDbDir = canonicalizeConfigDir(dirname(dbPath));
      for (const profile of registered) {
        if (canonicalizeConfigDir(profile.configDir) === canonicalDbDir) {
          return profile.accountRef;
        }
      }
    } catch {
      // Ignore path canonicalization failure.
    }
    return undefined;
  })();

  const defaultActivatedAt =
    options.activatedAt ??
    (options.dbPath !== undefined ? "1970-01-01T00:00:00.000Z" : nowIso);

  const { state, reset } = readState(statePath, defaultActivatedAt);
  const activatedAtMs = Date.parse(state.activatedAt);
  // A reset is saved before anything that can end the tick early. Left unsaved, it
  // would mint a later activation on every such tick, until the cutoff has moved
  // past sessions that were live at the first one.
  let dirty = reset && !persistState(statePath, state);
  if (reset) forgetCapturedSessions(statePath);
  if (reset && !dirty) {
    console.warn(
      "[seorak/collector] opencode tail: state reset, idle sessions that were never captured are left out",
    );
  }

  let db: DatabaseSync | undefined;
  let sessions: Map<string, OpenCodeSessionMeta>;
  const messagesBySession = new Map<string, OpenCodeMessageRow[]>();
  try {
    const readOnlyOptions = {
      readOnly: true,
    } as unknown as ConstructorParameters<typeof DatabaseSync>[1];
    db = new DatabaseSync(dbPath, readOnlyOptions);
    sessions = loadSessionsFromDatabase(db, nowIso);
    const selectMessages = prepareSelectMessages(db);

    for (const [sessionId, meta] of sessions.entries()) {
      let entry = state.sessions[sessionId];
      if (!entry) {
        const refIso = meta.updatedAt ?? meta.createdAt;
        const refMs = Date.parse(refIso);
        const idle =
          !Number.isFinite(activatedAtMs) ||
          (Number.isFinite(refMs) && refMs < activatedAtMs - LIVE_GRACE_MS);
        let unread = false;
        if (idle) {
          // Captured before the state was lost. When it is resumed it is no longer idle, and
          // is read again from its first row: the ids of its events are the same, so nothing
          // is stored twice.
          const captured = capturedSessions(statePath, targetCollectorDir, "opencode", (id) =>
            opencodeEventId(id, "start"),
          );
          unread = wentOnSince(captured.get(sessionId), refMs);
          if (captured.has(sessionId) && !unread) continue;
        }
        entry = idle && !unread
          ? { ...initialOpenCodeSessionState(sessionId), skip: true }
          : initialOpenCodeSessionState(sessionId);
        state.sessions[sessionId] = entry;
        dirty = true;
      }
      if (entry.skip) continue;
      const rows = selectMessages(sessionId, entry.lastSeq);
      messagesBySession.set(sessionId, rows);
      if (rows.length > 0 && entry.countedOnce === undefined) {
        const recounted = recountTokens(db, meta, entry);
        if (recounted !== undefined) {
          entry.countedOnce = recounted !== "rows gone";
          if (recounted !== "rows gone") entry.tokensByModel = recounted;
          dirty = true;
        }
      }
      const receiptDue = rows.length > 0 || entry.inferredEndSeq !== entry.lastSeq;
      if (entry.receipt === null && receiptDue) {
        await recountReceipt(selectMessages, meta, entry);
        dirty = true;
      }
    }
    readFailureLogged.delete(dbPath);
  } catch (error) {
    if (isLocked(error)) options.onHeldUp?.();
    if (!readFailureLogged.has(dbPath)) {
      readFailureLogged.add(dbPath);
      console.error(
        `[seorak/collector] opencode tail: database read failed, leaving cursors put: ${(error as Error).message}`,
      );
    }
    return 0;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only handle.
    }
  }

  let emitted = 0;
  let rowsLeft = false;
  const ends = new EndsOfTick();

  for (const [sessionId, meta] of sessions.entries()) {
    if (options.signal?.aborted) break;
    const entry = state.sessions[sessionId];
    if (!entry || entry.skip) continue;

    const rows = messagesBySession.get(sessionId) ?? [];
    const conversation = `${dbPath}:${sessionId}`;
    // The time of an unfinished reply that the cursor stays in front of.
    let heldMs: number | undefined;
    let heldRow: OpenCodeMessageRow | undefined;

    if (!entry.startEmitted || rows.length > 0) {
      const beforeBatch = structuredClone(entry);
      const batch: SessionEvent[] = [];
      let pendingTokens: SessionEvent | null = null;
      let committedSeq = entry.lastSeq;
      let startInBatch = false;

      if (!entry.startEmitted) {
        const start = await awaitSteps(openCodeSessionStart(meta, entry, stop));
        if (start === null) {
          options.onHeldUp?.();
          continue; // the next tick begins it
        }
        let startCandidate = start;
        if (openCodeAccountRef !== undefined && startCandidate.accountRef === undefined) {
          startCandidate = { ...startCandidate, accountRef: openCodeAccountRef };
        }
        if (
          startCandidate.startedIntoFullMachine === undefined &&
          isLiveRow(startCandidate.at, nowMs)
        ) {
          const startedIntoFullMachine = readLiveMachineFullState();
          if (startedIntoFullMachine !== undefined) {
            startCandidate = { ...startCandidate, startedIntoFullMachine };
          }
        }
        try {
          checkEmittable(startCandidate);
          batch.push(startCandidate);
          startInBatch = true;
          entry.startEmitted = true;
          if (entry.lastActivityAt === null) {
            entry.lastActivityAt = meta.createdAt;
          }
        } catch (error) {
          rollBack(entry, beforeBatch);
          console.error(
            `[seorak/collector] opencode tail: session.start refused: ${(error as Error).message}`,
          );
          continue;
        }
      }

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (typeof row.seq !== "number" || !Number.isInteger(row.seq)) continue;
        if (isForkCopy(row, meta)) {
          committedSeq = row.seq;
          continue;
        }
        const beforeRow = structuredClone(entry);
        let parsed = parseOpenCodeMessageRow(row, meta, entry);

        if (parsed.unfinished) {
          const rowMs = Date.parse(entry.lastActivityAt ?? meta.createdAt);
          const givenUp = nowMs - Math.max(rowMs, updatedMs(meta)) >= HELD_CALL_LIMIT_MS;
          if (!givenUp && !wasLeftUnfinished(rows, i, meta)) {
            rollBack(entry, beforeRow);
            heldMs = rowMs;
            heldRow = row;
            break;
          }
          parsed = parseOpenCodeMessageRow(row, meta, entry, true);
          // Should it complete all the same, the next reply brings its tokens along.
          if (i === rows.length - 1 && entry.countedOnce === true) delete entry.countedOnce;
        }

        const accepted: SessionEvent[] = [];
        let rowTokens: SessionEvent | null = pendingTokens;
        let refused = false;

        for (const event of parsed.events) {
          if (event.kind === "session.tokens") {
            rowTokens = event;
            continue;
          }
          try {
            checkEmittable(event);
          } catch (error) {
            if (error instanceof EmitAllowlistError) {
              console.error(`[seorak/collector] opencode tail: ${error.message}`);
              continue;
            }
            refused = true;
            break;
          }
          accepted.push(event);
        }

        if (refused) {
          rollBack(entry, beforeRow);
          break;
        }

        if (endsAQuarter(pendingTokens, rowTokens)) addReading(batch, pendingTokens, "opencode");
        batch.push(...accepted);
        pendingTokens = rowTokens;
        // Before the first row, the activity is that of a session without one.
        const at = entry.lastSeq < 0 ? null : beforeRow.lastActivityAt;
        noteRow(conversation, { at, edits: beforeRow.receipt?.editCalls }, entry.lastActivityAt);
        committedSeq = row.seq;
      }

      addReading(batch, pendingTokens, "opencode");

      if (batch.length > 0) {
        try {
          await appendEvents(
            batch,
            logPaths,
            openCodeAccountRef !== undefined
              ? { fallbackAccountRef: openCodeAccountRef }
              : undefined,
          );
        } catch (error) {
          rollBack(entry, beforeBatch);
          console.error("[seorak/collector] opencode tail: append failed", error);
          options.onHeldUp?.();
          continue;
        }
        emitted += batch.length;
      }

      if (committedSeq !== beforeBatch.lastSeq || startInBatch) {
        entry.lastSeq = committedSeq;
        dirty = true;
      }
      if (rows.length === MAX_ROWS_PER_TICK && committedSeq !== beforeBatch.lastSeq) {
        rowsLeft = true;
        await nextTurn(); // also after a batch without an event, which waited for nothing
      }
    }

    // Inferred idle completion once every finished row is read and the session has been
    // quiet for 30 minutes. OpenCode dates the end of a turn in `time_idle`, but a session
    // that was killed never gets one, and an older date stays there while the next turn
    // runs. An unfinished reply cannot put the end off for good: the cursor stays in
    // front of it, so a call that was only slow is still tailed later.
    const drainedAll = heldMs !== undefined || rows.length < MAX_ROWS_PER_TICK;
    if (
      drainedAll &&
      entry.startEmitted &&
      entry.inferredEndSeq !== entry.lastSeq
    ) {
      const rowMs = Math.max(
        Date.parse(entry.lastActivityAt ?? meta.createdAt),
        heldMs ?? -Infinity,
      );
      const activeMs = Math.max(rowMs, updatedMs(meta));
      const idleMs = meta.idleAt === null ? -Infinity : Date.parse(meta.idleAt);
      const killed = heldMs !== undefined || idleMs < Date.parse(entry.lastActivityAt ?? meta.createdAt);
      const quietMs = nowMs - Math.max(activeMs, idleMs);
      const cwd = entry.directory ?? meta.directory;
      const tailed = { sessionId: meta.sessionId, cwd, edits: entry.receipt?.editCalls, open: killed };
      await readDiffWhenQuiet(conversation, entry.lastSeq, tailed, quietMs, {
        nowMs,
        signal: options.signal,
      });
      if (quietMs >= ABANDONED_THRESHOLD_MS) {
        // The last row of a killed session does not say when it ended. Found late, it gets no
        // delta, because the commits since are not all its own.
        const foundLate = killed && quietMs >= ABANDONED_THRESHOLD_MS + LIVE_GRACE_MS;
        const endAt = nowIso;
        const idleEvents: SessionEvent[] = [];
        const asked = await awaitSteps(
          repoAtEnd(
            cwd,
            sessionId,
            foundLate
              ? undefined
              : {
                  sessionId,
                  eventId: opencodeEventId(sessionId, `delta:${entry.lastSeq}`),
                  at: endAt,
                  ...(entry.startSha !== undefined ? { startSha: entry.startSha } : {}),
                  ...(entry.startGitContext !== undefined
                    ? { startGitContext: entry.startGitContext }
                    : {}),
                  // `time_updated` can move without a turn, so it does not date the end.
                  quietSinceMs: Math.max(rowMs, idleMs),
                  open: killed,
                },
            ends,
            stop,
          ),
        );
        if (asked === null) continue; // the next tick ends it
        const { repo, delta } = asked;
        if (delta !== undefined) idleEvents.push(delta);
        // What the unfinished reply did so far was done. An edit in it stands behind any
        // check before it.
        const settled = heldRow === undefined ? entry : structuredClone(entry);
        if (heldRow !== undefined) parseOpenCodeMessageRow(heldRow, meta, settled, true);
        const receiptAt = foundLate
          ? lateReceiptAt(nowMs - quietMs, entry.inferredEndSeq !== undefined)
          : endAt;
        const integrity = buildOpenCodeSessionIntegrity(
          sessionId,
          entry.lastSeq,
          receiptAt,
          settled,
          repo,
          diffAtEnd(conversation, entry.lastSeq, tailed),
        );
        if (integrity !== null) idleEvents.push(integrity);

        const validIdle: SessionEvent[] = [];
        for (const ev of idleEvents) {
          try {
            checkEmittable(ev);
            validIdle.push(ev);
          } catch (error) {
            console.error(
              `[seorak/collector] opencode idle event refused: ${(error as Error).message}`,
            );
          }
        }
        if (validIdle.length > 0 || idleEvents.length === 0) {
          try {
            await appendEvents(validIdle, logPaths);
            entry.inferredEndSeq = entry.lastSeq;
            noteEnd(conversation, entry.lastSeq, tailed, quietMs);
            emitted += validIdle.length;
            dirty = true;
          } catch (error) {
            console.error("[seorak/collector] opencode tail: idle append failed", error);
          }
        }
      }
    }
  }

  // Not while the cursors cannot be saved: the next poll would read the same rows again.
  const saved = !dirty || persistState(statePath, state);
  if (rowsLeft) (saved ? options.onRowsLeft : options.onHeldUp)?.();

  return emitted;
}
