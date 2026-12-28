import {
  createCipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { gzipSync } from "node:zlib";
import {
  canonicalCompactSyncBatchJson,
  type CompactSyncArchive,
  type CompactSyncBatch,
  type CompactSyncHour,
  type CompactSyncLiveTransition,
  type CompactSyncSession,
  type RunVerificationStatus,
  type SessionIntegrityEvent,
  parseCompactSyncBatch,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import type { LocalSyncCandidate, LocalSyncRows } from "../local-sync-store.ts";
import { isNewerByAtAndId } from "../local-readings/row-order.ts";
import { storedTime } from "../local-store/event-time.ts";
import { openLocalHistory, type LocalHourRow } from "../local-store.ts";
import { archiveKeyReplacedPath, localArchiveKeyPath, localHistoryDatabasePath } from "../paths.ts";

function loadArchiveKey(directory?: string): Buffer {
  const path = localArchiveKeyPath(directory);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const found = lstatSync(path, { throwIfNoEntry: false });
  // A full disk or a crash can leave the file without a key in it. An empty file opens no
  // archive, so it gets a key now. A file that holds anything is never written to.
  if (found === undefined || (found.isFile() && found.size === 0)) {
    if (archivesWereSent(directory)) {
      writeFileSync(archiveKeyReplacedPath(directory), new Date().toISOString(), { mode: 0o600 });
      console.error(
        `[seorak/collector] the archive key ${path} was empty or gone, so there is a new one now; the archives sent before open only with the old key`,
      );
    }
    const descriptor = openSync(path, found === undefined ? "wx" : "r+", 0o600);
    try {
      writeSync(descriptor, randomBytes(32));
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("local archive key is not a regular file");
  }
  const key = readFileSync(path);
  if (key.byteLength !== 32) throw new Error("local archive key is invalid");
  chmodSync(path, 0o600);
  return key;
}

function archivesWereSent(directory?: string): boolean {
  const database = openLocalHistory(directory);
  try {
    return database.prepare("SELECT 1 FROM local_archive_checkpoint LIMIT 1").get() !== undefined;
  } finally {
    database.close();
  }
}

/** When a new key was made though archives had been sent with another. Null when none was. */
export function archiveKeyReplacedAt(directory?: string): string | null {
  try {
    const at = readFileSync(archiveKeyReplacedPath(directory), "utf8").trim();
    return Number.isFinite(Date.parse(at)) ? at : null;
  } catch {
    return null;
  }
}

/** Whether a file is in the place of the key that no archive can be sent with. An empty one gets a key. */
export function archiveKeyDamaged(directory?: string): boolean {
  const path = localArchiveKeyPath(directory);
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined || (stat.isFile() && stat.size === 0)) return false;
    return !stat.isFile() || readFileSync(path).byteLength !== 32;
  } catch {
    return true;
  }
}

export function archiveKeyReadable(directory?: string): boolean {
  try {
    const path = localArchiveKeyPath(directory);
    if (!existsSync(path)) return false;
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size === 32;
  } catch {
    return false;
  }
}

function encryptedArchive(
  input: LocalSyncCandidate["archives"][number],
  key: Buffer,
): CompactSyncArchive {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(gzipSync(Buffer.from(input.jsonl, "utf8"))),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    archiveId: createHash("sha256")
      .update(
        `${input.sessionId}:${input.firstLocalSequence}:${input.lastLocalSequence}:${input.contentDigest}`,
      )
      .digest("hex"),
    streamIds: [input.sessionId],
    firstLocalSequence: input.firstLocalSequence,
    lastLocalSequence: input.lastLocalSequence,
    eventCount: input.eventCount,
    compression: "gzip",
    algorithm: "aes-256-gcm",
    keyVersion: 1,
    nonceBase64: nonce.toString("base64"),
    ciphertextDigest: createHash("sha256").update(ciphertext).digest("hex"),
    ciphertextBase64: ciphertext.toString("base64"),
  };
}

interface CompactSessionExtras {
  integrityStatus?: RunVerificationStatus;
  declaredDepth?: number;
}

