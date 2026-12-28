/**
 * install.ts — the shared hook-merge logic behind both the manual installer
 * entry point and the `seorak setup` CLI (`init` remains an alias).
 *
 * Idempotently MERGES the eight Seorak collector hook bindings into Claude Code's
 * settings.json (default ~/.claude/settings.json, override with SEORAK_SETTINGS),
 * preserving any hooks already present. `removeHooks` is the inverse: it strips
 * only the Seorak bindings (matched by bin-script name), leaving everything else.
 *
 * What changes is planned as a list of edits (planMerge / planStrip) that name
 * Seorak's own entries only. The PURE functions apply them to a settings object,
 * so the CLI's status checks and the tests can reason about them without touching
 * disk. installHooks/removeHooks apply the same edits to the text of the file,
 * so that every byte a person wrote around them stays.
 *
 * The eight bindings (PostToolUse and PostToolUseFailure are SEPARATE Claude Code
 * events — both must be bound or failed tool calls go uncounted and the error rate
 * silently undercounts — and so are Stop and StopFailure, which fire exclusively:
 * a turn an API error ended fires StopFailure INSTEAD of Stop):
 *   SessionStart        -> hook-session-start.mjs
 *   PostToolUse         -> hook-tool-use.mjs   (success: errored=false)
 *   PostToolUseFailure  -> hook-tool-use.mjs   (failure: errored=true)
 *   SessionEnd          -> hook-session-end.mjs
 *   Notification        -> hook-notification.mjs (needs-you signal, ADR-008)
 *   UserPromptSubmit    -> hook-user-prompt.mjs (steering cadence, envelope-only)
 *   Stop                -> hook-turn-end.mjs   (turn completed, outcome only)
 *   StopFailure         -> hook-turn-end.mjs   (turn failed on an API error)
 */
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ACCOUNT_REF_PATTERN,
  type AccountHookStatus,
  type AccountProfileAgent,
} from "@seorak/types";
import { currentCollectorInvocation } from "./invocation.ts";
import {
  applyJsonEdits,
  editJsonText,
  holdsComment,
  parseJsonText,
  type JsonEdit,
  type JsonPath,
} from "./json-text.ts";
import { readAccountProfiles } from "./accounts/read.ts";
import { claudeCodeKnows, oldestVersion, readClaudeCodeVersion } from "./claude-code-version.ts";
import { durableNodePath, MIN_NODE, olderNodeThanNeeded } from "./node-path.ts";
import { collectorExecutableDirectory } from "./package-layout.ts";

/** Claude Code event → the Seorak bin script bound to it. The KEYSTONE map: the
 *  install/remove/status logic all key off these eight entries. */
export const EVENT_BINS: Record<string, string> = {
  SessionStart: "hook-session-start.mjs",
  PostToolUse: "hook-tool-use.mjs",
  PostToolUseFailure: "hook-tool-use.mjs",
  SessionEnd: "hook-session-end.mjs",
  Notification: "hook-notification.mjs",
  UserPromptSubmit: "hook-user-prompt.mjs",
  Stop: "hook-turn-end.mjs",
  StopFailure: "hook-turn-end.mjs",
};

/** The eight Claude Code events Seorak binds, in install order. */
export const SEORAK_EVENTS = Object.keys(EVENT_BINS);

/** Gemini CLI event -> the Seorak bin script bound in ~/.gemini/settings.json. */
export const GEMINI_EVENT_BINS: Record<string, string> = {
  SessionStart: "hook-session-start.mjs",
  BeforeAgent: "hook-user-prompt.mjs",
  AfterTool: "hook-tool-use.mjs",
  Notification: "hook-notification.mjs",
  SessionEnd: "hook-session-end.mjs",
};

/** The five Gemini CLI events Seorak binds, in install order. */
export const GEMINI_SEORAK_EVENTS = Object.keys(GEMINI_EVENT_BINS);

/** Cursor 1.7+ event -> the Seorak bin script bound in ~/.cursor/hooks.json. */
export const CURSOR_EVENT_BINS: Record<string, string> = {
  sessionStart: "hook-session-start.mjs",
  postToolUse: "hook-tool-use.mjs",
  postToolUseFailure: "hook-tool-use.mjs",
  afterFileEdit: "hook-tool-use.mjs",
  sessionEnd: "hook-session-end.mjs",
};

/**
 * Cursor events an earlier setup bound. Each repeats a call that `postToolUse` reports
 * with its result, so setup and uninstall take the binding out.
 */
const CURSOR_RETIRED_EVENT_BINS: Record<string, string> = {
  afterShellExecution: "hook-tool-use.mjs",
  subagentStart: "hook-tool-use.mjs",
};

/** The five Cursor events Seorak binds, in install order. */
export const CURSOR_SEORAK_EVENTS = Object.keys(CURSOR_EVENT_BINS);

/** Every script a Seorak hook entry can run, whichever agent it is bound in. */
const HOOK_SCRIPTS = new Set(
  [EVENT_BINS, GEMINI_EVENT_BINS, CURSOR_EVENT_BINS].flatMap((bins) => Object.values(bins)),
);

export interface InstallOptions {
  /** Target settings.json. Default: $SEORAK_SETTINGS || ~/.claude/settings.json. */
  settingsPath?: string;
  /** Dir holding the hook .mjs scripts. Default: the collector's bin/ dir. */
  binDir?: string;
  /** Optional home directory override for multi-agent setup/uninstall tests. */
  homeDir?: string;
  /** Optional explicit Gemini CLI settings.json path override. */
  geminiSettingsPath?: string;
  /** Optional explicit Cursor hooks.json path override. */
  cursorHooksPath?: string;
  /** Optional opaque salted accountRef (`acct_<32 hex>`) stamped as an inert hook marker. */
  accountRef?: string;
}

export interface InstallResult {
  added: string[];
  skipped: string[];
  /** Events whose Seorak binding was taken out: all by a removal, and by setup those
   *  Seorak no longer reads. */
  removed: string[];
  /** Events whose Seorak binding pointed at a script that no longer exists (a
   *  moved/renamed checkout) and was re-pointed to the current bin dir. */
  repaired: string[];
  settingsPath: string;
  /** True when a .bak was written (an existing file was overwritten). */
  backedUp: boolean;
  /** Populated when multi-agent setup/remove also inspected Gemini CLI (~/.gemini/settings.json). */
  gemini?: InstallResult;
  /** Populated when multi-agent setup/remove also inspected Cursor (~/.cursor/hooks.json). */
  cursor?: InstallResult;
  /** The settings files of the other agents that could not be read or changed. */
  failures: HookFileFailure[];
  /** The events that this version of Claude Code does not know, so that they are not bound. */
  leftOut?: LeftOutEvents;
}

export interface LeftOutEvents {
  settingsPath: string;
  version: string;
  events: string[];
  /** Those that stand in the file all the same, because an entry there is not Seorak's. */
  remaining: string[];
}

export interface HookFileFailure {
  agent: AccountProfileAgent;
  error: string;
}

/** The default hook-script dir for the source or compiled package layout. */
export function defaultBinDir(): string {
  return collectorExecutableDirectory();
}

/** The default settings target, honoring SEORAK_SETTINGS (test override). */
export function defaultSettingsPath(): string {
  return process.env.SEORAK_SETTINGS || join(homedir(), ".claude", "settings.json");
}

/** Default Gemini CLI settings.json target. */
export function defaultGeminiSettingsPath(home: string = homedir()): string {
  return process.env.SEORAK_GEMINI_SETTINGS || join(home, ".gemini", "settings.json");
}

/** Default Cursor 1.7+ hooks.json target. */
export function defaultCursorHooksPath(home: string = homedir()): string {
  return process.env.SEORAK_CURSOR_HOOKS || join(home, ".cursor", "hooks.json");
}

function quotePosixArgument(value: string): string {
  return `'${value.replaceAll("'", `'\"'\"'`)}'`;
}

