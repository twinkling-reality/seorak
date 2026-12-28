/**
 * adapters/gemini-chat-cache.ts: what the chat files of a session's subagents were read to
 * hold, so that a hook of Gemini CLI does not read each of them again at every tool call.
 *
 * It only saves time. A file counts as read while it is the same file, unchanged, and when
 * the cache is missing, damaged or of another version all files are read again. So it needs
 * no lock, and no atomic write either: a part of one, or a mix of two, does not have the
 * digest in its first line. What one of two hooks at once wrote is lost to the other, and
 * the next hook reads those files again.
 *
 * It holds token counts, model names and the ids of replies. Paths are hashed.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isPlainObject } from "../json-guards.ts";
import { geminiChatUsagePath } from "../paths.ts";

/** Raise it with every change to what is kept, or to how a reply's tokens or model are read. */
const CACHE_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A session that goes on after this long has its files read once more. */
const KEPT_DAYS = 7;
/** Every hook reads the whole cache, so past this size it would cost what it saves. */
const MAX_CACHE_CHARS = 1_000_000;
/** Some file systems date a write to 2 s, so a file written later than this before it was
 *  read could change once more under the same date. */
const SETTLED_MS = 5_000;

/** What one reply used. `model` is null when neither the reply nor its file names one. */
export interface ChatReply {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}
/** The replies of one chat file by their id, or by their place for one that has none. */
export type ChatReplies = Map<string | number, ChatReply>;

type KeptReply = [
  id: string | number,
  model: string | null,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
];
interface KeptFile {
  /** Which file it was, and in which state. */
  state: string;
  replies: KeptReply[];
}
interface KeptSession {
  /** The day, counted from 1970, on which a hook last asked for it. */
  day: number;
  files: Record<string, KeptFile>;
}
type KeptSessions = Record<string, KeptSession>;

const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");
const keyOf = (path: string) => digestOf(path).slice(0, 32);

function readCache(): { sessions: KeptSessions; text: string } {
  try {
    const text = readFileSync(geminiChatUsagePath(), "utf8");
    const end = text.indexOf("\n");
    const body = text.slice(end + 1);
    if (text.slice(0, end) === digestOf(body)) {
      const cache: unknown = JSON.parse(body);
      if (isPlainObject(cache) && cache.version === CACHE_VERSION) {
        return { sessions: cache.sessions as KeptSessions, text };
      }
    }
  } catch {
    // Without it all files are read.
  }
  return { sessions: {}, text: "" };
}

/** The file at `path` and its state, and when it last changed. The time of the last change
 *  to the inode moves also when a file of the same size and date takes its place. */
function stateOf(path: string): { state: string; changedMs: number } | undefined {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
    return {
      state: [dev, ino, size, mtimeNs, ctimeNs].join(":"),
      changedMs: Number((mtimeNs > ctimeNs ? mtimeNs : ctimeNs) / 1_000_000n),
    };
  } catch {
    return undefined;
  }
}

/** The replies as they are kept, or undefined when they would not come back the same. An id
 *  that looks like none is not stored: nobody knows what it says. */
function toKept(replies: ChatReplies): KeptReply[] | undefined {
  const kept: KeptReply[] = [];
  for (const [id, { model, inputTokens, outputTokens, cacheReadTokens }] of replies) {
    if (typeof id === "string" && !/^[\w.:-]{1,80}$/.test(id)) return undefined;
    if (![inputTokens, outputTokens, cacheReadTokens].every(Number.isSafeInteger)) return undefined;
    kept.push([id, model, inputTokens, outputTokens, cacheReadTokens]);
  }
  return kept;
}

function fromKept(kept: readonly KeptReply[]): ChatReplies {
  return new Map(
    kept.map(([id, model, inputTokens, outputTokens, cacheReadTokens]): [string | number, ChatReply] => [
      id,
      { model, inputTokens, outputTokens, cacheReadTokens },
    ]),
  );
}

/** The text of a cache with the newest of `sessions` that fit, the first of a day before others. */
function toText(sessions: [key: string, session: KeptSession][], today: number): string {
  let left = MAX_CACHE_CHARS;
  const kept: KeptSessions = {};
  const newestFirst = sessions
    .filter(([, { day }]) => Math.abs(today - day) <= KEPT_DAYS)
    .sort(([, a], [, b]) => b.day - a.day);
  for (const [key, { day, files }] of newestFirst) {
    const fitting = Object.entries(files).filter(([, file]) => {
      const size = JSON.stringify(file).length;
      if (size > left) return false;
      left -= size;
      return true;
    });
    if (fitting.length > 0) kept[key] = { day, files: Object.fromEntries(fitting) };
  }
  const body = JSON.stringify({ version: CACHE_VERSION, sessions: kept });
  return `${digestOf(body)}\n${body}`;
}

/**
 * The replies of each of `paths`, the chat files of the subagents in `folder`, in their
 * order. `read` reads one file and answers undefined when it cannot, and then so does this.
 */
export function readThroughCache(
  folder: string,
  paths: readonly string[],
  read: (path: string) => ChatReplies | undefined,
): ChatReplies[] | undefined {
  if (paths.length === 0) return [];
  const { sessions, text } = readCache();
  const sessionKey = keyOf(folder);
  const nowMs = Date.now();
  const today = Math.floor(nowMs / DAY_MS);
  const before = sessions[sessionKey];
  const files: Record<string, KeptFile> = {};
  for (const path of paths) {
    const kept = before?.files[keyOf(path)];
    if (kept !== undefined) files[keyOf(path)] = kept;
  }

  let isNew = before !== undefined && before.day !== today;
  const all: ChatReplies[] = [];
  for (const path of paths) {
    const found = stateOf(path);
    const kept = files[keyOf(path)];
    if (kept !== undefined && kept.state === found?.state) {
      all.push(fromKept(kept.replies));
      continue;
    }
    const replies = read(path);
    if (replies === undefined) break;
    all.push(replies);
    if (found === undefined || nowMs - found.changedMs < SETTLED_MS) continue;
    const toKeep = toKept(replies);
    if (toKeep === undefined || stateOf(path)?.state !== found.state) continue;
    files[keyOf(path)] = { state: found.state, replies: toKeep };
    isNew = true;
  }

  if (isNew) {
    const others = Object.entries(sessions).filter(([key]) => key !== sessionKey);
    const next = toText([[sessionKey, { day: today, files }], ...others], today);
    if (next !== text) writeCache(next);
  }
  return all.length === paths.length ? all : undefined;
}

function writeCache(text: string): void {
  const { O_CREAT, O_NOFOLLOW, O_TRUNC, O_WRONLY } = constants;
  let file: number | undefined;
  try {
    file = openSync(geminiChatUsagePath(), O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600);
    writeFileSync(file, text, "utf8");
  } catch {
    // The next hook reads the files again.
  } finally {
    if (file !== undefined) closeSync(file);
  }
}
