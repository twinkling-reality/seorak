/**
 * The rule catalog (ADR 011 decision 4): data, not code. Each rule is one row
 * of the ADR's seed table, S1 to S12, with one entry per tool it covers. An
 * entry names the tool, the platforms, the root patterns under that tool's
 * roots, the safe reasons it may grant, and the preconditions that must hold
 * first. Rules marked `first` ship enabled; the rest wait.
 *
 * Nothing here evaluates anything. Discovery expands `roots` into concrete
 * locations; the classifier checks `preconditions` and grants a safe reason
 * only when every one holds.
 *
 * Root pattern grammar, one path per pattern, segments joined by "/":
 * - `~` the user's home; `$TMP` the user temp dir; `$CACHE` the user cache dir
 *   (macOS DARWIN_USER_CACHE_DIR); `$X` its sibling `X` dir. A pattern whose
 *   token the platform cannot resolve expands to nothing.
 * - `<repo>` every registered checkout and each of its worktrees.
 * - `*` any run of characters inside one segment, `{a,b}` alternatives,
 *   `[0-9]` one digit; matched against one directory listing, never a walk.
 * - `**` any depth, only right after `<repo>`, and only over the directories
 *   git already reports as ignored.
 */
import type { ResourceSafeReason, ResourceTool } from "@seorak/types";

export type CatalogPlatform = "darwin" | "linux";

export type CatalogPrecondition =
  /** Decision 3's lifecycle window has passed for the item's owner. */
  | { check: "lifecycle" }
  /** The location is not a socket. */
  | { check: "not_socket" }
  /** The item's own name matches none of these patterns. */
  | { check: "name_not"; patterns: readonly string[] }
  /** No process has its working directory, executable, or an open file inside. */
  | { check: "no_process_inside" }
  /**
   * No process of the owning app is running. Names are command descriptors
   * (process-sanitizer), matched exactly or as `<name>:<role>`.
   */
  | { check: "app_not_running"; processes: readonly string[] }
  /** git reports the item ignored, and it holds no tracked file. */
  | { check: "ignored_by_git" }
  /** A file beside the item proves what made it (Cargo.toml beside target). */
  | { check: "sibling_exists"; names: readonly string[] }
  /** Only files older than this are offered (logs an open session still writes). */
  | { check: "files_older_than"; ms: number }
  /** The active symlink or manifest no longer points at this version; `active` says where that is read. */
  | { check: "not_active_version"; active: VersionSource }
  /**
   * The app has restarted since the update was staged. `apps` maps the bundle
   * id a `<bundle-id>.ShipIt` folder is named for to its app's process names.
   */
  | { check: "app_restarted_since_staged"; apps: Readonly<Record<string, readonly string[]>> }
  /**
   * Reclaimed only through the tool's own prune, as the entry's `prune`
   * declares it: never removed directly, never moved to the Trash, and not
   * built at all while no `prune` is declared.
   */
  | { check: "tool_prune_only" };

/**
 * How an entry reclaims through its tool's own prune (ADR 011 A2).
 * `binaries` are the only places the tool is looked for: absolute, or `~/`
 * from home, never a bare name found on PATH, and only builds that need
 * nothing else on PATH. The first one Seorak trusts runs (prune-tool.ts).
 * `args` follow it. `{root}`, exactly once and as a whole argument, is the
 * row's own folder, so the tool prunes that folder whatever its config, its
 * environment or its working folder names.
 */
export interface CatalogPrune {
  binaries: readonly string[];
  args: readonly string[];
}

/**
 * Where a tool's active version is read: a launcher symlink, home-relative,
 * that points at one version folder or binary. Null when nothing may be read
 * to say: the version is never known, so never superseded.
 */
export type VersionSource = { launcher: string } | null;

export interface CatalogEntry {
  tool: ResourceTool;
  platforms: readonly CatalogPlatform[];
  roots: readonly string[];
  safeReasons: readonly ResourceSafeReason[];
  preconditions: readonly CatalogPrecondition[];
  /** The tool's own prune, when the entry reclaims through it: declared only when `tool_prune_only` is asked. */
  prune?: CatalogPrune;
}