/**
 * The shell command Claude Code runs for a given hook bin file.
 *
 * POSIX shells receive two fully single-quoted paths. Windows receives only
 * fixed shell syntax plus a base64url file URL, so cmd.exe cannot expand path
 * metacharacters. The marker is an inert argv value that lets status and
 * uninstall recover the exact path without reparsing a shell command.
 */
function accountRefMarker(accountRef: string | undefined): string {
  if (!accountRef || !ACCOUNT_REF_PATTERN.test(accountRef)) return "";
  return ` --seorak-account-ref=${accountRef}`;
}

export function commandFor(
  binFile: string,
  binDir: string,
  platform: NodeJS.Platform = process.platform,
  accountRef?: string,
): string {
  const scriptPath = join(binDir, binFile);
  const encodedPath = Buffer.from(pathToFileURL(scriptPath).href, "utf8").toString(
    "base64url",
  );
  const marker = `--seorak-hook-path=${encodedPath}${accountRefMarker(accountRef)}`;
  if (platform === "win32") {
    return `node -e "import(Buffer.from(process.argv[1],'base64url').toString())" ${encodedPath} ${marker}`;
  }
  return `${quotePosixArgument(durableNodePath())} ${quotePosixArgument(scriptPath)} ${marker}`;
}

/** True if any hook group for `event` already runs the given Seorak bin script.
 *  Matched by bin-FILENAME (not the full path) so a relocated checkout still
 *  reads as "present" rather than double-installing. */
export function hasSeorakHook(settings: unknown, event: string, binFile: string): boolean {
  const hooks = (settings as { hooks?: Record<string, unknown> } | null)?.hooks;
  const groups = hooks && typeof hooks === "object" ? (hooks as Record<string, unknown>)[event] : undefined;
  if (!Array.isArray(groups)) return false;
  return groups.some(
    (g) =>
      g &&
      typeof g === "object" &&
      Array.isArray((g as { hooks?: unknown }).hooks) &&
      (g as { hooks: unknown[] }).hooks.some(
        (h) =>
          typeof (h as { command?: unknown })?.command === "string" &&
          seorakCommandPath((h as { command: string }).command, binFile) !== null,
      ),
  );
}

interface ShellWord {
  word: string;
  start: number;
  end: number;
  /** An unquoted `;`, `&`, `|`, `<`, `>`, bracket, backtick or line end, which no word contains. */
  operator: boolean;
}

