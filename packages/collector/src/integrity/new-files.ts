/**
 * new-files.ts -- The files that git does not track yet, which no `git diff` shows, and
 * which of them a run wrote. Anybody can put a file into a folder, so one is the run's only
 * where its recorded edits account for the whole of it: a `Write` call holds all of a file,
 * and of other edits the lines that they added have to be as many as the file has.
 *
 * PRIVACY: paths and content are read in memory only. Nothing but text for the scanner and a
 * count leaves this module.
 */
import { existsSync, lstatSync, readSync, realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  type AnyGuard,
  contentGuard,
  finishSteps,
  type GitSteps,
  pathBytes,
  pathText,
  readRegularFile,
  saltedHasher,
  trackedFiles,
  untrackedFiles,
} from "../git.ts";
import { openLocalHistory } from "../local-store/schema.ts";
import { localHistoryDatabasePath } from "../paths.ts";
import { EDIT_TOOL_NAME_LIST } from "../receipt-facts.ts";

/** What the calls of a run wrote, by the salted id of the file. */
export interface WrittenFiles {
  readonly beganAtMs: number;
  /** The lines that its edits added to a file and did not remove. Infinity: it wrote all of it. */
  readonly lines: ReadonlyMap<string, number>;
}

const EDIT_NAMES = EDIT_TOOL_NAME_LIST.map((name) => `'${name}'`).join(", ");

export function writtenFilesOf(db: DatabaseSync, sessionId: string): WrittenFiles {
  const first = db
    .prepare("SELECT MIN(at) AS at FROM local_event WHERE session_id = ? AND kind IN ('session.start', 'session.prompt', 'tool.call')")
    .get(sessionId) as { at: string | null };
  const rows = db
    .prepare(
      `SELECT json_extract(payload_json, '$.fileId') AS id,
              MAX(json_extract(payload_json, '$.toolName') = 'Write') AS whole,
              SUM(COALESCE(json_extract(payload_json, '$.linesAdded'), 0)
                - COALESCE(json_extract(payload_json, '$.linesRemoved'), 0)) AS lines
         FROM local_event
        WHERE session_id = ? AND kind = 'tool.call'
          AND json_extract(payload_json, '$.toolName') IN (${EDIT_NAMES})
          AND json_extract(payload_json, '$.toolName') <> 'NotebookEdit' -- names no line it took out
          AND json_extract(payload_json, '$.errored') IS NOT 1
        GROUP BY id HAVING id IS NOT NULL`,
    )
    .all(sessionId) as Array<{ id: string; whole: number; lines: number }>;
  return {
    beganAtMs: first.at === null ? Number.POSITIVE_INFINITY : Date.parse(first.at),
    lines: new Map(rows.map(({ id, whole, lines }) => [id, whole === 1 ? Number.POSITIVE_INFINITY : lines])),
  };
}

/** What `read` finds in `db`, or without one in the history on this machine. */
function fromHistory<T>(db: DatabaseSync | undefined, none: T, read: (db: DatabaseSync) => T): T {
  if (db !== undefined) return read(db);
  if (!existsSync(localHistoryDatabasePath())) return none;
  const history = openLocalHistory();
  try {
    return read(history);
  } finally {
    history.close();
  }
}

/** The run whose diff is read. Without `since`, epoch ms, everything in the diff is its work. */
export interface RunScope {
  sessionId: string;
  /** When its work began. */
  since: number | undefined;
  /** What it wrote, asked for only where git names a new file that it does not track. */
  written: () => WrittenFiles;
  /** Whether another session did something since then. */
  isActive: (sessionId: string) => boolean;
}

export function runScope(sessionId: string, since: string | null | undefined, db?: DatabaseSync): RunScope {
  const none = { beganAtMs: Number.POSITIVE_INFINITY, lines: new Map<string, number>() };
  const wasActive = "SELECT 1 FROM local_event WHERE session_id = ? AND at >= ? LIMIT 1";
  return {
    sessionId,
    since: since == null ? undefined : Date.parse(since),
    written: () => fromHistory(db, none, (history) => writtenFilesOf(history, sessionId)),
    isActive: (other) =>
      fromHistory(db, false, (history) => history.prepare(wasActive).get(other, since ?? "") !== undefined),
  };
}

/** The id that an edit of a file has on record (`fileIdentityForPath`), by its path in the work tree. */
function fileIdsIn(toplevel: string): (path: string) => string {
  const top = realpathSync.native(toplevel);
  const hash = saltedHasher();
  return (path) => hash(`${top}/${pathText(path)}`);
}