export interface CatalogRule {
  id: string;
  kind: "temp_dir" | "cache" | "build_output";
  first: boolean;
  entries: readonly CatalogEntry[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const BOTH: readonly CatalogPlatform[] = ["darwin", "linux"];
const DARWIN: readonly CatalogPlatform[] = ["darwin"];

/** Cursor's processes as the process sanitizer names them, in any role; one spelling for every Cursor check. */
export const CURSOR_PROCESSES: readonly string[] = ["cursor"];

/**
 * Apps whose Squirrel.Mac updater stages into `<bundle-id>.ShipIt`, by bundle
 * id. Cursor's is its Info.plist CFBundleIdentifier. A bundle id not here is
 * never judged restarted.
 */
const SHIPIT_APPS: Readonly<Record<string, readonly string[]>> = {
  "com.todesktop.230313mzl4w4u92": CURSOR_PROCESSES,
};

/**
 * Top-level `$TMP` names agent test harnesses leave behind (the owner's
 * audit). Leak findings (decision 10) add learned patterns beside these, and
 * `<label>-*` for every registered repository joins at discovery.
 */
export const SEED_TEMP_PATTERNS: readonly string[] = [
  "live-*",
  "precise-*",
  "audit-*",
  "aud-*",
  "exact-*",
  "pytest-*",
  "cw[0-9]*",
  "prof-*",
  "dbg-*",
  "probe*",
  "w3-*",
];

/** Names in `$TMP` that are never a resource: system, hidden, and IPC entries. */
export const TEMP_NEVER: readonly string[] = [".*", "com.apple.*", "homed", "discord-ipc-*"];

export const SEED_CATALOG: readonly CatalogRule[] = [
  {
    id: "S1",
    kind: "temp_dir",
    first: true,
    entries: [
      {
        tool: "test-harness",
        platforms: BOTH,
        roots: SEED_TEMP_PATTERNS.map((pattern) => `$TMP/${pattern}`),
        safeReasons: ["unreferenced_temp"],
        preconditions: [
          { check: "lifecycle" },
          { check: "not_socket" },
          { check: "name_not", patterns: TEMP_NEVER },
          { check: "no_process_inside" },
        ],
      },
    ],
  },
  {
    id: "S2",
    kind: "cache",
    first: true,
    entries: [
      {
        tool: "chrome",
        platforms: DARWIN,
        roots: [
          "~/Library/Caches/Google/Chrome",
          "~/Library/Application Support/Google/Chrome/{component_crx_cache,Crashpad}",
          "$X/com.google.Chrome.code_sign_clone",
        ],
        safeReasons: ["refetches_from_registry"],
        preconditions: [
          { check: "app_not_running", processes: ["chrome"] },
          { check: "no_process_inside" },
        ],
      },
      {
        tool: "chrome",
        platforms: DARWIN,
        roots: [
          "~/Library/Caches/Google/Chrome-headless",
          "~/Library/Application Support/Google/Chrome-headless/scoped_dir*",
        ],
        safeReasons: ["refetches_from_registry"],
        preconditions: [
          { check: "app_not_running", processes: ["chrome:headless"] },
          { check: "no_process_inside" },
        ],
      },
    ],
  },
  {
    id: "S3",
    kind: "build_output",
    first: true,
    entries: [
      {
        tool: "cargo",
        platforms: BOTH,
        roots: ["<repo>/**/target"],
        safeReasons: ["rebuilds_from_source"],
        preconditions: [
          { check: "lifecycle" },
          { check: "sibling_exists", names: ["Cargo.toml"] },
          { check: "ignored_by_git" },
          { check: "no_process_inside" },
        ],
      },
    ],
  },
  {
    id: "S4",
    kind: "build_output",
    first: false,
    entries: [
      {
        tool: "unity",
        platforms: DARWIN,
        roots: ["<repo>/**/Library"],
        safeReasons: ["rebuilds_from_source"],
        preconditions: [
          { check: "lifecycle" },
          { check: "sibling_exists", names: ["ProjectSettings"] },
          { check: "ignored_by_git" },
          { check: "app_not_running", processes: ["unity"] },
        ],
      },
    ],
  },
  {
    id: "S5",
    kind: "build_output",
    first: true,
    entries: [
      {
        tool: "swiftpm",
        platforms: BOTH,
        roots: ["<repo>/**/.build"],
        safeReasons: ["rebuilds_from_source"],
        preconditions: [
          { check: "lifecycle" },
          { check: "sibling_exists", names: ["Package.swift"] },
          { check: "ignored_by_git" },
          { check: "no_process_inside" },
        ],
      },
      {
        tool: "nextjs",
        platforms: BOTH,
        roots: ["<repo>/**/.next"],
        safeReasons: ["rebuilds_from_source"],
        preconditions: [{ check: "lifecycle" }, { check: "ignored_by_git" }, { check: "no_process_inside" }],
      },
      {
        tool: "cocoapods",
        platforms: DARWIN,
        roots: ["<repo>/**/ios/Pods"],
        safeReasons: ["rebuilds_from_source"],
        preconditions: [
          { check: "lifecycle" },
          { check: "sibling_exists", names: ["Podfile.lock"] },
          { check: "ignored_by_git" },
          { check: "no_process_inside" },
        ],
      },
    ],
  },
  {
    id: "S6",
    kind: "cache",
    first: true,
    entries: [
      {
        tool: "cargo",
        platforms: BOTH,
        roots: ["~/.cargo/registry/src"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "no_process_inside" }],
      },
      {
        // uvx MCP servers run from the cache, so a process inside pins it.
        tool: "uv",
        platforms: BOTH,
        roots: ["~/Library/Caches/uv", "~/.cache/uv"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "no_process_inside" }, { check: "tool_prune_only" }],
        prune: {
          // uv is one self-contained binary: where its installer and cargo put it, and Homebrew's prefixes, which are
          // trusted only where their whole chain passes (a default Homebrew prefix is group-writable, so it does not).
          binaries: ["~/.local/bin/uv", "~/.cargo/bin/uv", "/opt/homebrew/bin/uv", "/usr/local/bin/uv"],
          args: ["cache", "prune", "--cache-dir", "{root}", "--no-config", "--offline", "--no-progress", "--quiet"],
        },
      },
      {
        tool: "pnpm",
        platforms: BOTH,
        roots: ["~/Library/pnpm/store", "~/.local/share/pnpm/store"],
        safeReasons: ["refetches_from_registry"],
        // No prune declared, so the store is never built: `pnpm store prune` also deletes metadata and dlx entries in
        // pnpm's cache folder, which its own config names and no pin of this row reaches.
        preconditions: [{ check: "no_process_inside" }, { check: "tool_prune_only" }],
      },
      {
        tool: "maven",
        platforms: BOTH,
        roots: ["~/.m2/repository"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "no_process_inside" }],
      },
      {
        tool: "nuget",
        platforms: BOTH,
        roots: ["~/.nuget/packages", "~/.local/share/NuGet/http-cache"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "no_process_inside" }],
      },
    ],
  },
  {
    id: "S7",
    kind: "cache",
    first: false,
    entries: [
      {
        tool: "docker",
        platforms: DARWIN,
        roots: ["~/.docker/scout", "~/Library/Caches/colima"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "app_not_running", processes: ["docker", "colima"] }],
      },
      {
        tool: "ollama",
        platforms: DARWIN,
        roots: ["~/Library/Caches/ollama"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "app_not_running", processes: ["ollama"] }],
      },
      {
        tool: "blender",
        platforms: DARWIN,
        roots: ["~/.cache/cycles", "$CACHE/org.blenderfoundation.blender"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "app_not_running", processes: ["blender"] }],
      },
    ],
  },
  {
    id: "S8",
    kind: "cache",
    first: true,
    entries: [
      {
        tool: "cursor",
        platforms: DARWIN,
        roots: [
          "~/Library/Application Support/Cursor/Partitions/*/{Cache,Code Cache,GPUCache}",
          "~/Library/Application Support/Cursor/WebStorage/*/CacheStorage",
          "~/Library/Application Support/Cursor/{CachedData,CachedExtensionVSIXs,logs}",
          "~/Library/Caches/cursor-compile-cache",
          "~/.cursor/browser-logs",
        ],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "app_not_running", processes: CURSOR_PROCESSES }, { check: "no_process_inside" }],
      },
      {
        tool: "cursor",
        platforms: BOTH,
        roots: ["~/.cursor/extensions/*"],
        safeReasons: ["superseded_version"],
        preconditions: [
          // Cursor names retired extensions only inside extensions/.obsolete, and ADR 011 refuses "Reading file contents to classify".
          { check: "not_active_version", active: null },
          { check: "app_not_running", processes: CURSOR_PROCESSES },
          { check: "no_process_inside" },
        ],
      },
    ],
  },
  {
    id: "S9",
    kind: "cache",
    first: true,
    entries: [
      {
        tool: "antigravity",
        platforms: DARWIN,
        roots: [
          "~/Library/Application Support/Antigravity/Partitions/*/{Cache,Code Cache}",
          "~/Library/Application Support/Antigravity/{Cache,Code Cache}",
          "~/Library/Caches/com.google.antigravity",
        ],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "app_not_running", processes: ["antigravity"] }, { check: "no_process_inside" }],
      },
      {
        tool: "kiro",
        platforms: DARWIN,
        roots: ["~/.kiro/logs", "~/Library/Application Support/Kiro/{logs,CachedData}"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "app_not_running", processes: ["kiro"] }, { check: "no_process_inside" }],
      },
      {
        tool: "codex",
        platforms: BOTH,
        roots: ["~/.codex/{.tmp,cache}", "~/.codex/plugins/.*.staging-*"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "app_not_running", processes: ["codex"] }, { check: "no_process_inside" }],
      },
    ],
  },
  {
    id: "S10",
    kind: "cache",
    first: true,
    entries: [
      {
        tool: "claude-code",
        platforms: BOTH,
        roots: ["~/.local/share/claude/versions/*"],
        safeReasons: ["superseded_version"],
        preconditions: [{ check: "not_active_version", active: { launcher: "~/.local/bin/claude" } }, { check: "no_process_inside" }],
      },
      {
        // Open sessions write these logs, so only files older than a day go.
        tool: "claude-code",
        platforms: DARWIN,
        roots: ["~/Library/Caches/claude-cli-nodejs"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "files_older_than", ms: DAY_MS }],
      },
    ],
  },
  {
    id: "S11",
    kind: "cache",
    first: true,
    entries: [
      {
        tool: "electron",
        platforms: DARWIN,
        roots: ["~/Library/Caches/*.ShipIt/update.*"],
        safeReasons: ["superseded_version"],
        preconditions: [{ check: "app_restarted_since_staged", apps: SHIPIT_APPS }, { check: "no_process_inside" }],
      },
    ],
  },
  {
    id: "S12",
    kind: "cache",
    first: false,
    entries: [
      {
        tool: "finalcut",
        platforms: DARWIN,
        roots: ["~/Library/Caches/com.apple.FinalCut"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "app_not_running", processes: ["final-cut-pro"] }],
      },
      {
        tool: "screen-studio",
        platforms: DARWIN,
        roots: ["~/Library/Application Support/Screen Studio/{GPUCache,DawnWebGPUCache,DawnGraphiteCache,Code Cache}"],
        safeReasons: ["refetches_from_registry"],
        preconditions: [{ check: "app_not_running", processes: ["screen-studio"] }],
      },
    ],
  },
];