function readCompactSessionExtras(
  candidate: LocalSyncCandidate,
  directory?: string,
): Map<string, CompactSessionExtras> {
  const extras = new Map<string, CompactSessionExtras>();
  if (candidate.sessions.length === 0) return extras;
  const sessionIds = new Set(candidate.sessions.map((s) => s.sessionId));
  const winners = new Map<string, SessionIntegrityEvent>();

  const observePayload = (rawPayload: string): void => {
    try {
      const parsed = parseSessionEvent(JSON.parse(rawPayload));
      if (!parsed || !sessionIds.has(parsed.sessionId)) return;
      if (parsed.kind === "session.integrity") {
        const prior = winners.get(parsed.sessionId);
        if (prior === undefined || isNewerByAtAndId(parsed, prior)) {
          winners.set(parsed.sessionId, parsed);
        }
      } else if (
        parsed.kind === "session.start" &&
        typeof parsed.depth === "number"
      ) {
        const cur = extras.get(parsed.sessionId) ?? {};
        if (cur.declaredDepth === undefined) {
          extras.set(parsed.sessionId, { ...cur, declaredDepth: parsed.depth });
        }
      }
    } catch {
      // Unparseable payload cannot contribute enrichment.
    }
  };

  for (const archive of candidate.archives) {
    if (!sessionIds.has(archive.sessionId)) continue;
    for (const line of archive.jsonl.split("\n")) {
      if (line.trim() !== "") observePayload(line);
    }
  }

  if (directory !== undefined && existsSync(localHistoryDatabasePath(directory))) {
    const database = openLocalHistory(directory);
    try {
      const integrityStmt = database.prepare(
        `SELECT payload_json FROM local_event
          WHERE session_id = ? AND kind = 'session.integrity'
          ORDER BY at, local_seq`,
      );
      const startStmt = database.prepare(
        `SELECT payload_json FROM local_event
          WHERE session_id = ? AND kind = 'session.start'
          ORDER BY local_seq LIMIT 1`,
      );
      for (const session of candidate.sessions) {
        const startRow = startStmt.get(session.sessionId) as
          | { payload_json?: unknown }
          | undefined;
        if (startRow?.payload_json !== undefined) {
          observePayload(String(startRow.payload_json));
        }
        const rows = integrityStmt.all(session.sessionId) as Array<{
          payload_json?: unknown;
        }>;
        for (const row of rows) {
          if (row.payload_json !== undefined) observePayload(String(row.payload_json));
        }
      }
    } finally {
      database.close();
    }
  }

  for (const [sessionId, winner] of winners) {
    const cur = extras.get(sessionId) ?? {};
    extras.set(sessionId, { ...cur, integrityStatus: winner.receipt.status });
  }
  return extras;
}

/**
 * A session's three times as the protocol takes them: strict UTC, and nothing after the
 * end. A turn or a notification can trail the end of the process, so the stored row may
 * hold an end older than its newest report. The end is then the last moment sent. Every
 * time sent is one a report was measured at.
 */
function sessionTimes(
  session: LocalSyncCandidate["sessions"][number],
): Pick<CompactSyncSession, "startedAt" | "lastEventAt" | "endedAt"> {
  const endedAt = session.endedAt === null ? null : storedTime(session.endedAt);
  const newest = storedTime(session.lastEventAt);
  const lastEventAt = endedAt !== null && endedAt < newest ? endedAt : newest;
  const startedAt = storedTime(session.startedAt);
  return { startedAt: startedAt < lastEventAt ? startedAt : lastEventAt, lastEventAt, endedAt };
}

