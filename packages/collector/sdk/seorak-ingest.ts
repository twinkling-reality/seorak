/**
 * seorak-ingest.ts - Zero-dependency standalone TypeScript emitter SDK for
 * Seorak Open Local Ingest (`POST /v1/ingest`, ADR 010; see
 * `docs/specs/open-local-ingest.md`).
 *
 * Uses ONLY `node:*` built-in modules and global `fetch`. Single-file
 * copy-pasteable into external multi-agent orchestrators (Salidium, custom
 * Node/TypeScript harnesses) with zero npm or workspace dependencies.
 *
 * Privacy contract:
 *   - Raw file paths, directories, git remotes, prompts, shell commands, and
 *     diffs NEVER appear in any returned event or HTTP request body.
 *   - Paths passed to `saltedRepoId`, `saltedFileId`, `saltedDirId`,
 *     `fileIdentity`, or `toolCall({ filePath })` are canonicalized and hashed
 *     locally with `<SEORAK_DIR>/repo-salt` (`sha256(salt + "\0" + seed)`) and
 *     discarded before constructing the wire object.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";

export const SEORAK_INGEST_SCHEMA_VERSION = 1 as const;
export const SEORAK_INGEST_MAX_EVENTS = 500;
export const SEORAK_INGEST_MAX_BYTES = 524_288;
export const SEORAK_DEFAULT_INGEST_URL = "http://127.0.0.1:4317/v1/ingest";

export const KNOWN_TOOL_NAMES = [
  "Task",
  "Bash",
  "BashOutput",
  "KillShell",
  "KillBash",
  "Glob",
  "Grep",
  "Read",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "ExitPlanMode",
  "SlashCommand",
  "ListMcpResources",
  "ReadMcpResource",
  "Shell",
  "ApplyPatch",
] as const;

export type KnownToolName = (typeof KNOWN_TOOL_NAMES)[number];
export type SanitizedToolName = KnownToolName | "mcp" | "other";

export type FileCategory =
  | "source"
  | "test"
  | "config"
  | "styles"
  | "docs"
  | "data"
  | "other";

export type FileLanguage =
  | "typescript"
  | "javascript"
  | "python"
  | "rust"
  | "go"
  | "java"
  | "kotlin"
  | "swift"
  | "c"
  | "cpp"
  | "csharp"
  | "ruby"
  | "php"
  | "shell"
  | "lua"
  | "html"
  | "css"
  | "sql"
  | "markdown"
  | "json"
  | "yaml"
  | "toml"
  | "vue"
  | "svelte";

export type BranchWorkType = "feature" | "fix" | "refactor" | "chore" | "other";
export type UndoKind = "reset-hard" | "restore" | "clean" | "revert";
export type VerificationCheckKind = "test" | "build" | "typecheck" | "lint";
export type RunVerificationStatus =
  | "clean"
  | "stale_verification"
  | "hygiene_warning"
  | "unverified";
export type SessionTurnOutcome = "completed" | "failed";
export type SessionEndReason =
  | "clear"
  | "resume"
  | "logout"
  | "prompt_input_exit"
  | "bypass_permissions_disabled"
  | "other";

export interface SessionCapabilities {
  hasTokens: boolean;
  hasCacheTokens: boolean;
  cost: "billed" | "estimated" | "none";
  toolResult: "both" | "failures-only" | "passes-only" | "none";
  endReason?: boolean;
  duration?: "measured" | "inferred";
  verification?: "both" | "failures-only" | "passes-only" | "none";
  costScope?: "call" | "session";
  usageWindow?: "count" | "ratio" | "both" | "none";
}

export interface SessionHygieneFacts {
  diffInspected: boolean;
  testFilesDeleted: number;
  testCasesDeleted: number;
  skipsAdded: number;
  suppressionsAdded: number;
  editThrashFiles: number;
  assertionsWeakened?: number;
  gateFilesModified?: number;
  emptyCatchesAdded?: number;
}

export interface RunVerificationReceipt {
  status: RunVerificationStatus;
  editCalls: number;
  verifiedKinds: VerificationCheckKind[];
  verificationRunsTotal: number;
  verificationRunsPassed: number;
  lastVerificationPassed: boolean | null;
  unverifiedEditsAfterCheck: number;
  hygiene: SessionHygieneFacts;
}

export interface SessionStartEvent {
  kind: "session.start";
  eventId: string;
  sessionId: string;
  at: string;
  repoId: string;
  repoLabel: string;
  agent: string;
  agentVersion: string;
  capabilities?: SessionCapabilities;
  branchWorkType?: BranchWorkType;
  githubRepository?: string;
  parentSessionId?: string;
  rootSessionId?: string;
  depth?: number;
  startedIntoFullMachine?: boolean;
  accountRef?: string;
}

export interface SessionPromptEvent {
  kind: "session.prompt";
  eventId: string;
  sessionId: string;
  at: string;
}

export interface SessionTurnEvent {
  kind: "session.turn";
  eventId: string;
  sessionId: string;
  at: string;
  outcome: SessionTurnOutcome;
}

export interface ToolCallModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The part of `cacheWriteTokens` that Claude keeps for one hour, which costs more. Leave
   *  it out when you do not know, and then all of them are priced as five minutes. */
  cacheWrite1hTokens?: number;
  costUsd: number;
}

export interface ToolCallEvent {
  kind: "tool.call";
  eventId: string;
  sessionId: string;
  at: string;
  toolName: SanitizedToolName;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  errored?: boolean;
  models?: ToolCallModelUsage[];
  linesAdded?: number;
  linesRemoved?: number;
  fileId?: string;
  dirId?: string;
  fileCategory?: FileCategory;
  fileLabel?: string;
  dirLabel?: string;
  verificationKind?: VerificationCheckKind;
  verificationPassed?: boolean;
  alsoPassedKinds?: VerificationCheckKind[];
  unresolvedKinds?: VerificationCheckKind[];
  fileLanguage?: FileLanguage;
  undoKind?: UndoKind;
  spawnedSessionId?: string;
  spawnedSessionIds?: string[];
}