export function ruleById(id: string, catalog: readonly CatalogRule[] = SEED_CATALOG): CatalogRule | null {
  return catalog.find((rule) => rule.id === id) ?? null;
}

/**
 * The rules that ship enabled on a platform, each holding only the entries
 * for that platform.
 */
export function enabledRules(
  platform: CatalogPlatform,
  catalog: readonly CatalogRule[] = SEED_CATALOG,
): CatalogRule[] {
  const out: CatalogRule[] = [];
  for (const rule of catalog) {
    if (!rule.first) continue;
    const entries = rule.entries.filter((entry) => entry.platforms.includes(platform));
    if (entries.length > 0) out.push({ ...rule, entries });
  }
  return out;
}

/** `a/{b,c}/d` as `a/b/d` and `a/c/d`. One level of braces per group, no nesting. */
export function expandBraces(pattern: string): string[] {
  const match = /\{([^{}]*)\}/.exec(pattern);
  if (match === null) return [pattern];
  const head = pattern.slice(0, match.index);
  const tail = pattern.slice(match.index + match[0].length);
  return match[1]!.split(",").flatMap((choice) => expandBraces(`${head}${choice}${tail}`));
}

/** Letters or digits a learned temp pattern needs before its first wildcard: `a*` and `ab-*` name too much. */
export const LEARNED_PATTERN_LITERAL_PREFIX = 3;
/** Letters or digits a built-in temp pattern needs before its first wildcard (`cw[0-9]*` has two). */
export const BUILT_IN_PATTERN_LITERAL_PREFIX = 1;