function shellTokens(command: string): ShellWord[] {
  const words: ShellWord[] = [];
  let word = "";
  let start = -1;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const finish = (end: number) => {
    if (start !== -1) words.push({ word, start, end, operator: false });
    word = "";
    start = -1;
  };
  for (let at = 0; at < command.length; at += 1) {
    const character = command[at]!;
    if (!escaped && quote === null) {
      const operator = /[;&|<>()`\n]/.test(character);
      if (operator || /\s/.test(character)) {
        finish(at);
        if (operator) words.push({ word: character, start: at, end: at + 1, operator });
        continue;
      }
    }
    if (start === -1) start = at;
    if (escaped) {
      word += character;
      escaped = false;
    } else if (character === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote === null && (character === "'" || character === '"')) {
      quote = character;
    } else if (character === quote) {
      quote = null;
    } else {
      word += character;
    }
  }
  if (escaped) word += "\\";
  finish(command.length);
  return words;
}

function shellWords(command: string): string[] {
  return shellTokens(command).map((token) => token.word);
}

const HOOK_PATH_MARKER = "--seorak-hook-path=";

/** The path a `--seorak-hook-path=` marker holds, or null for a broken one. */
function markedPath(marker: string): string | null {
  try {
    const fileUrl = Buffer.from(marker.slice(HOOK_PATH_MARKER.length), "base64url").toString("utf8");
    const path = fileURLToPath(fileUrl);
    return isAbsolute(path) ? path : null;
  } catch {
    return null;
  }
}

/** The exact script path a Seorak hook command runs. null when absent. PURE. */
export function seorakCommandPath(command: string, binFile: string): string | null {
  const words = shellWords(command);
  const marker = words.find((word) => word.startsWith(HOOK_PATH_MARKER));
  if (marker) {
    const path = markedPath(marker);
    return path !== null && basename(path) === binFile ? path : null;
  }
  return words.find((word) => isUnmarkedScript(word, binFile)) ?? null;
}

/**
 * An entry from before the marker. The file name alone does not say whose script
 * it is: a person can have a `hook-turn-end.mjs` of their own. One that is there
 * and not in a Seorak package is theirs. One that is gone was an older install's.
 */
function isUnmarkedScript(word: string, binFile: string): boolean {
  return (
    isAbsolute(word) &&
    basename(word) === binFile &&
    (/[\\/](?:collector[\\/](?:bin|dist)|seorak[\\/]dist)$/.test(dirname(word)) || !existsSync(word))
  );
}

/**
 * Where Seorak's own part of a hook command begins and ends: from the program
 * that runs the script to the last marker. What stands around it (a variable
 * that a person set for the hook, a second command they joined to it) is theirs.
 */
function seorakCommandSpan(
  command: string,
  binFile: string,
): { start: number; end: number } | null {
  if (seorakCommandPath(command, binFile) === null) return null;
  const tokens = shellTokens(command);
  const marker = tokens.findIndex((token) => token.word.startsWith(HOOK_PATH_MARKER));
  const script =
    marker > 0
      ? marker - 1
      : tokens.findIndex(({ word }) => isUnmarkedScript(word, binFile));
  let first = script;
  while (first > 0 && !tokens[first - 1]!.operator) first -= 1;
  while (first < script && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[first]!.word)) first += 1;
  const node = tokens.findIndex(
    ({ word }, index) => index >= first && index < script && /^node(\.exe)?$/.test(basename(word)),
  );
  let last = script;
  while (tokens[last + 1]?.word.startsWith("--seorak-")) last += 1;
  return { start: tokens[node === -1 ? first : node]!.start, end: tokens[last]!.end };
}

/**
 * Where a text that stands beside Seorak's part of a command joins another
 * command to it, or null. A redirection such as `2>&1` joins nothing.
 */
function joinIndex(text: string): number | null {
  const tokens = shellTokens(text);
  const redirects = (at: number) => /^[<>]$/.test(tokens[at]?.word ?? "") && tokens[at]!.operator;
  const join = tokens.find(
    ({ word, operator }, at) =>
      operator && !redirects(at) && !(word === "&" && (redirects(at - 1) || redirects(at + 1))),
  );
  return join?.start ?? null;
}

const FAILS_AS_WARNING = " || exit 1";

/**
 * Gemini CLI rejects the tool result when a hook ends with anything but 0 or 1,
 * and a shell that finds no program ends with 127. So a removed Node would block
 * every tool call. An entry whose owner already joined something to it, other
 * than with `&&` or a closing bracket, ends the way they chose.
 */
function endsAsWarning(rest: string): string {
  const comment = shellTokens(rest).find(({ start }) => rest[start] === "#")?.start;
  const at = Math.min(joinIndex(rest) ?? rest.length, comment ?? rest.length);
  if (at < rest.length && !/^(?:&&|[)`#])/.test(rest.slice(at))) return rest;
  return `${rest.slice(0, at).trimEnd()}${FAILS_AS_WARNING}${/[&#]/.test(rest[at] ?? "") ? " " : ""}${rest.slice(at)}`;
}

/** Extract the opaque accountRef marker stamped on a hook command, or null. PURE. */
export function seorakCommandAccountRef(command: string): string | null {
  const marker = shellWords(command).find((word) =>
    word.startsWith("--seorak-account-ref="),
  );
  if (!marker) return null;
  const value = marker.slice("--seorak-account-ref=".length);
  return ACCOUNT_REF_PATTERN.test(value) ? value : null;
}

/**
 * Every Seorak hook binding's script path, per event. PURE — `seorak status`
 * pairs this with an existence check to catch bindings orphaned by a moved
 * checkout (the command still parses as "installed" but the script is gone, so
 * Claude Code fires hooks into ENOENT and capture silently stops).
 */
export function seorakHookPaths(settings: unknown): Array<{ event: string; path: string }> {
  const out: Array<{ event: string; path: string }> = [];
  const hooks = (settings as { hooks?: Record<string, unknown> } | null)?.hooks;
  if (!hooks || typeof hooks !== "object") return out;
  for (const [event, binFile] of Object.entries(EVENT_BINS)) {
    const groups = (hooks as Record<string, unknown>)[event];
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      const inner = (g as { hooks?: unknown })?.hooks;
      if (!Array.isArray(inner)) continue;
      for (const h of inner) {
        const cmd = (h as { command?: unknown })?.command;
        if (typeof cmd !== "string") continue;
        const path = seorakCommandPath(cmd, binFile);
        if (path) out.push({ event, path });
      }
    }
  }
  return out;
}

/**
 * Which of the Seorak events are present in a settings object. PURE: used by
 * `seorak status` to report how many are bound without touching disk.
 */
export function presentEvents(
  settings: unknown,
  version: string | null = null,
): { present: string[]; missing: string[] } {
  const present: string[] = [];
  const missing: string[] = [];
  for (const [event, binFile] of Object.entries(EVENT_BINS)) {
    if (!claudeCodeKnows(event, version)) continue;
    if (hasSeorakHook(settings, event, binFile)) present.push(event);
    else missing.push(event);
  }
  return { present, missing };
}

/** What differs between the settings files of the agents that take hooks. */
interface HookHost {
  /** The key of each event, and the script bound to it. */
  bins: Record<string, string>;
  /** The same for events that an earlier setup bound and this one takes out. */
  retired: Record<string, string>;
  /** Claude Code and Gemini CLI put entries into groups, Cursor lists them flat. */
  grouped: boolean;
  /** Whether the agent itself reads a settings file that has comments in it. */
  comments: boolean;
  command: (binFile: string, binDir: string, accountRef?: string) => string;
  /** What follows Seorak's command in an entry, given what follows it now. */
  after: (rest: string) => string;
  /** What setup adds for an event that has no Seorak entry: a group, or a flat entry. */
  binding: (hook: { command: string; timeout?: number }) => Record<string, unknown>;
  /**
   * The seconds an event's hook gets where the agent's own limit is too short.
   * Claude Code allows a SessionEnd hook 1.5 seconds, and 60 at most. The hook
   * reads the finished work out of git and commits up to four events, so a large
   * repository or a busy disk needs more than 1.5. Gemini CLI reads `timeout` in
   * milliseconds and allows a minute without one, so it must not get a number.
   */
  timeouts: Record<string, number>;
  /** The events of the agent that the installed version does not know. */
  leftOut?: LeftOutEvents;
}

const CLAUDE_HOST: HookHost = {
  bins: EVENT_BINS,
  retired: {},
  grouped: true,
  comments: false,
  command: (binFile, binDir, accountRef) =>
    commandFor(binFile, binDir, process.platform, accountRef),
  after: (rest) => rest,
  binding: (hook) => ({ hooks: [{ type: "command", ...hook }] }),
  timeouts: { SessionEnd: 60 },
};

/**
 * The Claude Code that reads a settings file: the oldest one, where linked
 * profiles share the file, connected or beside `~/.claude`. Null when no session
 * file says it.
 */
export function claudeCodeVersionFor(settingsPath: string): string | null {
  const home = join(homedir(), ".claude");
  const sameFile = (configDir: string): boolean => {
    try {
      return realpathSync(join(configDir, "settings.json")) === realpathSync(settingsPath);
    } catch {
      return false;
    }
  };
  let beside: string[] = [];
  try {
    beside = readdirSync(homedir()).filter((name) => name.startsWith(".claude"));
  } catch {
    // The connected ones are still known.
  }
  const readers = [
    home,
    ...beside.map((name) => join(homedir(), name)),
    ...readAccountProfiles().flatMap(({ agent, configDir }) => (agent === "claude-code" ? [configDir] : [])),
  ].filter(sameFile);
  const version = oldestVersion([...new Set([dirname(settingsPath), ...readers])].map(readClaudeCodeVersion));
  // A file that a person named can lie outside every profile folder.
  return version ?? (settingsPath === process.env.SEORAK_SETTINGS ? readClaudeCodeVersion(home) : null);
}

/**
 * What Seorak binds for a version of Claude Code. An event that it does not know
 * counts as retired: setup takes it out.
 */
function claudeHost(settingsPath: string, version: string | null): HookHost {
  const all = Object.entries(CLAUDE_HOST.bins);
  const retired = all.filter(([event]) => !claudeCodeKnows(event, version));
  if (version === null || retired.length === 0) return CLAUDE_HOST;
  return {
    ...CLAUDE_HOST,
    bins: Object.fromEntries(all.filter(([event]) => claudeCodeKnows(event, version))),
    retired: Object.fromEntries(retired),
    leftOut: { settingsPath, version, events: retired.map(([event]) => event), remaining: [] },
  };
}

const hostFor = (
  host: HookHost,
  settingsPath: string,
  versionFor: (settingsPath: string) => string | null = claudeCodeVersionFor,
): HookHost => (host === CLAUDE_HOST ? claudeHost(settingsPath, versionFor(settingsPath)) : host);

const VERSION_REMEMBERED_MS = 60_000;
const rememberedVersions = new Map<
  string,
  { settingsMtimeMs: number | undefined; readAtMs: number; version: string | null }
>();

/**
 * `claudeCodeVersionFor` for the accounts snapshot: it lists every session file of a
 * profile. The version is remembered on the thread that read it, and read again after a
 * minute, and at once when setup has written the settings file.
 */
export function rememberedClaudeCodeVersion(settingsPath: string, nowMs: number): string | null {
  let settingsMtimeMs: number | undefined;
  try {
    settingsMtimeMs = statSync(settingsPath).mtimeMs;
  } catch {
    // Not there, or not to be looked at. The caller finds out which.
  }
  const known = rememberedVersions.get(settingsPath);
  if (
    known !== undefined &&
    known.settingsMtimeMs === settingsMtimeMs &&
    Math.abs(nowMs - known.readAtMs) < VERSION_REMEMBERED_MS
  ) {
    return known.version;
  }
  const version = claudeCodeVersionFor(settingsPath);
  rememberedVersions.set(settingsPath, { settingsMtimeMs, readAtMs: nowMs, version });
  return version;
}

/** The events in a settings file, whoever bound them, for which Claude Code ignores all of it. */
const unknownEventsIn = (host: HookHost, settings: Record<string, unknown>): string[] =>
  host.leftOut?.events.filter((event) => Object.hasOwn(settings.hooks ?? {}, event)) ?? [];

const GEMINI_HOST: HookHost = {
  bins: GEMINI_EVENT_BINS,
  retired: {},
  grouped: true,
  comments: true,
  command: (binFile, binDir, accountRef) =>
    geminiCommandFor(binFile, binDir, process.platform, accountRef),
  // On Windows Gemini CLI starts hooks with PowerShell, whose words these are not.
  after: process.platform === "win32" ? (rest) => rest : endsAsWarning,
  binding: (hook) => ({
    matcher: "*",
    hooks: [{ name: "seorak", type: "command", ...hook }],
  }),
  timeouts: {},
};

const CURSOR_HOST: HookHost = {
  bins: CURSOR_EVENT_BINS,
  retired: CURSOR_RETIRED_EVENT_BINS,
  grouped: false,
  comments: false,
  command: (binFile, binDir, accountRef) =>
    cursorCommandFor(binFile, binDir, process.platform, accountRef),
  after: (rest) => rest,
  binding: (hook) => ({ ...hook }),
  timeouts: {},
};

const HOSTS: Partial<Record<AccountProfileAgent, HookHost>> = {
  "claude-code": CLAUDE_HOST,
  "gemini-cli": GEMINI_HOST,
  cursor: CURSOR_HOST,
};

/** One Seorak entry in a settings file, and where it stands. */
interface HookEntry {
  event: string;
  binFile: string;
  group: number;
  /** The index inside the group, or null in a flat list. */
  index: number | null;
  /** How many entries the group holds, Seorak's and others. */
  groupSize: number;
  matcher: unknown;
  command: string;
  /** The time limit the entry names, or null when it leaves that to the agent. */
  timeout: unknown;
}

const entryPath = (entry: HookEntry): JsonPath => [
  "hooks",
  entry.event,
  entry.group,
  ...(entry.index === null ? [] : ["hooks", entry.index]),
];

function seorakEntriesFor(
  host: HookHost,
  event: string,
  list: unknown,
  binFiles: Iterable<string>,
): HookEntry[] {
  if (!Array.isArray(list)) return [];
  const names = [...new Set(binFiles)];
  const found: HookEntry[] = [];
  list.forEach((group: unknown, groupIndex) => {
    const inner = host.grouped ? (group as { hooks?: unknown } | null)?.hooks : [group];
    if (!Array.isArray(inner)) return;
    inner.forEach((item: unknown, index) => {
      const command = (item as { command?: unknown } | null)?.command;
      if (typeof command !== "string") return;
      const binFile = names.find((name) => seorakCommandPath(command, name) !== null);
      if (binFile === undefined) return;
      found.push({
        event,
        binFile,
        group: groupIndex,
        index: host.grouped ? index : null,
        groupSize: inner.length,
        matcher: (group as { matcher?: unknown }).matcher,
        command,
        timeout: (item as { timeout?: unknown }).timeout ?? null,
      });
    });
  });
  return found;
}

/** Which events of an agent have a Seorak entry in its settings. PURE. */
function eventsIn(host: HookHost, settings: unknown): { present: string[]; missing: string[] } {
  const hooks = (settings as { hooks?: Record<string, unknown> } | null)?.hooks;
  const present: string[] = [];
  const missing: string[] = [];
  for (const [event, binFile] of Object.entries(host.bins)) {
    const bound = seorakEntriesFor(host, event, hooks?.[event], [binFile]).length > 0;
    (bound ? present : missing).push(event);
  }
  return { present, missing };
}

/**
 * Take entries out of one event's list, last one first so that the indexes
 * hold. A group goes only when nothing but these entries was in it.
 */
function removalEdits(entries: readonly HookEntry[]): JsonEdit[] {
  const edits: JsonEdit[] = [];
  const groups = [...new Set(entries.map((entry) => entry.group))].sort((a, b) => b - a);
  for (const group of groups) {
    const inGroup = entries.filter((entry) => entry.group === group);
    const { event, groupSize } = inGroup[0]!;
    if (inGroup.length === groupSize) {
      edits.push({ op: "remove", path: ["hooks", event, group] });
      continue;
    }
    for (const entry of inGroup.sort((a, b) => b.index! - a.index!)) {
      edits.push({ op: "remove", path: entryPath(entry) });
    }
  }
  return edits;
}

/** The `hooks` object of a settings file, `null` when it has none yet. */
function hooksObject(settings: Record<string, unknown>): Record<string, unknown> | null {
  const hooks = settings.hooks ?? null;
  if (hooks === null) return null;
  if (typeof hooks !== "object" || Array.isArray(hooks)) {
    throw new Error('"hooks" is not an object, so no hook can be added to it');
  }
  return hooks as Record<string, unknown>;
}

interface MergePlan {
  edits: JsonEdit[];
  added: string[];
  skipped: string[];
  repaired: string[];
  removed: string[];
}

/**
 * What setup changes in one settings file. Each entry of Seorak's is brought up
 * to date where it stands, and an event that has none gets one. The entry of a
 * retired event goes as an uninstall takes it out. A command that is not Seorak's
 * is never named by an edit, also when it shares a group.
 *
 * An entry is CURRENT only when it runs exactly what this setup would bind.
 * "The script exists" is not enough: nothing prunes ~/.seorak/runtime/<old>/,
 * so after an upgrade the previous hooks are still on disk while the service
 * runs the new build. Setup is the authoritative act, so hooks follow the bin
 * dir it chose, exactly as the LaunchAgent does.
 */
function planMerge(
  host: HookHost,
  settings: Record<string, unknown>,
  binDir: string,
  accountRef?: string,
): MergePlan {
  const plan: MergePlan = { edits: [], added: [], skipped: [], repaired: [], removed: [] };
  const expectedRef =
    accountRef && ACCOUNT_REF_PATTERN.test(accountRef) ? accountRef : undefined;
  const hooks = hooksObject(settings);
  if (hooks === null) plan.edits.push({ op: "set", path: ["hooks"], value: {} });
  for (const [event, binFile] of Object.entries(host.bins)) {
    const list = hooks?.[event] ?? null;
    if (list !== null && !Array.isArray(list)) {
      throw new Error(`"hooks.${event}" is not a list, so no hook can be added to it`);
    }
    const entries = seorakEntriesFor(host, event, list, [binFile]);
    const timeout = host.timeouts[event];
    if (entries.length === 0) {
      const command = host.command(binFile, binDir, expectedRef) + host.after("");
      const binding = host.binding(timeout === undefined ? { command } : { command, timeout });
      plan.edits.push(
        list === null
          ? { op: "set", path: ["hooks", event], value: [binding] }
          : { op: "append", path: ["hooks", event], value: binding },
      );
      plan.added.push(event);
      continue;
    }
    const before = plan.edits.length;
    const seen = new Set<string>();
    const doubled: HookEntry[] = [];
    for (const entry of entries) {
      const span = seorakCommandSpan(entry.command, binFile)!;
      const own = host.command(
        binFile,
        binDir,
        expectedRef ?? seorakCommandAccountRef(entry.command) ?? undefined,
      );
      const command =
        entry.command.slice(0, span.start) + own + host.after(entry.command.slice(span.end));
      // Two entries that pointed at two installs run the same script now.
      const key = JSON.stringify([entry.matcher ?? null, command]);
      if (seen.has(key)) {
        doubled.push(entry);
        continue;
      }
      seen.add(key);
      if (command !== entry.command) {
        plan.edits.push({ op: "set", path: [...entryPath(entry), "command"], value: command });
      }
      if (timeout !== undefined && entry.timeout === null) {
        plan.edits.push({ op: "set", path: [...entryPath(entry), "timeout"], value: timeout });
      }
    }
    plan.edits.push(...removalEdits(doubled));
    (plan.edits.length === before ? plan.skipped : plan.repaired).push(event);
  }
  for (const [event, binFile] of Object.entries(host.retired)) {
    const list = hooks?.[event];
    // One event that Claude Code does not know spoils the file, whichever script it runs.
    const scripts = host.leftOut === undefined ? [binFile] : HOOK_SCRIPTS;
    const entries = seorakEntriesFor(host, event, list, scripts);
    if (entries.length === 0) continue;
    const { edits, emptied } = stripEdits(host, entries);
    if (emptied === (list as unknown[]).length) {
      plan.edits.push({ op: "remove", path: ["hooks", event] });
    } else {
      plan.edits.push(...edits);
    }
    plan.removed.push(event);
  }
  return plan;
}

/** Which other command a hook command joins to Seorak's, if it does. */
function joinsAnotherCommand(command: string, span: { start: number; end: number }): boolean {
  // Brackets around Seorak's command alone hold nothing of the owner's.
  const inside = /^\s*\((.*)\)\s*$/s.exec(command);
  if (inside && span.start >= command.indexOf("(") + 1) {
    const from = command.indexOf("(") + 1;
    return joinsAnotherCommand(inside[1]!, { start: span.start - from, end: span.end - from });
  }
  const after = command.slice(span.end).replace(/\|\|\s*(?:true|:|exit\s+\d+)\s*$/, "");
  return joinIndex(command.slice(0, span.start)) !== null || joinIndex(after) !== null;
}

/**
 * Take Seorak's entries out of one event's list. Where a person joined a command
 * of their own to one, only Seorak's part goes and `true` takes its place.
 */
function stripEdits(
  host: HookHost,
  entries: readonly HookEntry[],
): { edits: JsonEdit[]; /** How many entries of the list go whole. */ emptied: number } {
  const edits: JsonEdit[] = [];
  const own: HookEntry[] = [];
  for (const entry of entries) {
    const span = seorakCommandSpan(entry.command, entry.binFile)!;
    if (!joinsAnotherCommand(entry.command, span)) {
      own.push(entry);
      continue;
    }
    edits.push({
      op: "set",
      path: [...entryPath(entry), "command"],
      value: `${entry.command.slice(0, span.start)}true${entry.command
        .slice(span.end)
        .replace(host.after(""), "")}`,
    });
  }
  const removals = removalEdits(own);
  return {
    edits: [...edits, ...removals],
    emptied: removals.filter((edit) => edit.path.length === 3).length,
  };
}

/**
 * What uninstall changes in one settings file: every Seorak entry goes, also
 * one that a person moved to another event.
 */
function planStrip(
  host: HookHost,
  settings: Record<string, unknown>,
  /** Whether the object or list at a path has to stay, also with nothing in it. */
  stays: (path: string[]) => boolean = () => false,
): { edits: JsonEdit[]; removed: string[] } {
  const edits: JsonEdit[] = [];
  const removed: string[] = [];
  const hooks = settings.hooks;
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    return { edits, removed };
  }
  const events = Object.entries(hooks as Record<string, unknown>);
  let left = events.length;
  for (const [event, list] of events) {
    const entries = seorakEntriesFor(host, event, list, HOOK_SCRIPTS);
    if (entries.length === 0) continue;
    removed.push(event);
    const { edits: own, emptied } = stripEdits(host, entries);
    if (emptied === (list as unknown[]).length && !stays(["hooks", event])) {
      edits.push({ op: "remove", path: ["hooks", event] });
      left -= 1;
    } else {
      edits.push(...own);
    }
  }
  // Cursor wants the key, the other two do without it.
  if (left === 0 && removed.length > 0 && host.grouped && !stays(["hooks"])) {
    return { edits: [{ op: "remove", path: ["hooks"] }], removed };
  }
  return { edits, removed };
}

interface MergedSettings {
  settings: Record<string, unknown>;
  added: string[];
  skipped: string[];
  repaired: string[];
  removed: string[];
}

function mergeInto(
  host: HookHost,
  settings: Record<string, unknown>,
  binDir: string,
  accountRef?: string,
): MergedSettings {
  const { edits, ...events } = planMerge(host, settings, binDir, accountRef);
  return { settings: applyJsonEdits(settings, edits) as Record<string, unknown>, ...events };
}

function stripFrom(
  host: HookHost,
  settings: Record<string, unknown>,
): { settings: Record<string, unknown>; removed: string[] } {
  const { edits, removed } = planStrip(host, settings);
  return { settings: applyJsonEdits(settings, edits) as Record<string, unknown>, removed };
}

/**
 * mergeHooks: PURE. The settings with every Seorak binding of Claude Code in
 * them, and the events that were added, repaired, or already current. Does not
 * mutate the input.
 */
export function mergeHooks(
  settings: Record<string, unknown>,
  binDir: string,
  accountRef?: string,
  version: string | null = null,
): MergedSettings {
  return mergeInto(claudeHost(defaultSettingsPath(), version), settings, binDir, accountRef);
}

/** stripHooks: PURE inverse of mergeHooks, which keeps every other hook. */
export function stripHooks(settings: Record<string, unknown>): {
  settings: Record<string, unknown>;
  removed: string[];
} {
  return stripFrom(CLAUDE_HOST, settings);
}

const NO_FOLLOW_FLAGS = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function assertAbsentOrRegularFile(path: string): void {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`${path} is a symbolic link, and Seorak does not write through one. Put the file itself there`);
  }
  if (!stats.isFile()) throw new Error(`${path} is not a regular file`);
}