export interface SessionTokenModelTotals {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface SessionTokensEvent {
  kind: "session.tokens";
  eventId: string;
  sessionId: string;
  at: string;
  models: SessionTokenModelTotals[];
}

export interface SessionIntegrityEvent {
  kind: "session.integrity";
  eventId: string;
  sessionId: string;
  at: string;
  repoId: string;
  repoLabel: string;
  receipt: RunVerificationReceipt;
  rescuedFromSessionId?: string;
  rescuedFromAgent?: string;
  rescuedFilesCount?: number;
}

export interface SessionEndEvent {
  kind: "session.end";
  eventId: string;
  sessionId: string;
  at: string;
  reason: SessionEndReason;
}

export type SeorakIngestEvent =
  | SessionStartEvent
  | SessionPromptEvent
  | SessionTurnEvent
  | ToolCallEvent
  | SessionTokensEvent
  | SessionIntegrityEvent
  | SessionEndEvent;

export interface SaltOptions {
  /** Explicit machine salt override (when omitted, reads/creates `<stateDir>/repo-salt`). */
  salt?: string;
  /** Collector state directory override (defaults to `$SEORAK_DIR` or `~/.seorak`). */
  stateDir?: string;
}

export class SeorakIngestError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "SeorakIngestError";
    if (status !== undefined) {
      this.status = status;
    }
  }
}

const KNOWN_TOOL_SET: ReadonlySet<string> = new Set(KNOWN_TOOL_NAMES);

const EXTENSION_CATEGORY: Readonly<Record<string, FileCategory>> = {
  ts: "source", tsx: "source", mts: "source", cts: "source",
  js: "source", jsx: "source", mjs: "source", cjs: "source",
  py: "source", pyi: "source", rb: "source", go: "source", rs: "source",
  java: "source", kt: "source", kts: "source", swift: "source",
  c: "source", h: "source", cpp: "source", hpp: "source", cc: "source",
  cxx: "source", hxx: "source", hh: "source", cs: "source", php: "source",
  sh: "source", zsh: "source", bash: "source", fish: "source", lua: "source",
  vue: "source", svelte: "source", astro: "source", html: "source", htm: "source",
  ipynb: "source",
  css: "styles", scss: "styles", sass: "styles", less: "styles", styl: "styles",
  md: "docs", mdx: "docs", rst: "docs", adoc: "docs", txt: "docs",
  json: "config", jsonc: "config", yaml: "config", yml: "config", toml: "config",
  ini: "config", plist: "config", env: "config", properties: "config",
  conf: "config", lock: "config",
  csv: "data", tsv: "data", sql: "data", jsonl: "data", ndjson: "data",
  parquet: "data", sqlite: "data", db: "data",
};

const EXTENSION_LANGUAGE: Readonly<Record<string, FileLanguage>> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", pyi: "python",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin", kts: "kotlin",
  swift: "swift",
  c: "c", h: "c",
  cpp: "cpp", cxx: "cpp", cc: "cpp", hpp: "cpp", hxx: "cpp", hh: "cpp",
  cs: "csharp",
  rb: "ruby",
  php: "php",
  sh: "shell", bash: "shell", zsh: "shell", fish: "shell",
  lua: "lua",
  html: "html", htm: "html",
  css: "css", scss: "css", sass: "css", less: "css", styl: "css",
  sql: "sql",
  md: "markdown", mdx: "markdown",
  json: "json", jsonc: "json",
  yaml: "yaml", yml: "yaml",
  toml: "toml",
  vue: "vue",
  svelte: "svelte",
};

const TEST_SEGMENT_RE = /(^|\/)(__tests__|__mocks__|tests?|specs?)(\/|$)/;
const TEST_BASENAME_RE = /(\.(test|spec)\.[^.]+|_test\.[^.]+)$/;
const SALTED_HASH_RE = /^[0-9a-f]{64}$/;

/** Resolve the local Seorak collector directory (`$SEORAK_DIR` or `~/.seorak`). */
export function resolveSeorakStateDir(stateDir?: string): string {
  const raw = stateDir ?? process.env.SEORAK_DIR ?? join(homedir(), ".seorak");
  return resolve(raw);
}

/**
 * Resolve a local path, canonicalizing symlinks via `realpathSync` on the
 * deepest existing ancestor so `/var/folders/...` on macOS matches git's
 * `/private/var/folders/...` toplevel even for prospective file paths.
 */
export function resolveLocalPath(targetPath: string): string {
  const abs = resolve(targetPath);
  let cursor = abs;
  const tail: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  try {
    const canonicalBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
    return tail.length > 0 ? join(canonicalBase, ...tail) : canonicalBase;
  } catch {
    return abs;
  }
}

/** Far longer than a salt (64 hex characters); past it the file is not read. */
const SALT_FILE_MAX_BYTES = 4_096;

/** The salt each salt path gave this process, read or created: kept for the life of the process. */
const keptSalts = new Map<string, string>();

/** The salt this process uses for a path whose file gave none, until the file gives one. */
const ownSalts = new Map<string, string>();

function keepSalt(saltPath: string, salt: string): string {
  keptSalts.set(saltPath, salt);
  return salt;
}

/**
 * The salt in `saltPath` when it is a regular file of at most
 * `SALT_FILE_MAX_BYTES` holding one; null otherwise. Never throws.
 *
 * The same reading as the collector's own (`src/git/identity.ts`), so both
 * derive the same ids from one file. The file is opened without blocking and
 * without making a terminal this process's controlling one, then checked to
 * be a regular file on the open descriptor itself, so a FIFO in its place is
 * never waited on. A link is opened only when this user owns it and what it
 * names is a regular file, and the file it opens must be this user's, as
 * fstat on the descriptor answers. A path that is neither a link nor a
 * regular file is not opened at all. A salt this user owns that others could
 * read is narrowed to owner-only through that same descriptor, never by path.
 */
function readSaltFile(saltPath: string): string | null {
  const uid = process.getuid?.() ?? -1;
  let seen: Stats | null;
  try {
    seen = lstatSync(saltPath);
  } catch {
    seen = null;
  }
  let throughLink = false;
  if (seen?.isSymbolicLink()) {
    if (seen.uid !== uid) return null;
    try {
      // What the link names, looked at before anything is opened. The fstat after the open still decides.
      if (!statSync(saltPath).isFile()) return null;
    } catch {
      return null;
    }
    throughLink = true;
  } else if (seen !== null && !seen.isFile()) {
    return null;
  }
  let descriptor: number;
  try {
    descriptor = openSync(
      saltPath,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY | (throughLink ? 0 : constants.O_NOFOLLOW),
    );
  } catch {
    return null;
  }
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) return null;
    if (throughLink && stats.uid !== uid) return null;
    if (stats.uid === uid && (stats.mode & 0o077) !== 0) {
      try {
        fchmodSync(descriptor, 0o600);
      } catch {
        // Left as it is: reading goes on either way.
      }
    }
    // One byte past the bound says it is too long without reading the rest.
    const buffer = Buffer.allocUnsafe(SALT_FILE_MAX_BYTES + 1);
    const read = readSync(descriptor, buffer, 0, buffer.length, null);
    if (read > SALT_FILE_MAX_BYTES) return null;
    const salt = buffer.subarray(0, read).toString("utf8").trim();
    return salt.length > 0 ? salt : null;
  } catch {
    return null;
  } finally {
    try {
      closeSync(descriptor);
    } catch {
      // Nothing more is read from it.
    }
  }
}

