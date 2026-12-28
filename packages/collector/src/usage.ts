import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { priceModelUsage, type ModelTokenUsage } from "@seorak/types";
import { sanitizeModelId } from "./adapters/types.ts";
import { repoSaltPath } from "./paths.ts";
import { withTranscriptSessionCursor } from "./session-cursors.ts";

export interface UsageDelta {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

/**
 * A per-model slice of a usage delta. `priced` is whether this model is in the
 * PRICES table (`costUsd` reflects only priced tokens — 0 when unpriced). The
 * `priced` flag is INTERNAL to the collector, the rest is emitted (MODEL_ITEM_ALLOWLIST).
 */
export interface ModelUsageBucket {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The part of `cacheWriteTokens` that is kept for one hour. Absent when a row that adds
   *  writes does not say, and when nothing was written. */
  cacheWrite1hTokens?: number;
  /** Priced-only cost (0 when the model is not in the price table). */
  costUsd: number;
  /** False when the model is not in the price table — surfaces as the worker's
   *  honest-empty ModelRollup.costUsd=null rather than a silent $0. */
  priced: boolean;
}

/** consumeUsageSince result: the summed delta plus its per-model breakdown. */
export interface UsageResult {
  delta: UsageDelta;
  models: ModelUsageBucket[];
  /** False when the usage could not be read: no transcript yet, which a later call makes
   *  up for, or one that no longer has the place of the last read, which none does. */
  known: boolean;
  /** Optional timestamp (ms) of the matching assistant tool_use row when toolUseId matched. */
  toolCallStartedAtMs?: number;
}

const ZERO: UsageDelta = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
};

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  /** `cache_creation_input_tokens` by the time that the writes are kept. */
  cache_creation?: {
    ephemeral_5m_input_tokens?: unknown;
    ephemeral_1h_input_tokens?: unknown;
  } | null;
}

const TOKEN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
] as const satisfies ReadonlyArray<keyof ModelTokenUsage>;