function readRegularFileNoFollow(path: string): Buffer | null {
  assertAbsentOrRegularFile(path);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NO_FOLLOW_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** @internal Exported for deterministic failure and mode-ordering tests. */
export function writeBackupNoClobber(
  bakPath: string,
  bytes: Buffer,
  writeToFd: (fd: number, data: Buffer) => void = (fd, data) =>
    writeFileSync(fd, data),
): boolean {
  let fd: number;
  try {
    // "wx" maps to O_WRONLY | O_CREAT | O_EXCL: atomically fails with EEXIST
    // on any existing regular file, symlink (live or dangling), or FIFO.
    fd = openSync(bakPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = lstatSync(bakPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`refusing to use non-regular backup path ${bakPath}`);
    }
    return false;
  }
  let completed = false;
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`refusing to use non-regular backup path ${bakPath}`);
    }
    fchmodSync(fd, 0o600);
    writeToFd(fd, bytes);
    completed = true;
    return true;
  } finally {
    try {
      closeSync(fd);
    } finally {
      if (!completed) {
        try {
          unlinkSync(bakPath);
        } catch {
          // Best-effort cleanup of the incomplete backup we exclusively created.
        }
      }
    }
  }
}

/**
 * Writes over the old text and cuts the file to its new length last: a command that is
 * killed between two system calls leaves the old file, or the new text with blanks behind it.
 */
