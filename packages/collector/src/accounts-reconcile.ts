/**
 * Ground-truth reconciliation of existing locally tailed sessions
 * (Antigravity, Codex, OpenCode) into `local_session_account`.
 *
 * Strictly deterministic: ONLY attributes a session whose recorded local file
 * path or database path provably resides inside a connected profile's canonical
 * `configDir` in `~/.seorak/accounts.json`. Never guesses or fabricates
 * attribution for ambiguous or unrecorded sessions.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize, sep } from "node:path";
import type { AccountRef } from "@seorak/types";
import {
  canonicalizeConfigDir,
  registeredAntigravityRoots,
  registeredCodexSessionRoots,
  registeredOpenCodeRoots,
} from "./accounts-registry.ts";
import { isPlainObject } from "./json-guards.ts";
import { recordLocalSessionAccountsIfMissing } from "./local-store.ts";
import {
  collectorDir,
  localHistoryDatabasePath,
} from "./paths.ts";

function isWithinCanonicalDir(targetPath: string, rootDir: string): boolean {
  const normTarget = normalize(targetPath);
  const normRoot = normalize(rootDir);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}${sep}`);
}

function safeCanonicalize(pathValue: string, home: string): string {
  try {
    return canonicalizeConfigDir(pathValue, home);
  } catch {
    return normalize(pathValue);
  }
}

/**
 * Reconcile already-tailed Antigravity, Codex, and OpenCode sessions with the
 * currently connected profiles in `accounts.json`. Fast no-op when `history.sqlite`
 * is absent or no matching profiles are registered.
 */
export function reconcileLocalTailedSessionAccounts(options: {
  directory?: string;
  homeDir?: string;
  openCodeDbPath?: string;
} = {}): number {
  const dir = options.directory ?? collectorDir();
  const home = options.homeDir ?? homedir();
  if (!existsSync(localHistoryDatabasePath(dir))) return 0;

  const entries: Array<{ sessionId: string; accountRef: AccountRef; recordedAt?: string }> = [];

  // 1. Antigravity: antigravity-tail.json maps absolute transcriptPath -> entry.sessionId.
  const agyRoots = registeredAntigravityRoots(dir)
    .map((p) => ({
      accountRef: p.accountRef,
      canonicalDir: safeCanonicalize(p.configDir, home),
    }))
    .sort((a, b) => b.canonicalDir.length - a.canonicalDir.length);
  const agyTailPath = join(dir, "antigravity-tail.json");
  if (agyRoots.length > 0 && existsSync(agyTailPath)) {
    try {
      const parsed = JSON.parse(readFileSync(agyTailPath, "utf8")) as unknown;
      if (isPlainObject(parsed) && isPlainObject(parsed.files)) {
        for (const [transcriptPath, fileState] of Object.entries(parsed.files)) {
          if (!isPlainObject(fileState)) continue;
          const sessionId =
            typeof fileState.sessionId === "string" && fileState.sessionId.length > 0
              ? fileState.sessionId
              : null;
          if (!sessionId) continue;
          const canonicalTranscript = safeCanonicalize(transcriptPath, home);
          const matched = agyRoots.find((root) =>
            isWithinCanonicalDir(canonicalTranscript, root.canonicalDir),
          );
          if (!matched) continue;
          entries.push({
            sessionId,
            accountRef: matched.accountRef,
            ...(typeof fileState.lastActivityAt === "string"
              ? { recordedAt: fileState.lastActivityAt }
              : {}),
          });
        }
      }
    } catch {
      // Ignore unreadable tail state.
    }
  }

  // 2. Codex: codex-tail.json maps absolute rollout path -> entry.sessionId.
  const codexRoots = registeredCodexSessionRoots(dir)
    .map((p) => ({
      accountRef: p.accountRef,
      canonicalSessionsRoot: safeCanonicalize(p.sessionsRoot, home),
    }))
    .sort((a, b) => b.canonicalSessionsRoot.length - a.canonicalSessionsRoot.length);
  const codexTailPath = join(dir, "codex-tail.json");
  if (codexRoots.length > 0 && existsSync(codexTailPath)) {
    try {
      const parsed = JSON.parse(readFileSync(codexTailPath, "utf8")) as unknown;
      if (isPlainObject(parsed) && isPlainObject(parsed.files)) {
        for (const [rolloutPath, fileState] of Object.entries(parsed.files)) {
          if (!isPlainObject(fileState)) continue;
          const sessionId =
            typeof fileState.sessionId === "string" && fileState.sessionId.length > 0
              ? fileState.sessionId
              : null;
          if (!sessionId) continue;
          const canonicalRollout = safeCanonicalize(rolloutPath, home);
          const matched = codexRoots.find((root) =>
            isWithinCanonicalDir(canonicalRollout, root.canonicalSessionsRoot),
          );
          if (!matched) continue;
          entries.push({
            sessionId,
            accountRef: matched.accountRef,
            ...(typeof fileState.lastActivityAt === "string"
              ? { recordedAt: fileState.lastActivityAt }
              : {}),
          });
        }
      }
    } catch {
      // Ignore unreadable tail state.
    }
  }

  // 3. OpenCode: opencode-tail.json records sessions tailed from opencode.db.
  const openCodeRoots = registeredOpenCodeRoots(dir).map((p) => ({
    accountRef: p.accountRef,
    canonicalDir: safeCanonicalize(p.configDir, home),
  }));
  const openCodeTailPath = join(dir, "opencode-tail.json");
  if (openCodeRoots.length > 0 && existsSync(openCodeTailPath)) {
    const dbPath =
      options.openCodeDbPath ??
      process.env.SEORAK_OPENCODE_DB ??
      join(home, ".local", "share", "opencode", "opencode.db");
    const dbDir = safeCanonicalize(dirname(dbPath), home);
    const matched = openCodeRoots.find((root) => root.canonicalDir === dbDir);
    if (matched) {
      try {
        const parsed = JSON.parse(readFileSync(openCodeTailPath, "utf8")) as unknown;
        if (isPlainObject(parsed) && isPlainObject(parsed.sessions)) {
          for (const [sessionId, sessionState] of Object.entries(parsed.sessions)) {
            if (!sessionId || !isPlainObject(sessionState)) continue;
            if (sessionState.skip === true) continue;
            entries.push({
              sessionId,
              accountRef: matched.accountRef,
              ...(typeof sessionState.lastActivityAt === "string"
                ? { recordedAt: sessionState.lastActivityAt }
                : {}),
            });
          }
        }
      } catch {
        // Ignore unreadable tail state.
      }
    }
  }

  if (entries.length === 0) return 0;
  try {
    return recordLocalSessionAccountsIfMissing(entries, dir);
  } catch {
    return 0;
  }
}