function compactSessions(
  candidate: LocalSyncCandidate,
  directory?: string,
): CompactSyncSession[] {
  const machineStarts = candidate.sessionMachineStarts;
  const extrasBySession = readCompactSessionExtras(candidate, directory);
  return candidate.sessions.map((session) => {
    const startedIntoFullMachine = machineStarts?.[session.sessionId];
    const extras = extrasBySession.get(session.sessionId);
    const parentSessionId = session.parentSessionId ?? undefined;
    const rootSessionId = session.rootSessionId ?? undefined;
    const depth = session.depth ?? extras?.declaredDepth;
    const integrityStatus = extras?.integrityStatus;
    return {
      streamId: session.sessionId,
      revision: session.revision,
      ...sessionTimes(session),
      status: session.endedAt === null ? "active" : "ended",
      awaitingInput: session.status === "needs-you",
      repoId: session.repoId,
      repoLabel: session.repoLabel,
      agent: session.agent,
      toolCallCount: session.toolCallCount,
      inputTokens: session.inputTokens,
      outputTokens: session.outputTokens,
      cacheReadTokens: session.cacheReadTokens,
      cacheWriteTokens: session.cacheWriteTokens,
      // This wire has no mark for a partial cost, so a partial one is not sent.
      costUsd: session.costPartial ? null : session.costUsd,
      models: [],
      ...(typeof startedIntoFullMachine === "boolean"
        ? { startedIntoFullMachine }
        : {}),
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
      ...(rootSessionId !== undefined ? { rootSessionId } : {}),
      ...(typeof depth === "number" ? { depth } : {}),
      ...(integrityStatus !== undefined ? { integrityStatus } : {}),
    };
  });
}

function sum(rows: readonly LocalHourRow[], field: keyof LocalHourRow): number {
  return rows.reduce((total, row) => total + Number(row[field]), 0);
}

/**
 * The worker keeps the summary of an hour with the greater revision. The rows of an
 * hour count their own changes, but its machine part has no count, so the sequence of
 * the batch is added: whatever is sent later replaces what was sent before.
 *
 * An older copy of the state folder may have only a part of an hour up to `olderCopyUntil`. It
 * sends those at the lowest revision, which fills a gap and replaces nothing.
 */
function compactHours(
  candidate: LocalSyncCandidate,
  sequence: number,
  olderCopyUntil = "",
): CompactSyncHour[] {
  const byBucket = new Map<string, LocalHourRow[]>();
  for (const hour of candidate.hours) {
    let rows = byBucket.get(hour.bucket);
    if (!rows) {
      rows = [];
      byBucket.set(hour.bucket, rows);
    }
    rows.push(hour);
  }
  const hourMachines = candidate.hourMachines;
  const countsByBucket = new Map(
    candidate.hourSessionCounts.map((item) => [item.bucket, item]),
  );
  const buckets = [
    ...new Set([...byBucket.keys(), ...Object.keys(hourMachines ?? {})]),
  ].sort();
  return buckets.map((bucket) => {
    const rows = byBucket.get(bucket) ?? [];
    const counts = countsByBucket.get(bucket);
    const machine = hourMachines?.[bucket];
    return {
      hour: `${bucket}:00:00.000Z`,
      revision: bucket <= olderCopyUntil ? 1 : sum(rows, "revision") + sequence,
      sessionsStarted: counts?.sessionsStarted ?? 0,
      sessionsEnded: counts?.sessionsEnded ?? 0,
      toolCalls: sum(rows, "toolCallCount"),
      erroredCalls: sum(rows, "erroredToolCallCount"),
      inputTokens: sum(rows, "inputTokens"),
      outputTokens: sum(rows, "outputTokens"),
      cacheReadTokens: sum(rows, "cacheReadTokens"),
      cacheWriteTokens: sum(rows, "cacheWriteTokens"),
      costUsd:
        rows.length > 0 && rows.every((row) => row.costUsd !== null)
          ? sum(rows, "costUsd")
          : null,
      ...(machine !== undefined ? { machine } : {}),
    };
  });
}

function compactTransitions(
  candidate: LocalSyncCandidate,
): CompactSyncLiveTransition[] {
  const sessions = new Map(
    candidate.sessions.map((session) => [session.sessionId, session]),
  );
  return candidate.transitions.map((transition) => {
    const session = sessions.get(transition.sessionId);
    const completed = transition.transition === "completed";
    const needsInput = transition.transition === "needs-you";
    return {
      transitionId: transition.eventId,
      streamId: transition.sessionId,
      revision: Math.max(1, session?.revision ?? 1),
      kind:
        transition.transition === "started"
          ? "session_started"
          : needsInput
            ? "needs_input"
            : transition.transition === "resumed"
              ? "resumed"
              : "completed",
      at: storedTime(transition.at),
      status: completed ? "ended" : "active",
      awaitingInput: needsInput,
      costUsd: session?.costPartial ? null : (session?.costUsd ?? null),
    };
  });
}