/**
 * Create the salt file whole, as the collector does: every byte is written to
 * an owner-only temp file in the same folder and synced, then the temp file is
 * hard-linked into place. A reader never sees the salt empty or part-written,
 * and the link fails when the name is taken, so the first process to link wins
 * and every other reads the winner's value back. Where hard links are not
 * supported, the salt is created in place with an exclusive create instead.
 * Nothing that exists is replaced or written through, and the temp file is
 * always removed.
 *
 * The salt when this process put it in place; null when another process did
 * first, or nothing can be written.
 */
function createSaltFile(saltPath: string): string | null {
  const salt = randomBytes(32).toString("hex");
  const folder = dirname(saltPath);
  try {
    mkdirSync(folder, { recursive: true });
  } catch {
    return null;
  }
  const temp = join(folder, `.repo-salt.tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
  let made = false;
  try {
    const descriptor = openSync(temp, "wx", 0o600);
    made = true;
    try {
      const bytes = Buffer.from(salt, "utf8");
      for (let written = 0; written < bytes.length; ) {
        written += writeSync(descriptor, bytes, written, bytes.length - written);
      }
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    linkSync(temp, saltPath);
    return salt;
  } catch (error) {
    if (made && (error as NodeJS.ErrnoException).code === "EEXIST") return null;
  } finally {
    if (made) {
      try {
        unlinkSync(temp);
      } catch {
        // Gone already, or the folder refuses: nothing more to do.
      }
    }
  }
  // No hard link here, or the temp file could not be written: the exclusive create in place.
  try {
    writeFileSync(saltPath, salt, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return salt;
  } catch {
    return null;
  }
}

/**
 * Read `<stateDir>/repo-salt`, or create a `0o600` 32-random-byte hex salt
 * whole when the file is absent. Accepts an explicit `options.salt` override
 * for remote orchestrators, which never touches the file and is never kept.
 *
 * The file is read and created exactly as the collector reads and creates it
 * (see `readSaltFile` and `createSaltFile`), and never throws for anything
 * about the file. A salt read or created is kept for the life of the process
 * and never read again, so a fault later never changes this process's ids.
 * When the file gives no salt and none can be created, this process uses one
 * salt of its own for that path, reads the file again on each call (never
 * creating it), and the first salt the file gives replaces its own once and
 * is kept. Ids made from a salt of the process's own do not match the
 * collector's.
 */
export function readOrCreateRepoSalt(options: SaltOptions = {}): string {
  if (options.salt !== undefined) {
    const trimmed = options.salt.trim();
    if (trimmed.length === 0) {
      throw new SeorakIngestError("explicit salt option must not be empty");
    }
    return trimmed;
  }

  const saltPath = join(resolveSeorakStateDir(options.stateDir), "repo-salt");
  const kept = keptSalts.get(saltPath);
  if (kept !== undefined) return kept;
  const own = ownSalts.get(saltPath);
  if (own !== undefined) {
    const again = readSaltFile(saltPath);
    if (again === null) return own;
    ownSalts.delete(saltPath);
    return keepSalt(saltPath, again);
  }
  const existing = readSaltFile(saltPath);
  if (existing !== null) return keepSalt(saltPath, existing);
  const created = createSaltFile(saltPath);
  if (created !== null) return keepSalt(saltPath, created);
  // Either another process put its salt in place between our read and our
  // create, or we cannot persist one. Prefer the persisted value if one is
  // now there: every process on this machine then converges on one salt.
  const winner = readSaltFile(saltPath);
  if (winner !== null) return keepSalt(saltPath, winner);
  const fresh = randomBytes(32).toString("hex");
  ownSalts.set(saltPath, fresh);
  return fresh;
}

/** Compute Seorak's machine-salted SHA-256 digest: `sha256(salt + "\0" + seed)`. */
export function saltedHash(seed: string, options: SaltOptions = {}): string {
  const salt = readOrCreateRepoSalt(options);
  return createHash("sha256")
    .update(salt, "utf8")
    .update("\0", "utf8")
    .update(seed, "utf8")
    .digest("hex");
}

function runIsolatedGit(cwd: string, args: string[]): string | null {
  if (!existsSync(cwd)) return null;
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (key.startsWith("GIT_")) delete cleanEnv[key];
  }
  // Git starts in `cwd`, where an entry of PATH that is not absolute finds the repository's own programs.
  const folders = (cleanEnv.PATH ?? "").split(delimiter).filter((folder) => isAbsolute(folder));
  cleanEnv.PATH = folders.join(delimiter) || "/usr/bin:/bin:/usr/sbin:/sbin";
  cleanEnv.GIT_OPTIONAL_LOCKS = "0";
  cleanEnv.GIT_TERMINAL_PROMPT = "0";
  cleanEnv.GIT_ATTR_NOSYSTEM = "1";
  cleanEnv.GIT_NO_LAZY_FETCH = "1";
  cleanEnv.GIT_ALLOW_PROTOCOL = "none";
  cleanEnv.GIT_NO_REPLACE_OBJECTS = "1";
  cleanEnv.GIT_GRAFT_FILE = "/dev/null/grafts";
  const res = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.attributesFile=/dev/null",
      ...args,
    ],
    {
      cwd,
      env: cleanEnv,
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  return res.stdout.trim();
}

function normalizeOriginUrl(rawOrigin: string): string {
  let normalized = rawOrigin.trim().toLowerCase();
  if (normalized.endsWith(".git")) normalized = normalized.slice(0, -4);
  if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return normalized;
}

function lookupLedgerRepoId(
  stateDir: string,
  rootKey: string | null,
  origin: string | null,
  anchorPath: string,
): string | null {
  const ledgerPath = join(stateDir, "repo-identity.json");
  if (!existsSync(ledgerPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
      version?: unknown;
      entries?: unknown;
    };
    if (parsed.version !== 2 || !Array.isArray(parsed.entries)) return null;
    const entries = parsed.entries as Array<Record<string, unknown>>;
    const rootConflicts = (entry: Record<string, unknown>): boolean =>
      rootKey !== null &&
      typeof entry.rootKey === "string" &&
      entry.rootKey !== rootKey;

    if (rootKey !== null) {
      const byRoot = entries.find(
        (e) =>
          typeof e.repoId === "string" &&
          SALTED_HASH_RE.test(e.repoId) &&
          e.rootKey === rootKey,
      );
      if (byRoot) return byRoot.repoId as string;
    }
    if (origin !== null) {
      const byOrigin = entries.find(
        (e) =>
          typeof e.repoId === "string" &&
          SALTED_HASH_RE.test(e.repoId) &&
          Array.isArray(e.origins) &&
          e.origins.includes(origin) &&
          !rootConflicts(e),
      );
      if (byOrigin) return byOrigin.repoId as string;
    }
    const byPath = entries.find(
      (e) =>
        typeof e.repoId === "string" &&
        SALTED_HASH_RE.test(e.repoId) &&
        Array.isArray(e.toplevels) &&
        e.toplevels.includes(anchorPath) &&
        !rootConflicts(e),
    );
    return byPath ? (byPath.repoId as string) : null;
  } catch {
    return null;
  }
}

/**
 * Resolve `{ repoId, repoLabel, toplevel }` using the same salt, git origin /
 * toplevel, and `repo-identity.json` rules as the Seorak collector daemon.
 */
export function resolveRepoIdentity(
  repoPath: string,
  options: SaltOptions & { resolveGit?: boolean } = {},
): { repoId: string; repoLabel: string; toplevel: string | null } {
  const salt = readOrCreateRepoSalt(options);
  const canonical = resolveLocalPath(repoPath);

  let toplevel: string | null = null;
  let origin: string | null = null;
  let rootKey: string | null = null;

  if (options.resolveGit !== false && existsSync(canonical)) {
    const gitTop = runIsolatedGit(canonical, ["rev-parse", "--show-toplevel"]);
    if (gitTop !== null && gitTop.length > 0) {
      toplevel = resolveLocalPath(gitTop);
      const rawOrigin = runIsolatedGit(toplevel, [
        "config",
        "--get",
        "remote.origin.url",
      ]);
      if (rawOrigin !== null && rawOrigin.length > 0) {
        origin = normalizeOriginUrl(rawOrigin);
      }
      const isShallow = runIsolatedGit(toplevel, [
        "rev-parse",
        "--is-shallow-repository",
      ]);
      if (isShallow !== "true") {
        const rootsOut = runIsolatedGit(toplevel, [
          "rev-list",
          "--max-parents=0",
          "HEAD",
        ]);
        if (rootsOut !== null && rootsOut.length > 0) {
          const roots = rootsOut
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => /^[0-9a-f]{7,40}$/.test(line))
            .sort();
          if (roots[0] !== undefined) {
            rootKey = createHash("sha256")
              .update(salt, "utf8")
              .update("\0root:", "utf8")
              .update(roots[0], "utf8")
              .digest("hex");
          }
        }
      }
    }
  }

  const anchorPath = toplevel ?? canonical;
  const repoLabel = safeLabel(anchorPath);

  if (options.salt === undefined) {
    const stateDir = resolveSeorakStateDir(options.stateDir);
    const ledgerMatch = lookupLedgerRepoId(stateDir, rootKey, origin, anchorPath);
    if (ledgerMatch !== null) {
      return { repoId: ledgerMatch, repoLabel, toplevel };
    }
  }

  const seed = origin ?? anchorPath;
  const repoId = createHash("sha256")
    .update(salt, "utf8")
    .update("\0", "utf8")
    .update(seed, "utf8")
    .digest("hex");

  return { repoId, repoLabel, toplevel };
}

/** Compute the 64-hex salted `repoId` for a repository path. */
export function saltedRepoId(
  repoPath: string,
  options: SaltOptions & { resolveGit?: boolean } = {},
): string {
  return resolveRepoIdentity(repoPath, options).repoId;
}

/** Compute the 64-hex salted `fileId` for a file path (canonicalized locally). */
export function saltedFileId(
  filePath: string,
  options: SaltOptions = {},
): string {
  return saltedHash(resolveLocalPath(filePath), options);
}

/** Compute the 64-hex salted `dirId` for a directory path (canonicalized locally). */
export function saltedDirId(
  dirPath: string,
  options: SaltOptions = {},
): string {
  return saltedHash(resolveLocalPath(dirPath), options);
}

/** Strip directory prefixes and path separators to produce a bounded basename label. */
export function safeLabel(pathOrName: string): string {
  const parts = pathOrName.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const last = parts.at(-1) ?? "";
  return last.replaceAll("/", "").replaceAll("\\", "").slice(0, 255);
}

/** Derive Seorak's closed 7-bucket `FileCategory` from a local file path. */
export function deriveFileCategory(filePath: string): FileCategory {
  const normalized = filePath.replaceAll("\\", "/");
  const base = basename(normalized);
  if (TEST_BASENAME_RE.test(base) || TEST_SEGMENT_RE.test(normalized)) {
    return "test";
  }
  const dot = base.lastIndexOf(".");
  if (dot <= 0) {
    return base.startsWith(".") ? "config" : "other";
  }
  const ext = base.slice(dot + 1).toLowerCase();
  return EXTENSION_CATEGORY[ext] ?? "other";
}

/** Derive Seorak's closed `FileLanguage` family from a local file path. */
export function deriveFileLanguage(filePath: string): FileLanguage | undefined {
  const base = basename(filePath.replaceAll("\\", "/"));
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const ext = base.slice(dot + 1).toLowerCase();
  return EXTENSION_LANGUAGE[ext];
}

/** Derive complete content-free salted file identity fields for `tool.call`. */
export function fileIdentity(
  filePath: string,
  options: SaltOptions & { includeLabels?: boolean } = {},
): {
  fileId: string;
  dirId: string;
  fileCategory: FileCategory;
  fileLanguage?: FileLanguage;
  fileLabel?: string;
  dirLabel?: string;
} {
  const canonical = resolveLocalPath(filePath);
  const dir = dirname(canonical);
  const language = deriveFileLanguage(canonical);
  return {
    fileId: saltedHash(canonical, options),
    dirId: saltedHash(dir, options),
    fileCategory: deriveFileCategory(canonical),
    ...(language !== undefined ? { fileLanguage: language } : {}),
    ...(options.includeLabels === true
      ? { fileLabel: safeLabel(canonical), dirLabel: safeLabel(dir) }
      : {}),
  };
}

/**
 * Sanitize an arbitrary vendor/router model string (such as `ollama/qwen3:32b`
 * or `anthropic/claude-sonnet-4-5`) into `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`.
 */
export function sanitizeModelId(rawModel: string): string {
  const replaced = rawModel
    .trim()
    .replace(/[:/\\]+/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/[-._]+$/, "");
  if (replaced.length === 0) return "unknown-model";
  return replaced.slice(0, 64);
}

/** Sanitize an orchestrator/agent identifier into `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`. */
export function sanitizeAgentId(rawAgent: string): string {
  const replaced = rawAgent
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "");
  if (replaced.length === 0) {
    throw new SeorakIngestError(`invalid agent identifier: "${rawAgent}"`);
  }
  return replaced.slice(0, 64);
}

/** Sanitize an agent version string into `/^[0-9A-Za-z._+-]{1,64}$/`. */
export function sanitizeAgentVersion(rawVersion: string | undefined): string {
  if (!rawVersion) return "unknown";
  const cleaned = rawVersion.trim().replace(/[^0-9A-Za-z._+-]+/g, "-");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "unknown";
}

/**
 * Map a tool name into Seorak's closed `KnownToolName | "mcp" | "other"` set.
 * MCP server tool names (`mcp__*`, `mcp_*`, `mcp:*`, `mcp.*`) collapse to `"mcp"`, and
 * `Agent`, what Claude Code calls its launcher of subagents today, is `"Task"`.
 */
export function sanitizeToolName(rawToolName: string): SanitizedToolName {
  const trimmed = rawToolName.trim();
  if (KNOWN_TOOL_SET.has(trimmed)) {
    return trimmed as KnownToolName;
  }
  if (/^mcp[_:./]/i.test(trimmed) || trimmed.toLowerCase() === "mcp") {
    return "mcp";
  }
  if (trimmed === "Agent") return "Task";
  return "other";
}

/**
 * Register a local git repository in `<stateDir>/repos.json` so the on-machine
 * collector daemon's commit watcher and 3d/7d/30d line-survival sweeps include it.
 */
export function registerLocalRepo(
  repoPath: string,
  options: SaltOptions & { nowIso?: string } = {},
): { registered: boolean; repoId: string; repoLabel: string; toplevel: string } | null {
  const resolved = resolveRepoIdentity(repoPath, { ...options, resolveGit: true });
  if (resolved.toplevel === null) return null;

  const stateDir = resolveSeorakStateDir(options.stateDir);
  const registryPath = join(stateDir, "repos.json");
  let registry: Record<string, unknown> = {};
  try {
    if (existsSync(registryPath)) {
      const parsed = JSON.parse(readFileSync(registryPath, "utf8")) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        registry = { ...(parsed as Record<string, unknown>) };
      }
    }
  } catch {
    registry = {};
  }

  registry[resolved.repoId] = {
    toplevel: resolved.toplevel,
    repoLabel: resolved.repoLabel,
    lastSeenAt: options.nowIso ?? new Date().toISOString(),
  };

  mkdirSync(stateDir, { recursive: true });
  const tmpPath = `${registryPath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(registry), "utf8");
  renameSync(tmpPath, registryPath);

  return {
    registered: true,
    repoId: resolved.repoId,
    repoLabel: resolved.repoLabel,
    toplevel: resolved.toplevel,
  };
}

// ---------------------------------------------------------------------------
// Strict Content-Free Event Builders
// ---------------------------------------------------------------------------

/** The prefix keeps the event apart from those of an older Seorak, whose usage is left out:
 *  under the name of an agent that Seorak reads itself, a bare UUID marks one of them. */
function defaultEventId(): string {
  return `ext-${randomUUID()}`;
}

function assertBoundedId(value: string, name: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 256) {
    throw new SeorakIngestError(`${name} must be 1..256 characters`);
  }
  return trimmed;
}