function writeRegularFileNoFollow(path: string, content: string): void {
  assertAbsentOrRegularFile(path);
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | NO_FOLLOW_FLAGS, 0o666);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
    const next = Buffer.from(content, "utf8");
    // Without the blanks the end of the old text would stand behind the new one until the cut.
    writeFileSync(fd, Buffer.concat([next, Buffer.alloc(Math.max(0, stats.size - next.length), " ")]));
    // Another program may have written the file since. What it wrote is not Seorak's to cut.
    const now = Buffer.alloc(next.length);
    readSync(fd, now, 0, next.length, 0);
    if (fstatSync(fd).size > next.length && now.equals(next)) ftruncateSync(fd, next.length);
  } finally {
    closeSync(fd);
  }
}

interface SettingsFile {
  /** What stands in the file, null when there is none. */
  bytes: Buffer | null;
  text: string;
  value: Record<string, unknown>;
}

/** The file a settings path leads to, through a link as the agent itself reads it. */
function settingsTarget(settingsPath: string): string {
  try {
    return realpathSync(settingsPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return settingsPath;
    throw error;
  }
}

/** What to do with a settings file that is not JSON. */
export const settingsRemedy = (settingsPath: string): string =>
  existsSync(`${settingsPath}.bak`) ? `fix it or put back ${settingsPath}.bak (your settings from before Seorak first changed them)` : "fix or move it";

/**
 * Read and parse a settings file. Throws on anything but a JSON object. Pass
 * `settingsPath` itself to change the file: a link is then refused, and only a
 * look at it goes through (`settingsTarget`).
 */
function readSettings(
  host: HookHost,
  settingsPath: string,
  target: string = settingsPath,
): SettingsFile {
  const bytes = readRegularFileNoFollow(target);
  // An empty file without a backup has nothing to lose, and one with a backup may have.
  if (bytes === null || (bytes.length === 0 && !existsSync(`${settingsPath}.bak`))) {
    return { bytes: null, text: "{}\n", value: {} };
  }
  const text = bytes.toString("utf8");
  let parsed: unknown;
  try {
    parsed = parseJsonText(text, host);
  } catch (err) {
    throw new Error(`${settingsPath} is not valid JSON (${(err as Error).message}); ${settingsRemedy(settingsPath)} first.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${settingsPath} is not a JSON object.`);
  }
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new Error(`${settingsPath} is not UTF-8 text; fix or move it first.`);
  }
  return { bytes, text, value: parsed as Record<string, unknown> };
}

/** Whether a settings file holds Seorak's hooks and nothing else. */
function holdsOnlySeorak(host: HookHost, settings: Record<string, unknown>): boolean {
  const { settings: rest, removed } = stripFrom(host, settings);
  return (
    removed.length > 0 &&
    Object.entries(rest).every(
      ([key, value]) =>
        host === CURSOR_HOST &&
        (key === "version" || (key === "hooks" && Object.keys(value as object).length === 0)),
    )
  );
}

/** How long an empty settings file is given before it counts as empty. */
const EMPTY_FILE_WAIT_MS = 50;

/**
 * Throws when a settings file is no longer what was read. An agent that writes it
 * in place empties it first, so an empty file is read again after a moment.
 */