/** The protocol refused a batch. `rows` names those it refuses on their own too. */
export class RefusedSyncBatchError extends Error {
  readonly rows: LocalSyncRows;
  constructor(rows: LocalSyncRows) {
    super("local compact sync candidate exceeds protocol limits");
    this.rows = rows;
  }
}

/** A row the protocol takes, so a batch refused with it has a fault outside its rows. */
const PLAIN_TRANSITION: CompactSyncLiveTransition = {
  transitionId: "plain",
  streamId: "plain",
  revision: 1,
  kind: "resumed",
  at: "2026-01-01T00:00:00.000Z",
  status: "active",
  awaitingInput: false,
  costUsd: null,
};

function rowsRefusedAlone(batch: CompactSyncBatch): LocalSyncRows {
  const isRefused = (part: Partial<CompactSyncBatch>): boolean =>
    parseCompactSyncBatch({
      ...batch,
      sessions: [],
      hours: [],
      archives: [],
      liveTransitions: [],
      ...part,
    }) === null;
  if (isRefused({ liveTransitions: [PLAIN_TRANSITION] })) {
    return { sessions: [], hours: [], transitions: [], archives: [] };
  }
  return {
    sessions: batch.sessions.filter((row) => isRefused({ sessions: [row] })).map((row) => row.streamId),
    hours: batch.hours.filter((row) => isRefused({ hours: [row] })).map((row) => row.hour.slice(0, 13)),
    transitions: batch.liveTransitions
      .filter((row) => isRefused({ liveTransitions: [row] }))
      .map((row) => row.transitionId),
    archives: batch.archives.filter((row) => isRefused({ archives: [row] })).flatMap((row) => row.streamIds),
  };
}

/**
 * The worker takes a batch id once. The same content can be sent again later, as an
 * hour that was written to without a change, so the id names the place in the chain too.
 */
function batchIdFor(content: string, place: { installationId: string; sequence: number }): string {
  return createHash("sha256")
    .update(JSON.stringify([content, place.installationId, place.sequence]))
    .digest("hex");
}

function digestOf(batch: CompactSyncBatch): string {
  return createHash("sha256").update(canonicalCompactSyncBatchJson(batch)).digest("hex");
}

/**
 * A batch that an older build named after its content alone, with a name of this build.
 * All it holds but the revisions of its hours, and its place in the chain, stay the same.
 * The older build gave an hour at least revision 1, so one less than the sequence is added:
 * the hour then ranks above what was sent before it and below the next upload. Null when the
 * batch is damaged.
 */
export function renameCompactSyncBatch(batch: CompactSyncBatch): CompactSyncBatch | null {
  if (digestOf(batch) !== batch.batchSha256) return null;
  const renamed = {
    ...batch,
    batchId: batchIdFor(batch.batchId, batch),
    hours: batch.hours.map((hour) => ({ ...hour, revision: hour.revision + batch.sequence - 1 })),
  };
  return { ...renamed, batchSha256: digestOf(renamed) };
}

export function buildCompactSyncBatch(
  candidate: LocalSyncCandidate,
  input: {
    installationId: string;
    sequence: number;
    previousBatchSha256: string | null;
    createdAt?: string;
    directory?: string;
    olderCopyUntil?: string | undefined;
  },
): CompactSyncBatch {
  const archiveKey =
    candidate.archives.length > 0 ? loadArchiveKey(input.directory) : null;
  const archives = candidate.archives.map((archive) =>
    encryptedArchive(archive, archiveKey!),
  );
  const batch: CompactSyncBatch = {
    protocolVersion: 1,
    installationId: input.installationId,
    sequence: input.sequence,
    batchId: batchIdFor(candidate.batchId, input),
    batchSha256: "0".repeat(64),
    previousBatchSha256: input.previousBatchSha256,
    createdAt: input.createdAt ?? new Date().toISOString(),
    sessions: compactSessions(candidate, input.directory),
    hours: compactHours(candidate, input.sequence, input.olderCopyUntil),
    archives,
    liveTransitions: compactTransitions(candidate),
  };
  batch.batchSha256 = digestOf(batch);
  const parsed = parseCompactSyncBatch(batch);
  if (!parsed) throw new RefusedSyncBatchError(rowsRefusedAlone(batch));
  return parsed;
}