function assertSaltedDigest(value: string, name: string): string {
  if (!SALTED_HASH_RE.test(value)) {
    throw new SeorakIngestError(`${name} must be a 64-character lowercase hex digest`);
  }
  return value;
}

function assertNonNegativeInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SeorakIngestError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function hourWritesOf(hourWrites: number, cacheWriteTokens: number): number {
  assertNonNegativeInt(hourWrites, "models.cacheWrite1hTokens");
  if (hourWrites > cacheWriteTokens) {
    throw new SeorakIngestError(
      "cacheWrite1hTokens is a part of cacheWriteTokens and cannot be more",
    );
  }
  return hourWrites;
}

function assertNonNegativeNumber(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new SeorakIngestError(`${name} must be a finite non-negative number`);
  }
  return value;
}

function normalizeIsoTimestamp(at?: string | Date): string {
  if (at === undefined) return new Date().toISOString();
  const date = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(date.getTime())) {
    throw new SeorakIngestError("invalid event timestamp");
  }
  return date.toISOString();
}

export interface SessionStartInput {
  sessionId: string;
  repoId: string;
  repoLabel: string;
  agent: string;
  agentVersion?: string;
  capabilities?: SessionCapabilities;
  branchWorkType?: BranchWorkType;
  githubRepository?: string;
  parentSessionId?: string;
  rootSessionId?: string;
  depth?: number;
  startedIntoFullMachine?: boolean;
  eventId?: string;
  at?: string | Date;
}