function assertUnchanged(settingsPath: string, read: Buffer | null): void {
  let now = readRegularFileNoFollow(settingsPath);
  if (now?.length === 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, EMPTY_FILE_WAIT_MS);
    now = readRegularFileNoFollow(settingsPath);
  }
  const none = Buffer.alloc(0);
  if (!(now ?? none).equals(read ?? none)) {
    throw new Error(`${settingsPath} was changed at the same moment, so nothing was written to it. Try again.`);
  }
}

/**
 * Write the new text of a settings file. Backs up an existing file without
 * clobbering .bak or following symlinks, unless it holds Seorak's hooks alone:
 * the copy would outlive an uninstall.
 */
function writeSettings(
  host: HookHost,
  settingsPath: string,
  file: SettingsFile,
  next: string,
): boolean {
  mkdirSync(dirname(settingsPath), { recursive: true });
  assertUnchanged(settingsPath, file.bytes);
  const backedUp =
    file.bytes !== null &&
    !holdsOnlySeorak(host, file.value) &&
    writeBackupNoClobber(`${settingsPath}.bak`, file.bytes);
  writeRegularFileNoFollow(settingsPath, next);
  return backedUp;
}

/**
 * Whether the settings path is a link to a file in which every hook is bound
 * already, for this account or for another one that shares the file. There is
 * nothing to write then, so nothing to refuse.
 */
function linkHasHooks(host: HookHost, settingsPath: string, binDir: string): boolean {
  const target = settingsTarget(settingsPath);
  if (!lstatSync(settingsPath, { throwIfNoEntry: false })?.isSymbolicLink() || target === settingsPath) {
    return false;
  }
  const { value } = readSettings(host, settingsPath, target);
  const command = Object.entries(hooksObject(value) ?? {})
    .flatMap(([event, list]) => seorakEntriesFor(host, event, list, HOOK_SCRIPTS))
    .at(0)?.command;
  if (command === undefined) return false;
  const plan = planMerge(host, value, binDir, seorakCommandAccountRef(command) ?? undefined);
  if (host.leftOut !== undefined && plan.removed.length > 0) {
    throw new Error(
      `${settingsPath} is a symbolic link, and Seorak does not write through one. ${ignoredBecauseOf(host.leftOut, plan.removed)}. Run \`${currentCollectorInvocation()} setup\` to take it out of ${target}, or take the Seorak entry of ${plan.removed.join(" and ")} out yourself`,
    );
  }
  return plan.added.length === 0 && plan.repaired.length === 0;
}

function installInto(
  agent: HookHost,
  settingsPath: string,
  binDir: string,
  accountRef?: string,
): InstallResult {
  const host = hostFor(agent, settingsPath);
  const leftOutOf = (settings: Record<string, unknown>) =>
    host.leftOut === undefined
      ? {}
      : { leftOut: { ...host.leftOut, remaining: unknownEventsIn(host, settings) } };
  assertHookScriptsPresent(binDir, host.bins);
  if (linkHasHooks(host, settingsPath, binDir)) {
    const skipped = Object.keys(host.bins);
    const leftOut = leftOutOf(readSettings(host, settingsPath, settingsTarget(settingsPath)).value);
    return { added: [], skipped, removed: [], repaired: [], settingsPath, backedUp: false, failures: [], ...leftOut };
  }
  const file = readSettings(host, settingsPath);
  let plan: MergePlan;
  try {
    plan = planMerge(host, file.value, binDir, accountRef);
  } catch (error) {
    throw new Error(`${settingsPath}: ${(error as Error).message}`);
  }
  const { added, skipped, repaired, removed } = plan;
  const changed = added.length > 0 || repaired.length > 0 || removed.length > 0;
  const edits: JsonEdit[] =
    host === CURSOR_HOST && typeof file.value.version !== "number"
      ? [{ op: "set", path: ["version"], value: 1 }, ...plan.edits]
      : plan.edits;
  const backedUp = changed && writeSettings(host, settingsPath, file, editJsonText(file.text, edits, host));
  const leftOut = leftOutOf(applyJsonEdits(file.value, edits) as Record<string, unknown>);
  return { added, skipped, removed, repaired, settingsPath, backedUp, failures: [], ...leftOut };
}

/** Whether the text of a file names a Seorak hook, also where it cannot be parsed. */
export function namesSeorakHook(settingsPath: string): boolean {
  if (!statSync(settingsPath).isFile()) return false;
  const text = readFileSync(settingsPath, "utf8");
  return [HOOK_PATH_MARKER, ...HOOK_SCRIPTS].some((name) => text.includes(name));
}

/** What a removal would write, null when there is no Seorak hook in the file. */
function planRemoval(
  host: HookHost,
  settingsPath: string,
): { file: SettingsFile; next: string; removed: string[] } | null {
  if (!existsSync(settingsPath)) return null;
  let file: SettingsFile;
  try {
    file = readSettings(host, settingsPath);
  } catch (error) {
    // A broken file or a link that has nothing of ours needs no change.
    if (namesSeorakHook(settingsPath)) throw error;
    return null;
  }
  // A comment in there is not Seorak's to delete.
  const { edits, removed } = planStrip(
    host,
    file.value,
    (path) => host.comments === true && holdsComment(file.text, path),
  );
  if (removed.length === 0) return null;
  let next: string;
  try {
    next = editJsonText(file.text, edits, host);
  } catch (error) {
    if (edits.length !== 1 || edits[0]!.op !== "remove") throw error;
    // The key stands in the file twice. Without the last one the first would count.
    next = editJsonText(file.text, [{ op: "set", path: edits[0]!.path, value: {} }], host);
  }
  return { file, next, removed };
}

function removeFrom(host: HookHost, settingsPath: string): InstallResult {
  const nothing = { added: [], skipped: [], repaired: [], settingsPath, failures: [] };
  const removal = planRemoval(host, settingsPath);
  if (removal === null) return { ...nothing, removed: [], backedUp: false };
  const { file, next, removed } = removal;
  return { ...nothing, removed, backedUp: writeSettings(host, settingsPath, file, next) };
}