/** Which of the runs wrote a file that stands in the work tree of `cwd`, by the ids of what each
 *  one wrote. Null when git does not name the files there. */
export function runsThatWroteIn<Run>(cwd: string, runs: ReadonlyMap<Run, ReadonlySet<string>>): Set<Run> | null {
  if ([...runs.values()].every((written) => written.size === 0)) return new Set();
  const guard = contentGuard(cwd);
  if (guard === null) return new Set();
  const tracked = finishSteps(trackedFiles(guard));
  const untracked = finishSteps(untrackedFiles(guard));
  if (tracked === null || untracked === null) return null;
  const idOf = fileIdsIn(guard.toplevel);
  const here = new Set([...tracked, ...untracked].map(idOf));
  return new Set([...runs].flatMap(([run, written]) => ([...written].some((id) => here.has(id)) ? [run] : [])));
}

/** The text of a file, cut behind `limit`. Null for none that can be read, and for one with a
 *  NUL byte, which git calls binary and shows no line of. */
function textOf(guard: AnyGuard, path: string, limit: number): string | null {
  const text = readRegularFile(guard.toplevel, path, (descriptor, size) => {
    const bytes = Buffer.alloc(Math.min(size, limit + 1));
    let read = 0;
    for (let got = -1; read < bytes.length && got !== 0; read += got) {
      got = readSync(descriptor, bytes, read, bytes.length - read, read);
    }
    return bytes.toString("utf8", 0, read);
  });
  return text === null || text.includes("\0") ? null : text;
}

function linesOf(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** A file that changed this long before the first event of a run is not one that it wrote. */
const FIRST_EVENT_MS = 60_000;

/**
 * A diff that adds each new file that the run wrote, as `git diff` writes one, and how many
 * others were changed since it began, or do not fit into `limit`. Nobody can tell whose those are.
 */
function sortNewFiles(
  guard: AnyGuard,
  untracked: readonly string[],
  { beganAtMs, lines: written }: WrittenFiles,
  limit: number,
): { diff: string; unread: number } {
  const idOf = fileIdsIn(guard.toplevel);
  const top = pathBytes(guard.toplevel);
  let diff = "";
  let unread = 0;
  for (const path of untracked) {
    const stat = lstatSync(Buffer.from(`${top}/${path}`, "latin1"), { throwIfNoEntry: false });
    if (stat?.isFile() !== true || stat.ctimeMs < beganAtMs - FIRST_EVENT_MS) continue;
    const accounted = written.get(idOf(path));
    if (accounted === undefined) {
      if (stat.ctimeMs >= beganAtMs) unread += 1;
      continue;
    }
    const text = textOf(guard, path, limit);
    if (text === null || text === "") continue;
    const lines = linesOf(text);
    const name = quoted(path);
    const part = `diff --git "a/${name}" "b/${name}"\nnew file mode 100644\n--- /dev/null\n+++ "b/${name}"\n@@ -0,0 +1,${lines.length} @@\n+${lines.join("\n+")}\n`;
    if (lines.length > accounted || diff.length + part.length > limit) unread += 1;
    else diff += part;
  }
  return { diff, unread };
}

/** The diff of `sortNewFiles`, or "" where git does not name the new files: `countUnreadNewFiles`
 *  says so then. Another folder's size is no reason to read nothing of the run. */
export function* newFilesDiff(guard: AnyGuard, readWritten: () => WrittenFiles, limit: number): GitSteps<string> {
  const untracked = (yield* untrackedFiles(guard)) ?? [];
  return untracked.length === 0 ? "" : sortNewFiles(guard, untracked, readWritten(), limit).diff;
}

/** A path as git writes it between quotes. */
function quoted(path: string): string {
  return path.replace(/[^ -~]|["\\]/g, (byte) => `\\${byte.charCodeAt(0).toString(8).padStart(3, "0")}`);
}

/** How many new files in the work tree of `cwd` `newFilesDiff` leaves out. Null when git does not say. */
export function countUnreadNewFiles(
  cwd: string,
  readWritten: () => WrittenFiles,
  limit: number,
): number | null {
  const guard = contentGuard(cwd);
  if (guard === null) return 0;
  const untracked = finishSteps(untrackedFiles(guard));
  if (untracked === null) return null;
  return untracked.length === 0 ? 0 : sortNewFiles(guard, untracked, readWritten(), limit).unread;
}