export function sessionStart(input: SessionStartInput): SessionStartEvent {
  if (input.depth !== undefined) {
    assertNonNegativeInt(input.depth, "depth");
    if (input.depth > 64) {
      throw new SeorakIngestError("session.start depth must be in 0..64");
    }
  }
  return {
    kind: "session.start",
    eventId: assertBoundedId(input.eventId ?? defaultEventId(), "eventId"),
    sessionId: assertBoundedId(input.sessionId, "sessionId"),
    at: normalizeIsoTimestamp(input.at),
    repoId: assertSaltedDigest(input.repoId, "repoId"),
    repoLabel: safeLabel(input.repoLabel),
    agent: sanitizeAgentId(input.agent),
    agentVersion: sanitizeAgentVersion(input.agentVersion),
    ...(input.capabilities !== undefined ? { capabilities: { ...input.capabilities } } : {}),
    ...(input.branchWorkType !== undefined ? { branchWorkType: input.branchWorkType } : {}),
    ...(input.githubRepository !== undefined ? { githubRepository: input.githubRepository } : {}),
    ...(input.parentSessionId !== undefined
      ? { parentSessionId: assertBoundedId(input.parentSessionId, "parentSessionId") }
      : {}),
    ...(input.rootSessionId !== undefined
      ? { rootSessionId: assertBoundedId(input.rootSessionId, "rootSessionId") }
      : {}),
    ...(input.depth !== undefined ? { depth: input.depth } : {}),
    ...(input.startedIntoFullMachine !== undefined
      ? { startedIntoFullMachine: input.startedIntoFullMachine }
      : {}),
  };
}