function isExistingDirectory(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function geminiCommandFor(
  binFile: string,
  binDir: string,
  platform: NodeJS.Platform = process.platform,
  accountRef?: string,
): string {
  return `${commandFor(binFile, binDir, platform, accountRef)} --seorak-agent=gemini-cli`;
}

export function cursorCommandFor(
  binFile: string,
  binDir: string,
  platform: NodeJS.Platform = process.platform,
  accountRef?: string,
): string {
  return `${commandFor(binFile, binDir, platform, accountRef)} --seorak-agent=cursor`;
}

export function presentGeminiEvents(settings: unknown): {
  present: string[];
  missing: string[];
} {
  return eventsIn(GEMINI_HOST, settings);
}

/** mergeGeminiHooks: PURE. The same as mergeHooks, for `~/.gemini/settings.json`. */
export function mergeGeminiHooks(
  settings: Record<string, unknown>,
  binDir: string,
  accountRef?: string,
): MergedSettings {
  return mergeInto(GEMINI_HOST, settings, binDir, accountRef);
}

/** stripGeminiHooks: PURE inverse of mergeGeminiHooks. */
export function stripGeminiHooks(settings: Record<string, unknown>): {
  settings: Record<string, unknown>;
  removed: string[];
} {
  return stripFrom(GEMINI_HOST, settings);
}

export function presentCursorEvents(config: unknown): {
  present: string[];
  missing: string[];
} {
  return eventsIn(CURSOR_HOST, config);
}

const withCursorVersion = (config: Record<string, unknown>): Record<string, unknown> => ({
  ...config,
  version: typeof config.version === "number" ? config.version : 1,
  hooks: config.hooks ?? {},
});

/**
 * mergeCursorHooks: PURE. The same as mergeHooks, for the flat
 * `{ version: 1, hooks: { event: [{ command }] } }` of `~/.cursor/hooks.json`.
 */
export function mergeCursorHooks(
  config: Record<string, unknown>,
  binDir: string,
  accountRef?: string,
): MergedSettings {
  return mergeInto(CURSOR_HOST, withCursorVersion(config), binDir, accountRef);
}

/**
 * stripCursorHooks: PURE inverse of mergeCursorHooks. Leaves a valid
 * `{ version: 1, hooks: {} }` when nothing else is in it.
 */
export function stripCursorHooks(config: Record<string, unknown>): {
  settings: Record<string, unknown>;
  removed: string[];
} {
  return stripFrom(CURSOR_HOST, withCursorVersion(config));
}

function assertHookScriptsPresent(binDir: string, bins: Record<string, string>): void {
  for (const binFile of new Set(Object.values(bins))) {
    if (!existsSync(join(binDir, binFile))) {
      throw new Error(`missing hook script: ${join(binDir, binFile)}. Run from a full checkout.`);
    }
  }
}

export function installGeminiHooks(
  options: { settingsPath?: string; homeDir?: string; binDir?: string; accountRef?: string } = {},
): InstallResult {
  return installInto(
    GEMINI_HOST,
    options.settingsPath ?? defaultGeminiSettingsPath(options.homeDir),
    options.binDir ?? defaultBinDir(),
    options.accountRef,
  );
}

export function removeGeminiHooks(
  options: { settingsPath?: string; homeDir?: string } = {},
): InstallResult {
  return removeFrom(
    GEMINI_HOST,
    options.settingsPath ?? defaultGeminiSettingsPath(options.homeDir),
  );
}

export function installCursorHooks(
  options: { settingsPath?: string; homeDir?: string; binDir?: string; accountRef?: string } = {},
): InstallResult {
  return installInto(
    CURSOR_HOST,
    options.settingsPath ?? defaultCursorHooksPath(options.homeDir),
    options.binDir ?? defaultBinDir(),
    options.accountRef,
  );
}

export function removeCursorHooks(
  options: { settingsPath?: string; homeDir?: string } = {},
): InstallResult {
  return removeFrom(
    CURSOR_HOST,
    options.settingsPath ?? defaultCursorHooksPath(options.homeDir),
  );
}

/**
 * installHooks — read → merge → (backup +) write. Idempotent: a fully-installed
 * file is left untouched (no .bak churn) and returns added=[]. Verifies the hook
 * scripts exist before touching settings. Throws on malformed/missing scripts.
 *
 * When invoked for multi-agent setup (`homeDir` specified, explicit secondary
 * paths passed, or default machine setup with no single-file `settingsPath`),
 * also non-destructively installs Gemini CLI (`~/.gemini/settings.json`) and
 * Cursor (`~/.cursor/hooks.json`) hooks whenever `~/.gemini` or `~/.cursor`
 * directories are present on disk. One of those two that cannot be changed does
 * not stop the others: it is named in `failures`.
 */
export function installHooks(options: InstallOptions = {}): InstallResult {
  const settingsPath =
    options.settingsPath ??
    (options.homeDir
      ? join(options.homeDir, ".claude", "settings.json")
      : defaultSettingsPath());
  const binDir = options.binDir ?? defaultBinDir();

  const result = installInto(CLAUDE_HOST, settingsPath, binDir, options.accountRef);

  const discoverSecondary =
    options.homeDir !== undefined ||
    (options.settingsPath === undefined && !process.env.SEORAK_SETTINGS);
  const targetHome = options.homeDir ?? homedir();

  if (options.geminiSettingsPath !== undefined) {
    result.gemini = installGeminiHooks({
      settingsPath: options.geminiSettingsPath,
      binDir,
    });
  } else if (discoverSecondary && isExistingDirectory(join(targetHome, ".gemini"))) {
    try {
      result.gemini = installGeminiHooks({
        settingsPath: join(targetHome, ".gemini", "settings.json"),
        binDir,
      });
    } catch (error) {
      result.failures.push({ agent: "gemini-cli", error: (error as Error).message });
    }
  }

  if (options.cursorHooksPath !== undefined) {
    result.cursor = installCursorHooks({
      settingsPath: options.cursorHooksPath,
      binDir,
    });
  } else if (discoverSecondary && isExistingDirectory(join(targetHome, ".cursor"))) {
    try {
      result.cursor = installCursorHooks({
        settingsPath: join(targetHome, ".cursor", "hooks.json"),
        binDir,
      });
    } catch (error) {
      result.failures.push({ agent: "cursor", error: (error as Error).message });
    }
  }

  return result;
}

/**
 * removeHooks — read → strip → (backup +) write. Idempotent: a file with no
 * Seorak hooks is left untouched and returns removed=[]. Also strips Gemini CLI
 * and Cursor hooks when invoked for machine-wide or `homeDir` uninstall. There,
 * a file that cannot be changed is named in `failures` and the others go on.
 */
export function removeHooks(options: InstallOptions = {}): InstallResult {
  const settingsPath =
    options.settingsPath ??
    (options.homeDir
      ? join(options.homeDir, ".claude", "settings.json")
      : defaultSettingsPath());
  const discoverSecondary =
    options.homeDir !== undefined ||
    (options.settingsPath === undefined && !process.env.SEORAK_SETTINGS);
  let result: InstallResult;
  try {
    result = removeFrom(CLAUDE_HOST, settingsPath);
  } catch (error) {
    if (!discoverSecondary) throw error;
    result = {
      added: [],
      skipped: [],
      removed: [],
      repaired: [],
      settingsPath,
      backedUp: false,
      failures: [{ agent: "claude-code", error: (error as Error).message }],
    };
  }
  const targetHome = options.homeDir ?? homedir();

  if (options.geminiSettingsPath !== undefined) {
    result.gemini = removeGeminiHooks({ settingsPath: options.geminiSettingsPath });
  } else if (discoverSecondary && isExistingDirectory(join(targetHome, ".gemini"))) {
    try {
      result.gemini = removeGeminiHooks({
        settingsPath: join(targetHome, ".gemini", "settings.json"),
      });
    } catch (error) {
      result.failures.push({ agent: "gemini-cli", error: (error as Error).message });
    }
  }

  if (options.cursorHooksPath !== undefined) {
    result.cursor = removeCursorHooks({ settingsPath: options.cursorHooksPath });
  } else if (discoverSecondary && isExistingDirectory(join(targetHome, ".cursor"))) {
    try {
      result.cursor = removeCursorHooks({
        settingsPath: join(targetHome, ".cursor", "hooks.json"),
      });
    } catch (error) {
      result.failures.push({ agent: "cursor", error: (error as Error).message });
    }
  }

  return result;
}

function geminiSettingsPathForProfile(configDir: string): string {
  const nested = join(configDir, ".gemini");
  if (basename(configDir) !== ".gemini" && isExistingDirectory(nested)) {
    return join(nested, "settings.json");
  }
  return join(configDir, "settings.json");
}

/** The settings file that holds the hooks of one agent profile, null when it takes none. */
function profileHookFile(
  agent: AccountProfileAgent,
  configDir: string,
): { host: HookHost; settingsPath: string } | null {
  if (agent === "claude-code") {
    return { host: CLAUDE_HOST, settingsPath: join(configDir, "settings.json") };
  }
  if (agent === "gemini-cli") {
    return { host: GEMINI_HOST, settingsPath: geminiSettingsPathForProfile(configDir) };
  }
  if (agent === "cursor") {
    return { host: CURSOR_HOST, settingsPath: join(configDir, "hooks.json") };
  }
  return null;
}

/** One settings file that Seorak binds hooks in, or could. */
export interface HookFile {
  agent: AccountProfileAgent;
  settingsPath: string;
}

/** The settings file of each agent in this home folder, whether it exists or not. */
export function defaultHookFiles(): HookFile[] {
  return [
    { agent: "claude-code", settingsPath: defaultSettingsPath() },
    { agent: "gemini-cli", settingsPath: defaultGeminiSettingsPath() },
    { agent: "cursor", settingsPath: defaultCursorHooksPath() },
  ];
}

export function profileHookFiles(
  profiles: readonly { agent: AccountProfileAgent; configDir: string }[],
): HookFile[] {
  return profiles.flatMap(({ agent, configDir }) => {
    const file = profileHookFile(agent, configDir);
    return file === null ? [] : [{ agent, settingsPath: file.settingsPath }];
  });
}

/** Take Seorak's hooks out of one settings file. Throws when it holds some and cannot be changed. */
export function removeHooksFrom({ agent, settingsPath }: HookFile): InstallResult {
  return removeFrom(HOSTS[agent]!, settingsPath);
}

/**
 * Whether `removeHooksFrom` would find a hook in a settings file. Throws where it
 * would throw, and changes nothing.
 */
export function canRemoveHooksFrom({ agent, settingsPath }: HookFile): boolean {
  const removal = planRemoval(HOSTS[agent]!, settingsPath);
  if (removal === null) return false;
  accessSync(settingsPath, constants.W_OK);
  return true;
}

export const hookEvents = (events: readonly string[]): string =>
  `the hook event${events.length === 1 ? "" : "s"} ${events.join(", ")}`;

const ignoredBecauseOf = ({ version, settingsPath }: LeftOutEvents, events: string[]): string =>
  `Claude Code ${version} ignores all of ${settingsPath}, permission rules included, because it does not know ${hookEvents(events)}`;

/** Every Seorak entry of a settings file. Throws when the file cannot be read. */
function entriesIn({ agent, settingsPath }: HookFile): HookEntry[] {
  const host = HOSTS[agent];
  if (host === undefined) return [];
  return entriesOf(host, readSettings(host, settingsPath, settingsTarget(settingsPath)));
}

function entriesOf(host: HookHost, { value: { hooks } }: SettingsFile): HookEntry[] {
  if (typeof hooks !== "object" || hooks === null) return [];
  return Object.entries(hooks).flatMap(([event, list]) =>
    seorakEntriesFor(host, event, list, HOOK_SCRIPTS),
  );
}

function unknownEventsOf({ agent, settingsPath }: HookFile): { leftOut?: LeftOutEvents; unknown: string[] } {
  const host = HOSTS[agent] === undefined ? undefined : hostFor(HOSTS[agent], settingsPath);
  if (host?.leftOut === undefined) return { unknown: [] };
  const { value } = readSettings(host, settingsPath, settingsTarget(settingsPath));
  return { leftOut: host.leftOut, unknown: unknownEventsIn(host, value) };
}

/** The scripts that the Seorak entries of a settings file run. Throws when it cannot be read. */
export function boundHookScripts(file: HookFile): string[] {
  return entriesIn(file).map((entry) => seorakCommandPath(entry.command, entry.binFile)!);
}

/** Whether a profile's settings hold a Seorak hook, also one that does not run. */
export function holdsSeorakHooks(profile: { agent: AccountProfileAgent; configDir: string }): boolean {
  try {
    return profileHookFiles([profile]).some((file) => boundHookScripts(file).length > 0);
  } catch {
    return false;
  }
}

/**
 * Let the Seorak entries of a settings file that run an older copy run the one in
 * `binDir`. Only their commands change: no entry comes or goes. The result names
 * the events. Throws when the file cannot be changed, and when two entries would
 * become the same one, which would record each event twice.
 */
export function renewHooksIn(
  { agent, settingsPath }: HookFile,
  binDir: string,
  isOlder: (script: string) => boolean,
): string[] {
  const host = HOSTS[agent]!;
  const file = readSettings(host, settingsPath);
  const old = entriesOf(host, file).filter(
    (entry) =>
      isOlder(seorakCommandPath(entry.command, entry.binFile)!) &&
      existsSync(join(binDir, entry.binFile)),
  );
  if (old.length === 0) return [];
  const renewed = new Set<string>();
  const edits = old.map((entry): JsonEdit => {
    const { command, binFile } = entry;
    const { start, end } = seorakCommandSpan(command, binFile)!;
    const own = host.command(binFile, binDir, seorakCommandAccountRef(command) ?? undefined);
    const key = JSON.stringify([entry.event, entry.matcher ?? null, binFile]);
    if (renewed.has(key)) throw new Error(`${settingsPath} binds ${entry.event} twice`);
    renewed.add(key);
    return {
      op: "set",
      path: [...entryPath(entry), "command"],
      value: command.slice(0, start) + own + command.slice(end),
    };
  });
  writeSettings(host, settingsPath, file, editJsonText(file.text, edits, host));
  return [...new Set(old.map((entry) => entry.event))];
}

/**
 * Why a Seorak hook that is bound in a settings file does not run, or does not
 * run to its end. Null when they all do. A program without a path is looked up
 * by the agent's own shell, so nothing here can say whether it is there.
 */
export function hookFileProblem(file: HookFile): string | null {
  let entries: HookEntry[];
  try {
    entries = entriesIn(file);
  } catch (error) {
    return (error as Error).message;
  }
  const { leftOut, unknown } = unknownEventsOf(file);
  if (leftOut !== undefined && unknown.length > 0) {
    const reason = ignoredBecauseOf(leftOut, unknown);
    return entries.some((entry) => unknown.includes(entry.event))
      ? reason
      : `${reason}. That entry is not Seorak's: take ${unknown.join(" and ")} out of the file, or update Claude Code and send it one prompt.`;
  }
  for (const { event, binFile, command, timeout } of entries) {
    // Setup repairs the entries of its own events, not one that a person moved.
    if (HOSTS[file.agent]?.bins[event] !== binFile) continue;
    const script = seorakCommandPath(command, binFile)!;
    const program = shellWords(command.slice(seorakCommandSpan(command, binFile)!.start))[0]!;
    for (const path of [program, script]) {
      if (isAbsolute(path) && !existsSync(path)) {
        return `the ${event} hook in ${file.settingsPath} runs ${path}, which does not exist`;
      }
    }
    const tooOld = isAbsolute(program) ? olderNodeThanNeeded(program) : null;
    if (tooOld !== null) {
      return `the ${event} hook in ${file.settingsPath} runs ${program}, which is Node ${tooOld} now, and Seorak needs ${MIN_NODE.join(".")} or later`;
    }
    if (HOSTS[file.agent]?.timeouts[event] !== undefined && timeout === null) {
      return `the ${event} hook in ${file.settingsPath} names no timeout, so the agent can end it before it is done`;
    }
  }
  return null;
}

/** Inspect hook installation health for one agent profile directory. */
export function inspectProfileHooks(
  agent: AccountProfileAgent,
  configDir: string,
  versionFor?: (settingsPath: string) => string | null,
): { hookStatus: AccountHookStatus; hooksBound: number; hooksExpected: number } {
  const file = profileHookFile(agent, configDir);
  if (file === null) return { hookStatus: "not-applicable", hooksBound: 0, hooksExpected: 0 };
  const { settingsPath } = file;
  const host = hostFor(file.host, settingsPath, versionFor);
  const hooksExpected = Object.keys(host.bins).length;
  let hooksBound = 0;
  try {
    const { value } = readSettings(host, settingsPath, settingsTarget(settingsPath));
    hooksBound = unknownEventsIn(host, value).length > 0 ? 0 : eventsIn(host, value).present.length;
  } catch {
    // A file that cannot be read, or that the agent ignores, has no hook that runs.
  }
  return {
    hookStatus: hooksBound === 0 ? "missing" : hooksBound >= hooksExpected ? "bound" : "partial",
    hooksBound,
    hooksExpected,
  };
}

/** Install or repair Seorak hooks for one registered agent profile directory. */
export function installProfileHooks(options: {
  agent: AccountProfileAgent;
  configDir: string;
  accountRef: string;
  binDir?: string;
}): InstallResult | null {
  const file = profileHookFile(options.agent, options.configDir);
  if (file === null) return null;
  const binDir = options.binDir ?? defaultBinDir();
  return installInto(file.host, file.settingsPath, binDir, options.accountRef);
}

/** Strip Seorak hooks from one registered agent profile directory. */
export function removeProfileHooks(options: {
  agent: AccountProfileAgent;
  configDir: string;
}): InstallResult | null {
  const file = profileHookFile(options.agent, options.configDir);
  return file === null ? null : removeFrom(file.host, file.settingsPath);
}
