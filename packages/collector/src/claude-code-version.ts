/**
 * claude-code-version.ts: which hook events the Claude Code of a profile knows.
 *
 * An older Claude Code ignores a whole settings file when it holds a hook event
 * it does not know: every hook in it, and the owner's permission rules. That was
 * tried with 1.0.52 to 2.1.78, and 2.1.112 no longer does it.
 * Its version stands in the session files it writes, so no program is started.
 */
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

/** The first Claude Code that knows an event, for those that came after the first hooks. */
const KNOWN_SINCE: Record<string, readonly [number, number, number]> = {
  UserPromptSubmit: [1, 0, 53],
  SessionStart: [1, 0, 62],
  SessionEnd: [1, 0, 85],
  PostToolUseFailure: [2, 0, 56],
  StopFailure: [2, 1, 78],
};

const VERSION = /^(\d+)\.(\d+)\.(\d+)/;

/** Whether this version of Claude Code knows a hook event. An unknown version knows them all. */
export function claudeCodeKnows(event: string, version: string | null): boolean {
  const since = KNOWN_SINCE[event];
  const parts = VERSION.exec(version ?? "")?.slice(1).map(Number);
  if (since === undefined || parts === undefined) return true;
  const differs = since.findIndex((part, index) => part !== parts[index]);
  return differs === -1 || parts[differs]! > since[differs]!;
}

/** The oldest of some versions, null when none is known. */
export function oldestVersion(versions: readonly (string | null)[]): string | null {
  const known = versions.filter((version) => version !== null);
  return known.sort((a, b) => a.localeCompare(b, "en", { numeric: true }))[0] ?? null;
}

/** How much of the end of a session file is read, more only when it names no version. */
const TAIL_BYTES = [64 * 1024, 8 * 1024 * 1024];
/** A file can name none, when only a title was written to it. */
const FILES_READ = 10;

function lastVersionIn(path: string): string | null {
  const file = openSync(path, "r");
  try {
    const { size } = fstatSync(file);
    for (const bytes of TAIL_BYTES) {
      const start = Math.max(0, size - bytes);
      const buffer = Buffer.alloc(size - start);
      const lines = buffer.toString("utf8", 0, readSync(file, buffer, 0, buffer.length, start)).split("\n");
      if (start > 0) lines.shift(); // It began before the part that was read.
      for (const line of lines.reverse()) {
        if (!line.includes('"version":"')) continue;
        try {
          const { version } = JSON.parse(line) as { version?: unknown };
          if (typeof version === "string" && VERSION.test(version)) return version;
        } catch {
          // A line that is still being written.
        }
      }
      if (start === 0) break;
    }
    return null;
  } finally {
    closeSync(file);
  }
}

/**
 * The version of the Claude Code that wrote the newest session file under a
 * profile folder. Null when nothing there says it.
 */
export function readClaudeCodeVersion(configDir: string): string | null {
  const root = join(configDir, "projects");
  const files: { path: string; mtimeMs: number }[] = [];
  const list = (folder: string): string[] => {
    try {
      return readdirSync(folder);
    } catch {
      return [];
    }
  };
  for (const project of list(root)) {
    for (const name of list(join(root, project))) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(root, project, name);
      try {
        const stats = statSync(path);
        if (stats.isFile()) files.push({ path, mtimeMs: stats.mtimeMs });
      } catch {
        // A link that leads nowhere, or a folder that may not be entered.
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { path } of files.slice(0, FILES_READ)) {
    try {
      const version = lastVersionIn(path);
      if (version !== null) return version;
    } catch {
      // Unreadable or gone by now. The next one can tell.
    }
  }
  return null;
}