export interface SessionPromptInput {
  sessionId: string;
  eventId?: string;
  at?: string | Date;
}

export function sessionPrompt(input: SessionPromptInput): SessionPromptEvent {
  return {
    kind: "session.prompt",
    eventId: assertBoundedId(input.eventId ?? defaultEventId(), "eventId"),
    sessionId: assertBoundedId(input.sessionId, "sessionId"),
    at: normalizeIsoTimestamp(input.at),
  };
}

export interface SessionTurnInput {
  sessionId: string;
  outcome: SessionTurnOutcome;
  eventId?: string;
  at?: string | Date;
}

export function sessionTurn(input: SessionTurnInput): SessionTurnEvent {
  if (input.outcome !== "completed" && input.outcome !== "failed") {
    throw new SeorakIngestError(`invalid session.turn outcome: "${String(input.outcome)}"`);
  }
  return {
    kind: "session.turn",
    eventId: assertBoundedId(input.eventId ?? defaultEventId(), "eventId"),
    sessionId: assertBoundedId(input.sessionId, "sessionId"),
    at: normalizeIsoTimestamp(input.at),
    outcome: input.outcome,
  };
}

export interface ToolCallInput {
  sessionId: string;
  toolName: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  errored?: boolean;
  models?: ToolCallModelUsage[];
  linesAdded?: number;
  linesRemoved?: number;
  /** Optional local file path hashed and discarded on-machine (never sent on wire). */
  filePath?: string;
  includeFileLabels?: boolean;
  saltOptions?: SaltOptions;
  fileId?: string;
  dirId?: string;
  fileCategory?: FileCategory;
  fileLabel?: string;
  dirLabel?: string;
  fileLanguage?: FileLanguage;
  verificationKind?: VerificationCheckKind;
  verificationPassed?: boolean;
  /** The other kinds that the exit code of the same command line proves passed. */
  alsoPassedKinds?: VerificationCheckKind[];
  /** The other kinds that ran in it, or may have, without a result anyone can tell. */
  unresolvedKinds?: VerificationCheckKind[];
  undoKind?: UndoKind;
  spawnedSessionId?: string;
  spawnedSessionIds?: string[];
  eventId?: string;
  at?: string | Date;
}

export function toolCall(input: ToolCallInput): ToolCallEvent {
  const derivedFile =
    input.filePath !== undefined
      ? fileIdentity(input.filePath, {
          ...input.saltOptions,
          ...(input.includeFileLabels !== undefined
            ? { includeLabels: input.includeFileLabels }
            : {}),
        })
      : undefined;

  const fileId = input.fileId ?? derivedFile?.fileId;
  const dirId = input.dirId ?? derivedFile?.dirId;
  const fileCategory = input.fileCategory ?? derivedFile?.fileCategory;
  const fileLanguage = input.fileLanguage ?? derivedFile?.fileLanguage;
  const fileLabel = input.fileLabel ?? derivedFile?.fileLabel;
  const dirLabel = input.dirLabel ?? derivedFile?.dirLabel;

  const sanitizedModels =
    input.models !== undefined && input.models.length > 0
      ? input.models.map((item) => ({
          model: sanitizeModelId(item.model),
          inputTokens: assertNonNegativeInt(item.inputTokens, "models.inputTokens"),
          outputTokens: assertNonNegativeInt(item.outputTokens, "models.outputTokens"),
          cacheReadTokens: assertNonNegativeInt(item.cacheReadTokens, "models.cacheReadTokens"),
          cacheWriteTokens: assertNonNegativeInt(item.cacheWriteTokens, "models.cacheWriteTokens"),
          ...(item.cacheWrite1hTokens !== undefined
            ? { cacheWrite1hTokens: hourWritesOf(item.cacheWrite1hTokens, item.cacheWriteTokens) }
            : {}),
          costUsd: assertNonNegativeNumber(item.costUsd, "models.costUsd"),
        }))
      : undefined;

  const sanitizedSpawnedIds =
    input.spawnedSessionIds !== undefined && input.spawnedSessionIds.length > 0
      ? [...new Set(input.spawnedSessionIds.map((id) => assertBoundedId(id, "spawnedSessionIds")))]
      : undefined;
  if (sanitizedSpawnedIds !== undefined && sanitizedSpawnedIds.length > 64) {
    throw new SeorakIngestError("spawnedSessionIds must contain at most 64 entries");
  }
  const primarySpawnedId =
    input.spawnedSessionId !== undefined
      ? assertBoundedId(input.spawnedSessionId, "spawnedSessionId")
      : sanitizedSpawnedIds?.[0];

  return {
    kind: "tool.call",
    eventId: assertBoundedId(input.eventId ?? defaultEventId(), "eventId"),
    sessionId: assertBoundedId(input.sessionId, "sessionId"),
    at: normalizeIsoTimestamp(input.at),
    toolName: sanitizeToolName(input.toolName),
    inputTokens: assertNonNegativeInt(input.inputTokens ?? 0, "inputTokens"),
    outputTokens: assertNonNegativeInt(input.outputTokens ?? 0, "outputTokens"),
    cacheReadTokens: assertNonNegativeInt(input.cacheReadTokens ?? 0, "cacheReadTokens"),
    cacheWriteTokens: assertNonNegativeInt(input.cacheWriteTokens ?? 0, "cacheWriteTokens"),
    costUsd: assertNonNegativeNumber(input.costUsd ?? 0, "costUsd"),
    ...(input.errored !== undefined ? { errored: input.errored } : {}),
    ...(sanitizedModels !== undefined ? { models: sanitizedModels } : {}),
    ...(input.linesAdded !== undefined
      ? { linesAdded: assertNonNegativeInt(input.linesAdded, "linesAdded") }
      : {}),
    ...(input.linesRemoved !== undefined
      ? { linesRemoved: assertNonNegativeInt(input.linesRemoved, "linesRemoved") }
      : {}),
    ...(fileId !== undefined ? { fileId: assertSaltedDigest(fileId, "fileId") } : {}),
    ...(dirId !== undefined ? { dirId: assertSaltedDigest(dirId, "dirId") } : {}),
    ...(fileCategory !== undefined ? { fileCategory } : {}),
    ...(fileLabel !== undefined ? { fileLabel: safeLabel(fileLabel) } : {}),
    ...(dirLabel !== undefined ? { dirLabel: safeLabel(dirLabel) } : {}),
    ...(input.verificationKind !== undefined
      ? { verificationKind: input.verificationKind }
      : {}),
    ...(input.verificationPassed !== undefined
      ? { verificationPassed: input.verificationPassed }
      : {}),
    ...(input.alsoPassedKinds !== undefined && input.alsoPassedKinds.length > 0
      ? { alsoPassedKinds: [...new Set(input.alsoPassedKinds)] }
      : {}),
    ...(input.unresolvedKinds !== undefined && input.unresolvedKinds.length > 0
      ? { unresolvedKinds: [...new Set(input.unresolvedKinds)] }
      : {}),
    ...(fileLanguage !== undefined ? { fileLanguage } : {}),
    ...(input.undoKind !== undefined ? { undoKind: input.undoKind } : {}),
    ...(primarySpawnedId !== undefined ? { spawnedSessionId: primarySpawnedId } : {}),
    ...(sanitizedSpawnedIds !== undefined && sanitizedSpawnedIds.length >= 2
      ? { spawnedSessionIds: sanitizedSpawnedIds }
      : {}),
  };
}