/** The transcript's snake_case usage in the canonical token shape. */
function tokensOf(usage: RawUsage = {}): ModelTokenUsage {
  return {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

const isTokenCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** The cache writes of a row that are kept for one hour, or undefined when its two kinds
 *  are not there or do not add up to its writes. */
function hourWritesOf({
  cache_creation: kinds,
  cache_creation_input_tokens: writes,
}: RawUsage): number | undefined {
  const fiveMinutes = kinds?.ephemeral_5m_input_tokens;
  const oneHour = kinds?.ephemeral_1h_input_tokens;
  return isTokenCount(fiveMinutes) && isTokenCount(oneHour) && fiveMinutes + oneHour === writes
    ? oneHour
    : undefined;
}

const usedTokens = (tokens: ModelTokenUsage): boolean =>
  TOKEN_FIELDS.some((field) => tokens[field] > 0);

/**
 * Count one row into its reply, and return what it adds. Claude Code writes a model
 * reply as several rows, one per content block, and each of them carries the usage of
 * the whole reply. So a reply counts with the largest value of each field, and a later
 * row adds only what the rows before it did not have. A row that names no reply is a
 * reply of its own. What it says of one hour is said only of the writes that it adds.
 */
function countRow(
  replyId: string | undefined,
  tokens: ModelTokenUsage,
  counted: Map<string, ModelTokenUsage>,
): ModelTokenUsage {
  if (!replyId) return tokens;
  const total = { ...(counted.get(replyId) ?? tokensOf()) };
  const added = tokensOf();
  for (const field of TOKEN_FIELDS) {
    added[field] = Math.max(0, tokens[field] - total[field]);
    total[field] += added[field];
  }
  if (tokens.cacheWrite1hTokens !== undefined) {
    const before = total.cacheWrite1hTokens ?? 0;
    const more = Math.max(0, tokens.cacheWrite1hTokens - before);
    added.cacheWrite1hTokens = Math.min(more, added.cacheWriteTokens);
    total.cacheWrite1hTokens = before + more;
  }
  counted.set(replyId, total);
  return added;
}

/** A model that a call names, before any usage is added to it. */
function emptyBucket(model: string): ModelUsageBucket {
  return { model, ...tokensOf(), costUsd: 0, priced: priceModelUsage(model, {}).priced };
}

/**
 * Attempt to read `transcriptPath` starting at `offset` (the byte offset where
 * the `expectedUuid` assistant line begins). Verifies both the preceding newline
 * boundary (when `offset > 0`) and that the first line at `offset` is the
 * expected assistant row. Returns `null` if the file shrank, was rewritten, or
 * does not match the anchor at `offset`, allowing a clean fallback to byte 0.
 */
function readTranscriptFromOffset(
  transcriptPath: string,
  offset: number,
  expectedUuid: string,
): Buffer | null {
  if (!Number.isSafeInteger(offset) || offset < 0 || !expectedUuid) return null;
  let fd: number;
  try {
    fd = openSync(transcriptPath, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    if (offset >= size) return null;
    if (offset > 0) {
      const boundary = Buffer.allocUnsafe(1);
      const boundaryRead = readSync(fd, boundary, 0, 1, offset - 1);
      if (boundaryRead !== 1 || boundary[0] !== 0x0a) return null;
    }
    const length = size - offset;
    const buffer = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const bytesRead = readSync(
        fd,
        buffer,
        totalRead,
        length - totalRead,
        offset + totalRead,
      );
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    const slice = buffer.subarray(0, totalRead);
    if (slice.byteLength === 0) return null;
    const nl = slice.indexOf(0x0a);
    const firstLine = slice.toString(
      "utf8",
      0,
      nl === -1 ? slice.byteLength : nl,
    );
    if (!firstLine) return null;
    const row = JSON.parse(firstLine) as { type?: string; uuid?: string };
    if (row.type !== "assistant" || row.uuid !== expectedUuid) return null;
    return slice;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** A subagent id that can be part of a file name and of a cursor key. */
const SUBAGENT_ID_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The transcript of a subagent, or undefined while there is none. It stands in the
 * session's own folder beside the main transcript: `subagents/agent-<id>.jsonl`, or
 * `subagents/workflows/<run>/agent-<id>.jsonl` for an agent of a workflow.
 */
function subagentTranscript(mainPath: string, subagentId: string): string | undefined {
  if (!SUBAGENT_ID_SHAPE.test(subagentId)) return undefined;
  const folder = join(mainPath.replace(/\.jsonl$/, ""), "subagents");
  const file = `agent-${subagentId}.jsonl`;
  if (existsSync(join(folder, file))) return join(folder, file);
  const workflows = join(folder, "workflows");
  let runs: string[];
  try {
    runs = readdirSync(workflows);
  } catch {
    return undefined;
  }
  return runs.map((run) => join(workflows, run, file)).find((path) => existsSync(path));
}

/**
 * Whether the rows before a subagent transcript's first `user` row are its own. They are
 * when that row only answers a tool: after `/clear` a subagent that goes on writes the
 * reply it was waiting for as the first row of a new file. A prompt there means that a
 * fork's copied launching reply stands before it.
 */
function startsWithOwnReply(transcript: Buffer): boolean {
  let pos = 0;
  while (pos < transcript.byteLength) {
    const nl = transcript.indexOf(0x0a, pos);
    const end = nl === -1 ? transcript.byteLength : nl;
    const line = transcript.toString("utf8", pos, end);
    pos = end + 1;
    let row: { type?: string; message?: { content?: unknown } };
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.type !== "user") continue;
    const content = row.message?.content;
    return (
      Array.isArray(content) &&
      content.length > 0 &&
      content.every((block) => block?.type === "tool_result")
    );
  }
  return false;
}

/**
 * When Seorak began to record, in milliseconds. The first start makes the salt if nothing did
 * before, and Seorak never writes it again (a restored copy can have the time of the restore).
 * Zero when nobody knows: there is no salt, or this process made it, so the hook of the start
 * did not run.
 */
function recordingSinceMs(): number {
  try {
    const { mtimeMs } = statSync(repoSaltPath());
    return mtimeMs < performance.timeOrigin ? mtimeMs : 0;
  } catch {
    return 0;
  }
}

/**
 * What the calling agent used since its last call: the main agent, or the subagent
 * named by `subagentId`. Each of them has a transcript and a cursor of its own.
 */
export function consumeUsageSince(
  sessionId: string,
  mainTranscriptPath: string | undefined,
  toolUseId?: string,
  subagentId?: string,
): UsageResult {
  const transcriptPath =
    mainTranscriptPath && subagentId !== undefined
      ? subagentTranscript(mainTranscriptPath, subagentId)
      : mainTranscriptPath;
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { delta: { ...ZERO }, models: [], known: false };
  }
  const cursorId = subagentId === undefined ? sessionId : `${sessionId}/${subagentId}`;
  return withTranscriptSessionCursor(cursorId, (lastUuid, lastByteOffset) => {
    const resumedSlice =
      lastUuid && lastByteOffset !== undefined
        ? readTranscriptFromOffset(transcriptPath, lastByteOffset, lastUuid)
        : null;
    const buffer =
      resumedSlice ??
      (() => {
        try {
          return readFileSync(transcriptPath);
        } catch {
          return Buffer.alloc(0);
        }
      })();
    const baseOffset = resumedSlice !== null ? lastByteOffset! : 0;

    const delta: UsageDelta = { ...ZERO };
    // Per-model accumulation: bucket each assistant row by its own model id so the
    // worker can build tools.byModel. A delta can span multiple models.
    const buckets = new Map<string, ModelUsageBucket>();
    // Replies by id, with what they were counted with. The rows that are read up to the
    // cursor fill it too, because the next row can belong to a reply that an earlier call
    // counted. A read that resumes sees only the last of them, which is that reply as long
    // as the rows of two replies do not alternate.
    const counted = new Map<string, ModelTokenUsage>();
    // Models with writes of a row that does not say how long they are kept.
    const unsaid = new Set<string>();
    let newCursor = lastUuid;
    let newByteOffset = resumedSlice !== null ? lastByteOffset : undefined;
    // A forked subagent's transcript starts with a copy of the reply that launched it.
    // Its own replies follow its first prompt.
    const untilPrompt =
      lastUuid === "" && subagentId !== undefined && !startsWithOwnReply(buffer);
    let collecting = lastUuid === "" && !untilPrompt;
    // A conversation can be older than what Seorak recorded. All of it would count now, on
    // one day, so without a stored place only what is not older counts.
    const sinceMs = lastUuid === "" ? recordingSinceMs() : 0;
    // The model of the reply that the last call read up to.
    let lastModel = "";
    let toolCallStartedAtMs: number | undefined;

    let pos = 0;
    while (pos < buffer.byteLength) {
      const nl = buffer.indexOf(0x0a, pos);
      const lineEnd = nl === -1 ? buffer.byteLength : nl;
      const lineOffset = baseOffset + pos;
      const lineStart = pos;
      pos = nl === -1 ? buffer.byteLength : nl + 1;
      if (lineEnd <= lineStart) continue;
      const line = buffer.toString("utf8", lineStart, lineEnd);
      if (!line) continue;
      let row: {
        type?: string;
        uuid?: string;
        sessionId?: string;
        requestSessionId?: string;
        timestamp?: string;
        message?: {
          id?: string;
          usage?: RawUsage;
          model?: string;
          content?: Array<{ type?: string; id?: string }>;
        };
      };
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (untilPrompt && row.type === "user") collecting = true;
      if (row.type !== "assistant") continue;
      if (
        toolUseId !== undefined &&
        toolCallStartedAtMs === undefined &&
        typeof row.timestamp === "string" &&
        Array.isArray(row.message?.content)
      ) {
        const matched = row.message.content.some(
          (block) => block?.type === "tool_use" && block.id === toolUseId,
        );
        if (matched) {
          const parsedTs = Date.parse(row.timestamp);
          if (Number.isFinite(parsedTs)) toolCallStartedAtMs = parsedTs;
        }
      }
      // A forked session's transcript starts with a copy of its parent's rows. Since
      // Claude Code 2.1.326 each of them names the session that asked for the reply, and
      // the reply counts there. The transcript of a subagent that is at work when the
      // person branches is copied too, and there each row still names the parent itself.
      const copied =
        (row.requestSessionId !== undefined && row.requestSessionId !== row.sessionId) ||
        (subagentId !== undefined &&
          row.sessionId !== undefined &&
          row.sessionId !== sessionId);
      // A row without a time counts, because nothing says that it is older.
      const isOlder = row.timestamp !== undefined && Date.parse(row.timestamp) < sinceMs;
      const usage = copied || isOlder ? {} : (row.message?.usage ?? {});
      const tokens: ModelTokenUsage = tokensOf(usage);
      const hourWrites = hourWritesOf(usage);
      if (hourWrites !== undefined) tokens.cacheWrite1hTokens = hourWrites;
      const added = countRow(row.message?.id, tokens, counted);
      // Only a row that used tokens names its model for the call. The row Claude Code
      // writes when an API error ends a turn names `<synthetic>` and used none.
      const model =
        row.message?.model && usedTokens(tokens) ? sanitizeModelId(row.message.model) : "";
      if (!collecting) {
        if (row.uuid === lastUuid) {
          collecting = true;
          newByteOffset = lineOffset;
          lastModel = model;
        }
        continue;
      }
      for (const field of TOKEN_FIELDS) delta[field] += added[field];
      if (model) {
        const bucket = buckets.get(model) ?? emptyBucket(model);
        for (const field of TOKEN_FIELDS) bucket[field] += added[field];
        if (added.cacheWriteTokens > 0) {
          bucket.cacheWrite1hTokens = (bucket.cacheWrite1hTokens ?? 0) + (added.cacheWrite1hTokens ?? 0);
          if (added.cacheWrite1hTokens === undefined) unsaid.add(model);
        }
        buckets.set(model, bucket);
      }

      if (row.uuid) {
        newCursor = row.uuid;
        newByteOffset = lineOffset;
      }
    }

    for (const bucket of buckets.values()) {
      // One number cannot say that a part is unknown, so then none of it is said.
      if (unsaid.has(bucket.model)) delete bucket.cacheWrite1hTokens;
      // From the shared price table, so a price correction is one edit. The worker
      // prices the headline and byModel again from the tokens; this cost is the live and
      // per-session figure, and the worker's fallback without an event log.
      // Silent-zero fix: only PRICED cost folds into the headline. An unpriced
      // model contributes its tokens but no fabricated $0 (its honest-empty marker
      // is ModelRollup.costUsd=null at the worker, derived from a per-model cost of 0).
      bucket.costUsd = priceModelUsage(bucket.model, bucket).costUsd;
      delta.costUsd += bucket.costUsd;
    }

    // A reply can make several calls, and the first of them reads all of it. The others
    // are measured too: they name the same model and bring nothing new.
    if (buckets.size === 0 && lastModel) buckets.set(lastModel, emptyBucket(lastModel));

    return {
      result: {
        delta,
        models: [...buckets.values()],
        known: collecting || lastUuid === "",
        ...(toolCallStartedAtMs !== undefined ? { toolCallStartedAtMs } : {}),
      },
      ...(newCursor &&
      (newCursor !== lastUuid ||
        (newByteOffset !== undefined && newByteOffset !== lastByteOffset))
        ? {
            nextValue: newCursor,
            ...(newByteOffset !== undefined
              ? { nextByteOffset: newByteOffset }
              : {}),
          }
        : {}),
    };
  });
}