/**
 * Whether a pattern's last segment holds at least `min` letters or digits
 * before its first wildcard (`*`, `?`, or `[`). Separators such as `-` and `.`
 * narrow nothing, so they do not count. `*` and `$TMP/*` have none, so they
 * name every entry and never prove anything.
 */
export function hasLiteralPrefix(pattern: string, min: number): boolean {
  const last = pattern.slice(pattern.lastIndexOf("/") + 1);
  const wildcard = last.search(/[*?[]/);
  const prefix = wildcard === -1 ? last : last.slice(0, wildcard);
  return (prefix.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= min;
}

/** Whether a pattern segment has any glob character. */
export function isGlob(segment: string): boolean {
  return /[*[]/.test(segment);
}

/**
 * A matcher for one pattern segment: `*` is any run of characters, `[0-9]`
 * one digit (any bracket class), everything else literal. As in a shell, a
 * leading dot is matched only by a segment that starts with one.
 */
export function segmentMatcher(segment: string): (name: string) => boolean {
  const regex = new RegExp(`^${segmentSource(segment)}$`, "s");
  const dotted = segment.startsWith(".");
  return (name) => (dotted || !name.startsWith(".")) && regex.test(name);
}

/**
 * The regular expression for one pattern segment, unanchored: `*` is any run
 * of characters, a bracket class is kept, everything else is literal.
 */
export function segmentSource(segment: string): string {
  let source = "";
  for (let i = 0; i < segment.length; i += 1) {
    const char = segment[i]!;
    if (char === "*") {
      source += ".*";
    } else if (char === "[") {
      const end = segment.indexOf("]", i + 1);
      if (end === -1) {
        source += "\\[";
      } else {
        source += `[${segment.slice(i + 1, end).replace(/[\\^]/g, "\\$&")}]`;
        i = end;
      }
    } else {
      source += char.replace(/[.+?^${}()|\\/]/g, "\\$&");
    }
  }
  return source;
}