export interface SessionTokensInput {
  sessionId: string;
  models: SessionTokenModelTotals[];
  eventId?: string;
  at?: string | Date;
}

export function sessionTokens(input: SessionTokensInput): SessionTokensEvent {
  if (input.models.length === 0 || input.models.length > 16) {
    throw new SeorakIngestError("session.tokens models must contain 1..16 entries");
  }
  return {
    kind: "session.tokens",
    eventId: assertBoundedId(input.eventId ?? defaultEventId(), "eventId"),
    sessionId: assertBoundedId(input.sessionId, "sessionId"),
    at: normalizeIsoTimestamp(input.at),
    models: input.models.map((item) => ({
      model: sanitizeModelId(item.model),
      inputTokens: assertNonNegativeInt(item.inputTokens, "inputTokens"),
      outputTokens: assertNonNegativeInt(item.outputTokens, "outputTokens"),
      cacheReadTokens: assertNonNegativeInt(item.cacheReadTokens, "cacheReadTokens"),
      cacheWriteTokens: assertNonNegativeInt(item.cacheWriteTokens, "cacheWriteTokens"),
    })),
  };
}

export interface SessionIntegrityInput {
  sessionId: string;
  repoId: string;
  repoLabel: string;
  receipt: RunVerificationReceipt;
  rescuedFromSessionId?: string;
  rescuedFromAgent?: string;
  rescuedFilesCount?: number;
  eventId?: string;
  at?: string | Date;
}

export function sessionIntegrity(
  input: SessionIntegrityInput,
): SessionIntegrityEvent {
  const hasFromSession = input.rescuedFromSessionId !== undefined;
  const hasFromAgent = input.rescuedFromAgent !== undefined;
  const hasCount = input.rescuedFilesCount !== undefined;
  if (hasFromSession !== hasFromAgent || hasFromSession !== hasCount) {
    throw new SeorakIngestError(
      "rescuedFromSessionId, rescuedFromAgent, and rescuedFilesCount must all be provided together or all omitted",
    );
  }
  if (hasFromSession && input.rescuedFromSessionId === input.sessionId) {
    throw new SeorakIngestError("session.integrity cannot rescue itself");
  }
  const receipt = input.receipt;
  return {
    kind: "session.integrity",
    eventId: assertBoundedId(input.eventId ?? defaultEventId(), "eventId"),
    sessionId: assertBoundedId(input.sessionId, "sessionId"),
    at: normalizeIsoTimestamp(input.at),
    repoId: assertSaltedDigest(input.repoId, "repoId"),
    repoLabel: safeLabel(input.repoLabel),
    receipt: {
      status: receipt.status,
      editCalls: assertNonNegativeInt(receipt.editCalls, "receipt.editCalls"),
      verifiedKinds: [...new Set(receipt.verifiedKinds)],
      verificationRunsTotal: assertNonNegativeInt(
        receipt.verificationRunsTotal,
        "receipt.verificationRunsTotal",
      ),
      verificationRunsPassed: assertNonNegativeInt(
        receipt.verificationRunsPassed,
        "receipt.verificationRunsPassed",
      ),
      lastVerificationPassed: receipt.lastVerificationPassed,
      unverifiedEditsAfterCheck: assertNonNegativeInt(
        receipt.unverifiedEditsAfterCheck,
        "receipt.unverifiedEditsAfterCheck",
      ),
      hygiene: {
        diffInspected: Boolean(receipt.hygiene.diffInspected),
        testFilesDeleted: assertNonNegativeInt(
          receipt.hygiene.testFilesDeleted,
          "hygiene.testFilesDeleted",
        ),
        testCasesDeleted: assertNonNegativeInt(
          receipt.hygiene.testCasesDeleted,
          "hygiene.testCasesDeleted",
        ),
        skipsAdded: assertNonNegativeInt(
          receipt.hygiene.skipsAdded,
          "hygiene.skipsAdded",
        ),
        suppressionsAdded: assertNonNegativeInt(
          receipt.hygiene.suppressionsAdded,
          "hygiene.suppressionsAdded",
        ),
        editThrashFiles: assertNonNegativeInt(
          receipt.hygiene.editThrashFiles,
          "hygiene.editThrashFiles",
        ),
        assertionsWeakened: assertNonNegativeInt(
          receipt.hygiene.assertionsWeakened ?? 0,
          "hygiene.assertionsWeakened",
        ),
        gateFilesModified: assertNonNegativeInt(
          receipt.hygiene.gateFilesModified ?? 0,
          "hygiene.gateFilesModified",
        ),
        emptyCatchesAdded: assertNonNegativeInt(
          receipt.hygiene.emptyCatchesAdded ?? 0,
          "hygiene.emptyCatchesAdded",
        ),
      },
    },
    ...(hasFromSession
      ? {
          rescuedFromSessionId: assertBoundedId(
            input.rescuedFromSessionId!,
            "rescuedFromSessionId",
          ),
          rescuedFromAgent: sanitizeAgentId(input.rescuedFromAgent!),
          rescuedFilesCount: assertNonNegativeInt(
            input.rescuedFilesCount!,
            "rescuedFilesCount",
          ),
        }
      : {}),
  };
}

export interface SessionEndInput {
  sessionId: string;
  reason?: SessionEndReason;
  eventId?: string;
  at?: string | Date;
}

export function sessionEnd(input: SessionEndInput): SessionEndEvent {
  return {
    kind: "session.end",
    eventId: assertBoundedId(input.eventId ?? defaultEventId(), "eventId"),
    sessionId: assertBoundedId(input.sessionId, "sessionId"),
    at: normalizeIsoTimestamp(input.at),
    reason: input.reason ?? "other",
  };
}

// ---------------------------------------------------------------------------
// Transport Client (`SeorakIngestClient`)
// ---------------------------------------------------------------------------

export interface SeorakIngestClientOptions {
  /** Target `/v1/ingest` URL or plane origin (defaults to `http://127.0.0.1:4317/v1/ingest`). */
  url?: string;
  /** Optional self-hosted operator bearer credential (`srkx_` / `srmcp_` read tokens are refused). */
  bearerToken?: string;
  /** Optional logical emitter device identifier. */
  deviceId?: string;
  /** Optional emitter version metadata. */
  collectorVersion?: string;
  /** Max events per HTTP batch (1..500, default 500). */
  maxBatchEvents?: number;
  /** Max UTF-8 bytes per HTTP batch (default 524288 / 512 KiB). */
  maxBatchBytes?: number;
  /** Per-request timeout in milliseconds (default 5000). */
  timeoutMs?: number;
  /** Optional custom `fetch` implementation for testing. */
  fetchImpl?: typeof fetch;
}

export interface SeorakIngestFlushResult {
  accepted: number;
  batches: number;
}

function assertValidOperatorBearer(rawToken: string | undefined): string | undefined {
  if (rawToken === undefined) return undefined;
  const cleaned = rawToken.trim().replace(/^Bearer\s+/i, "");
  if (cleaned.length === 0) return undefined;
  if (cleaned.startsWith("srkx_") || cleaned.startsWith("srmcp_")) {
    throw new SeorakIngestError(
      "refusing read-scoped integration token (srkx_/srmcp_) on POST /v1/ingest; use loopback without a token or a self-hosted operator credential",
    );
  }
  return cleaned;
}

function normalizeIngestUrl(rawUrl?: string): string {
  const candidate = rawUrl?.trim() || SEORAK_DEFAULT_INGEST_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new SeorakIngestError(`invalid ingest URL: "${candidate}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SeorakIngestError(`unsupported ingest URL protocol: "${parsed.protocol}"`);
  }
  if (parsed.pathname === "/" || parsed.pathname === "") {
    parsed.pathname = "/v1/ingest";
  }
  return parsed.toString();
}

export class SeorakIngestClient {
  readonly url: string;
  private readonly bearerToken: string | undefined;
  private readonly deviceId: string;
  private readonly collectorVersion: string;
  private readonly maxBatchEvents: number;
  private readonly maxBatchBytes: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly queue: SeorakIngestEvent[] = [];

  constructor(options: SeorakIngestClientOptions = {}) {
    this.url = normalizeIngestUrl(options.url);
    this.bearerToken = assertValidOperatorBearer(options.bearerToken);
    this.deviceId = options.deviceId?.trim() || "seorak-sdk-ts";
    this.collectorVersion = options.collectorVersion?.trim() || "0.3.0";
    this.maxBatchEvents = Math.min(
      SEORAK_INGEST_MAX_EVENTS,
      Math.max(1, Math.trunc(options.maxBatchEvents ?? SEORAK_INGEST_MAX_EVENTS)),
    );
    this.maxBatchBytes = Math.min(
      SEORAK_INGEST_MAX_BYTES,
      Math.max(1_024, Math.trunc(options.maxBatchBytes ?? SEORAK_INGEST_MAX_BYTES)),
    );
    this.timeoutMs = Math.max(100, Math.trunc(options.timeoutMs ?? 5_000));
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  enqueue(events: SeorakIngestEvent | readonly SeorakIngestEvent[]): void {
    if (Array.isArray(events)) {
      this.queue.push(...events);
    } else {
      this.queue.push(events as SeorakIngestEvent);
    }
  }

  async flush(): Promise<SeorakIngestFlushResult> {
    if (this.queue.length === 0) {
      return { accepted: 0, batches: 0 };
    }
    const pending = this.queue.splice(0, this.queue.length);
    return this.send(pending);
  }

  async send(
    events: readonly SeorakIngestEvent[],
  ): Promise<SeorakIngestFlushResult> {
    if (events.length === 0) {
      return { accepted: 0, batches: 0 };
    }
    const chunks = this.partitionBatches(events);
    let accepted = 0;
    for (const body of chunks) {
      accepted += await this.postEnvelope(body);
    }
    return { accepted, batches: chunks.length };
  }

  private serializeEnvelope(events: readonly SeorakIngestEvent[]): string {
    return JSON.stringify({
      schemaVersion: SEORAK_INGEST_SCHEMA_VERSION,
      collectorVersion: this.collectorVersion,
      deviceId: this.deviceId,
      events,
    });
  }

  private partitionBatches(events: readonly SeorakIngestEvent[]): string[] {
    const payloads: string[] = [];
    let current: SeorakIngestEvent[] = [];

    for (const event of events) {
      const singleSerialized = this.serializeEnvelope([event]);
      if (Buffer.byteLength(singleSerialized, "utf8") > this.maxBatchBytes) {
        throw new SeorakIngestError(
          `single event ${event.eventId} exceeds ${this.maxBatchBytes}-byte ingest limit`,
        );
      }

      if (current.length >= this.maxBatchEvents) {
        payloads.push(this.serializeEnvelope(current));
        current = [event];
        continue;
      }

      const candidate = [...current, event];
      const serialized = this.serializeEnvelope(candidate);
      if (Buffer.byteLength(serialized, "utf8") > this.maxBatchBytes) {
        payloads.push(this.serializeEnvelope(current));
        current = [event];
      } else {
        current = candidate;
      }
    }

    if (current.length > 0) {
      payloads.push(this.serializeEnvelope(current));
    }
    return payloads;
  }

  private async postEnvelope(serializedBody: string): Promise<number> {
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
    };
    if (this.bearerToken !== undefined) {
      headers.authorization = `Bearer ${this.bearerToken}`;
    }

    const response = await this.fetchImpl(this.url, {
      method: "POST",
      headers,
      body: serializedBody,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    let parsedBody: unknown = null;
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = null;
    }

    if (!response.ok) {
      const serverError =
        typeof parsedBody === "object" &&
        parsedBody !== null &&
        typeof (parsedBody as { error?: unknown }).error === "string"
          ? (parsedBody as { error: string }).error
          : `HTTP ${response.status}`;
      throw new SeorakIngestError(
        `POST ${this.url} failed (${response.status}): ${serverError}`,
        response.status,
      );
    }

    const accepted =
      typeof parsedBody === "object" &&
      parsedBody !== null &&
      typeof (parsedBody as { accepted?: unknown }).accepted === "number"
        ? (parsedBody as { accepted: number }).accepted
        : 0;
    return accepted;
  }
}
