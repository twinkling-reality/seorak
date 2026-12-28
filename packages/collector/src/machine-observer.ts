/**
 * machine-observer.ts: process-table parser, bounded cwd-to-project resolver,
 * Codex PID discovery, `(pid, ppid, time)` session-tree joiner, and heavy
 * command episode tracker.
 *
 * Observational only (ADR 008): reads `ps`, `lsof -d cwd`, `/proc/<pid>/cwd`,
 * and OS load/swap counters. Never signals, kills, pauses, renices, or controls
 * any process, and never retains raw command arguments, environment variables,
 * or filesystem paths outside transient in-memory attribution caches.
 */
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { platform as osPlatform } from "node:os";
import { basename, dirname, join, normalize, sep } from "node:path";
import {
  MACHINE_HEAVY_FLOOR,
  MACHINE_PROCESS_JOIN,
  NON_REPO_PROJECT_ID,
  NON_REPO_PROJECT_LABEL,
  canJoinSessionProcesses,
} from "@seorak/types";
import { awaitSteps, locateFolder } from "./git.ts";
import type { LocalHardwareProfile, LocalLoadAndSwapSample } from "./machine-hardware.ts";
import { readLsof, readPs, sampleHardware, sampleLoadAndSwap } from "./machine-sampling.ts";
import { codexTailStatePath } from "./paths.ts";
import { sanitizeProcessCommand } from "./process-sanitizer.ts";
import {
  type RepoIdentityLedger,
  loadRepoIdentityLedger,
  neverRepoIdsIn,
} from "./repo-identity.ts";
import { lsofNameReadings } from "./resources/platform/lsof.ts";
import {
  parseElapsedSeconds,
  sameProcessInstance,
} from "./session-pid.ts";

/** Maximum uncached PIDs queried via `lsof -d cwd` in a single observer tick. */
export const MAX_CWD_LOOKUPS_PER_TICK = 48;
/** Maximum newly seen git roots that git is asked about in a single tick. */
export const MAX_GIT_RESOLVES_PER_TICK = 4;
/** Minimum CPU core fraction (5% of 1 core) for an unjoined process to warrant cwd lookup. */
export const CANDIDATE_MIN_CPU_CORES = 0.05;
/** Minimum RSS (256 MiB) for an unjoined process to warrant cwd lookup. */
export const CANDIDATE_MIN_RSS_BYTES = 256 * 1024 * 1024;
/** Minimum peak CPU cores for a command group to record as a heavy command. */
export const HEAVY_COMMAND_MIN_CORES = MACHINE_HEAVY_FLOOR.cores;
/** High-memory alternative floor (2 GiB RSS + >= 0.25 CPU cores) for heavy command tracking. */
export const HEAVY_COMMAND_MIN_MEMORY_BYTES = MACHINE_HEAVY_FLOOR.memoryBytes;
export const HEAVY_COMMAND_MEMORY_MIN_CORES = MACHINE_HEAVY_FLOOR.memoryCores;

const LSOF_CWD_MAX_BYTES = 1024 * 1024;
const LSOF_OPEN_FILES_MAX_BYTES = 512 * 1024;
const CWD_CACHE_TTL_MS = 5 * 60_000;
const DIR_REPO_CACHE_MAX = 256;
/** A gap past this many seconds between samples re-baselines instead of observing. */
export const DEFAULT_MAX_GAP_SECONDS = 120;
/** `ps -o etime=` has 1-second resolution. */
const ETIME_ROUNDING_MS = 1_000;

const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "tcsh", "csh"]);
/** The sanitized host-process descriptor of each agent with a session adapter. */
const HOST_COMMAND_BY_AGENT: Readonly<Record<string, string>> = {
  "claude-code": "claude",
  codex: "codex",
};
/** Programs that run other people's commands: no command is named after one, or belongs to it. */
const COMMAND_HOSTS = new Set([
  ...Object.values(HOST_COMMAND_BY_AGENT),
  "tmux",
  "screen",
  "zellij",
]);

/** A row as `ps` prints it. How long the process has run dates its start once the tick is dated. */
export type PsRow = Omit<ObservedProcessRow, "startedAtMs">;

/** Content-free parsed row from a single `ps` snapshot. Raw args are never stored. */
export interface ObservedProcessRow {
  pid: number;
  ppid: number;
  /** Cumulative CPU time the process has used since it started, in seconds. */
  cpuSeconds: number;
  /** Resident set size in bytes. */
  rssBytes: number;
  elapsedSeconds: number;
  startedAtMs: number;
  /** Content-free sanitized binary / closed runner descriptor. */
  command: string;
  isSystemDaemon: boolean;
  isShellWrapper: boolean;
}

/**
 * One process inside a tick, with the CPU it spent since the previous tick.
 * Core-seconds come from cumulative CPU-time deltas, never from `pcpu`: Linux
 * `pcpu` is a lifetime average and macOS `pcpu` a decayed estimate, and either
 * would misstate what a long-lived process spent in this interval.
 */
interface TickProcess extends ObservedProcessRow {
  coreSeconds: number;
  cpuCores: number;
}

export interface ActiveLoggedSession {
  sessionId: string;
  agent: string;
  repoId: string;
  project: string;
  startedAtMs: number;
  endedAtMs: number | null;
}

export interface SessionPidBinding {
  sessionId: string;
  pid: number;
  startedAtMs: number;
  source: "hook" | "rollout-fd" | "proc-cwd";
}

export interface AttributedCommandGroup {
  /** Stable key across ticks for the lifetime of the leader process. */
  groupKey: string;
  leaderPid: number;
  leaderStartedAtMs: number;
  command: string;
  cpuCores: number;
  coreSeconds: number;
  rssBytes: number;
  processCount: number;
  sessionId: string | null;
  agent: string | null;
  repoId: string | null;
  project: string | null;
}

export interface TrackedHeavyCommandRun {
  id: string;
  leaderPid: number;
  command: string;
  startedAtMs: number;
  lastSeenAtMs: number;
  endedAtMs: number | null;
  observedSeconds: number;
  coreSeconds: number;
  avgCores: number;
  peakCores: number;
  peakMemoryBytes: number;
  ranDuringSaturation: boolean;
  startedIntoFullMachine: boolean;
  load1mAtStart: number | null;
  repoId: string | null;
  project: string | null;
  sessionId: string | null;
  agent: string | null;
}

/** One process leads at most one run, whatever is known of its project or session by then. */
const runIdOf = (leader: { pid: number; startedAtMs: number }): string =>
  `${leader.pid}:${leader.startedAtMs}`;

type RunOwner = Pick<TrackedHeavyCommandRun, "repoId" | "project" | "sessionId" | "agent">;

/** Take what was not known of an owner before. What was known stays. */
function fillOwner(known: RunOwner, found: RunOwner): void {
  if (known.sessionId === null && found.sessionId !== null) {
    known.sessionId = found.sessionId;
    known.agent = found.agent;
  }
  if (known.repoId === null) {
    known.repoId = found.repoId;
    known.project = found.project;
  }
}

export interface ObservedTickProjectSlice {
  repoId: string;
  project: string;
  loggedCoreSeconds: number;
  unloggedCoreSeconds: number;
  loggedCores: number;
  unloggedCores: number;
  memoryBytes: number;
}

export interface ObservedTickAgentSlice {
  agent: string;
  coreSeconds: number;
  cores: number;
  memoryBytes: number;
}

export interface MachineTickObservation {
  observedAtMs: number;
  dtSeconds: number;
  hardware: LocalHardwareProfile;
  load1m: number;
  load5m: number;
  load15m: number;
  swapUsedBytes: number | null;
  swapTotalBytes: number | null;
  saturated: boolean;
  byProject: ObservedTickProjectSlice[];
  byAgent: ObservedTickAgentSlice[];
  unattributedCoreSeconds: number;
  unattributedCores: number;
  commandGroups: AttributedCommandGroup[];
  /** Newly started heavy commands on this tick (candidates for full-machine nudges). */
  newlyStartedHeavyCommands: TrackedHeavyCommandRun[];
  /** Active + recently finished heavy command runs known to the tracker. */
  heavyCommands: TrackedHeavyCommandRun[];
  /** Newly discovered session-PID bindings (e.g. Codex) to persist in SQLite. */
  discoveredSessionPids: SessionPidBinding[];
  /** Content-free process rows sampled on this tick (reused by memory capacity checks). */
  processes: readonly ObservedProcessRow[];
}

function isSystemDaemonArgs(pid: number, rssKiB: number, rawArgs: string): boolean {
  if (pid <= 1) return true;
  const trimmed = rawArgs.trimStart();
  // Linux kernel worker threads render as `[kthreadd]`, `[kworker/...]`, etc. with 0 RSS.
  if (rssKiB === 0 && trimmed.startsWith("[") && trimmed.endsWith("]")) return true;
  if (
    trimmed.startsWith("/System/") ||
    trimmed.startsWith("/usr/libexec/") ||
    trimmed.startsWith("/sbin/") ||
    trimmed.startsWith("/usr/sbin/") ||
    trimmed === "kernel_task"
  ) {
    return true;
  }
  return false;
}

/**
 * Parse `ps -o time=` cumulative CPU time. macOS prints `mm:ss.cc` with
 * unbounded minutes; Linux prints `[dd-]hh:mm:ss`. Two fields are minutes and
 * seconds, three are hours, minutes, and seconds.
 */
export function parseCpuTimeSeconds(raw: string): number | null {
  const match = /^(?:(\d+)-)?(\d+):(\d{2})(?::(\d{2}))?(?:[.,](\d+))?$/.exec(raw.trim());
  if (match === null) return null;
  const days = match[1] === undefined ? 0 : Number(match[1]);
  const fraction = match[5] === undefined ? 0 : Number(`0.${match[5]}`);
  const seconds =
    match[4] === undefined
      ? Number(match[2]) * 60 + Number(match[3])
      : Number(match[2]) * 3_600 + Number(match[3]) * 60 + Number(match[4]);
  const total = days * 86_400 + seconds + fraction;
  return Number.isFinite(total) && total >= 0 ? total : null;
}

/** Parse `ps -axo pid=,ucomm=` into the kernel's executable name per pid. */
export function parsePsUcomm(stdout: string): Map<number, string> {
  const names = new Map<number, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (match === null) continue;
    const name = match[2]!.trim();
    if (name.length > 0) names.set(Number(match[1]), name);
  }
  return names;
}

/**
 * Parse `LC_ALL=C ps -axo pid=,ppid=,time=,rss=,etime=,args=` output into
 * content-free `PsRow` records, discarding raw `args` immediately.
 * `ucommByPid` is the kernel executable name from a second `ps` call; a pid
 * missing from it sanitizes to `"other"` rather than trusting argv[0].
 */
export function parsePsSnapshot(
  stdout: string,
  ucommByPid: ReadonlyMap<number, string>,
): PsRow[] {
  const rows: PsRow[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const match =
      /^\s*(\d+)\s+(\d+)\s+([0-9:.,-]+)\s+(\d+)\s+([0-9:-]+)\s+(.+)$/.exec(
        rawLine,
      );
    if (match === null) continue;

    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const cpuSeconds = parseCpuTimeSeconds(match[3]!);
    const rssKiB = Number(match[4]);
    const elapsedSeconds = parseElapsedSeconds(match[5]!);
    const rawArgs = match[6]!;

    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (!Number.isSafeInteger(ppid) || ppid < 0) continue;
    if (cpuSeconds === null) continue;
    if (!Number.isFinite(rssKiB) || rssKiB < 0) continue;
    if (elapsedSeconds === null) continue;

    const command = sanitizeProcessCommand(ucommByPid.get(pid) ?? "", rawArgs);
    rows.push({
      pid,
      ppid,
      cpuSeconds,
      rssBytes: Math.round(rssKiB * 1024),
      elapsedSeconds,
      command,
      isSystemDaemon: isSystemDaemonArgs(pid, rssKiB, rawArgs),
      isShellWrapper: SHELL_COMMANDS.has(command),
    });
  }
  return rows;
}

/**
 * Parse `lsof -n -P -a -d cwd -F0n -p ...` (or newline-delimited `-Fn`) output
 * into a `pid -> cwd` map. Root `/` cwds are omitted because launchd/GUI apps
 * inherit `/` rather than a project directory. A name whose carets read both ways
 * (`lsofNameReadings`) is taken as printed, and one with too many of them is left out.
 */
export function parseLsofCwdOutput(stdout: string): Map<number, string> {
  const cwds = new Map<number, string>();
  if (!stdout) return cwds;

  const usesNul = stdout.includes("\0");
  const fields = usesNul
    ? stdout.split("\0").map((token) => token.replace(/^\r?\n/, ""))
    : stdout.split(/\r?\n/);

  let currentPid: number | null = null;
  let inCwdFd = false;

  for (const token of fields) {
    if (token.length < 2) continue;
    const tag = token[0];
    const body = token.slice(1);
    if (tag === "p") {
      const parsed = Number(body);
      currentPid = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
      inCwdFd = false;
    } else if (tag === "f") {
      inCwdFd = body === "cwd";
    } else if (tag === "n" && currentPid !== null && inCwdFd) {
      const [name] = lsofNameReadings(body) ?? [];
      const normalized = name === undefined ? "/" : normalize(name);
      if (normalized.startsWith("/") && normalized !== "/") {
        cwds.set(currentPid, normalized);
      }
      inCwdFd = false;
    }
  }
  return cwds;
}

/**
 * Parse `lsof -n -P -F0pn -- <filePaths...>` output into `filePath -> Set<pid>`,
 * used to link open Codex rollout `.jsonl` files directly to their `codex` PIDs.
 */
export function parseLsofOpenFilesOutput(stdout: string): Map<string, Set<number>> {
  const byPath = new Map<string, Set<number>>();
  if (!stdout) return byPath;

  const usesNul = stdout.includes("\0");
  const fields = usesNul
    ? stdout.split("\0").map((token) => token.replace(/^\r?\n/, ""))
    : stdout.split(/\r?\n/);

  let currentPid: number | null = null;
  for (const token of fields) {
    if (token.length < 2) continue;
    const tag = token[0];
    const body = token.slice(1);
    if (tag === "p") {
      const parsed = Number(body);
      currentPid = Number.isSafeInteger(parsed) && parsed > 1 ? parsed : null;
    } else if (tag === "n" && currentPid !== null && body.startsWith("/")) {
      for (const name of lsofNameReadings(body) ?? []) {
        const normalized = normalize(name);
        let set = byPath.get(normalized);
        if (set === undefined) {
          set = new Set();
          byPath.set(normalized, set);
        }
        set.add(currentPid);
      }
    }
  }
  return byPath;
}

/**
 * Match a filesystem directory to a known repository in `repo-identity.json`
 * using longest-prefix matching across recorded `toplevels` (handles nested
 * worktrees and submodules with zero `git` subprocess spawns).
 */
export function matchPathInRepoLedger(
  cwd: string,
  ledger: RepoIdentityLedger,
  neverRepos: ReadonlySet<string> = neverRepoIdsIn(ledger),
): { repoId: string; project: string } | null {
  const normalized = normalize(cwd);
  let bestLength = -1;
  let bestMatch: { repoId: string; project: string } | null = null;

  for (const entry of ledger.entries) {
    if (neverRepos.has(entry.repoId)) continue;
    for (const rawTop of entry.toplevels) {
      const top = normalize(rawTop);
      if (top === "/" || top.length <= bestLength) continue;
      if (normalized === top || normalized.startsWith(top + sep)) {
        bestLength = top.length;
        bestMatch = { repoId: entry.repoId, project: basename(top) };
      }
    }
  }
  return bestMatch;
}

/** Find an enclosing `.git` directory or worktree gitfile without spawning `git`. */
export function findEnclosingGitToplevel(
  startDir: string,
  pathExists: (path: string) => boolean = existsSync,
): string | null {
  let cursor = normalize(startDir);
  for (let depth = 0; depth < 32; depth += 1) {
    if (cursor === "/" || cursor === "." || cursor.length === 0) return null;
    if (pathExists(join(cursor, ".git"))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
  return null;
}

/** What a probe returns: its answer, or a promise of it that the tick waits for. */
export type ProbeAnswer<T> = T | Promise<T>;

export interface MachineObserverDeps {
  platform?: () => NodeJS.Platform;
  selfPid?: number;
  selfStartedAtMs?: number;
  /** For how long the event loop has been busy since this process began. */
  loopBusyMs?: () => number;
  readHardware?: (signal?: AbortSignal) => ProbeAnswer<LocalHardwareProfile | null>;
  sampleLoadAndSwap?: (signal?: AbortSignal) => ProbeAnswer<LocalLoadAndSwapSample | null>;
  runPsSnapshot?: (signal?: AbortSignal) => ProbeAnswer<PsRow[] | null>;
  /** Null when nobody answered, which is not an answer that has no folder in it. */
  lookupProcessCwds?: (
    pids: readonly number[],
    signal?: AbortSignal,
  ) => ProbeAnswer<Map<number, string> | null>;
  lookupOpenFilePids?: (
    paths: readonly string[],
    signal?: AbortSignal,
  ) => ProbeAnswer<Map<string, Set<number>> | null>;
  readActiveCodexRolloutPaths?: () => Map<string, string>;
  loadLedger?: () => RepoIdentityLedger;
  pathExists?: (path: string) => boolean;
  /** Null only when `signal` ended the question. */
  resolveGitDirIdentity?: (
    gitRoot: string,
    signal: AbortSignal,
  ) => ProbeAnswer<{ repoId: string; repoLabel: string } | null>;
}

async function defaultRunPsSnapshot(signal?: AbortSignal): Promise<PsRow[] | null> {
  // Two calls because `ucomm` can contain spaces and so must be the last column.
  const ucomm = await readPs("pid=,ucomm=", signal);
  const table = await readPs("pid=,ppid=,time=,rss=,etime=,args=", signal);
  if (table === null) return null;
  return parsePsSnapshot(table, ucomm === null ? new Map() : parsePsUcomm(ucomm));
}

/**
 * When `ps` looked. Its answer is read on the next turn of the event loop, so it can have lain
 * unread for as long as the loop was busy since `ps` was asked, and no longer. Where that is
 * more than a moment, the row of this process tells: it says, in whole seconds, how long this
 * process had been running.
 */
function psLookedAtMs(
  own: PsRow | undefined,
  selfStartedAtMs: number,
  asked: { atMs: number; loopBusyMs: number },
  loopBusyMs: number,
): number {
  const readAtMs = Date.now();
  const unreadMs = loopBusyMs - asked.loopBusyMs;
  if (own === undefined || unreadMs < ETIME_ROUNDING_MS) return readAtMs;
  const byOwnRowMs = selfStartedAtMs + own.elapsedSeconds * 1_000;
  return Math.min(readAtMs, Math.max(asked.atMs, readAtMs - unreadMs, byOwnRowMs));
}

async function defaultLookupCwdsDarwin(
  pids: readonly number[],
  signal?: AbortSignal,
): Promise<Map<number, string> | null> {
  const listed = await readLsof(
    ["-n", "-P", "-a", "-d", "cwd", "-F0n", "-p", pids.join(",")],
    LSOF_CWD_MAX_BYTES,
    signal,
  );
  return listed === null ? null : parseLsofCwdOutput(listed);
}

function defaultLookupCwdsLinux(pids: readonly number[]): Map<number, string> {
  const cwds = new Map<number, string>();
  for (const pid of pids) {
    try {
      const target = normalize(readlinkSync(`/proc/${pid}/cwd`));
      if (target.startsWith("/") && target !== "/") {
        cwds.set(pid, target);
      }
    } catch {
      // Process exited or owned by another user; skip cleanly.
    }
  }
  return cwds;
}

async function defaultLookupOpenFilePids(
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, Set<number>> | null> {
  const listed = await readLsof(
    ["-n", "-P", "-F0pn", "--", ...paths],
    LSOF_OPEN_FILES_MAX_BYTES,
    signal,
  );
  return listed === null ? null : parseLsofOpenFilesOutput(listed);
}

/** Read `codex-tail.json` to map `sessionId -> rolloutFilePath` for non-skipped sessions. */
export function defaultReadActiveCodexRolloutPaths(
  statePath: string = codexTailStatePath(),
): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as {
      files?: Record<string, { sessionId?: unknown; skip?: unknown }>;
    };
    if (!raw || typeof raw.files !== "object" || raw.files === null) return out;
    for (const [filePath, entry] of Object.entries(raw.files)) {
      if (entry && entry.skip !== true && typeof entry.sessionId === "string") {
        out.set(entry.sessionId, normalize(filePath));
      }
    }
  } catch {
    // No Codex state or mid-write; return empty map.
  }
  return out;
}

interface CachedPidCwd {
  startedAtMs: number;
  cwd: string | null;
  cachedAtMs: number;
}

function isHeavyGroup(cpuCores: number, rssBytes: number): boolean {
  return (
    cpuCores >= HEAVY_COMMAND_MIN_CORES ||
    (rssBytes >= HEAVY_COMMAND_MIN_MEMORY_BYTES &&
      cpuCores >= HEAVY_COMMAND_MEMORY_MIN_CORES)
  );
}

/**
 * Stateful observer across daemon ticks: caches `(pid, startedAtMs) -> cwd`,
 * preserves reparented session-descendant links while processes stay alive, and
 * tracks multi-tick heavy command runs.
 */
export class MachineProcessObserver {
  readonly #deps: MachineObserverDeps;
  readonly #cwdCache = new Map<number, CachedPidCwd>();
  readonly #stickySessionByPid = new Map<number, { startedAtMs: number; sessionId: string }>();
  readonly #canonicalStartByPid = new Map<number, number>();
  readonly #gitRootCache = new Map<string, { repoId: string; project: string } | null>();
  readonly #heavyRuns = new Map<string, TrackedHeavyCommandRun>();
  readonly #cpuSecondsByPid = new Map<number, number>();
  #lastObservedAtMs: number | null = null;

  constructor(deps: MachineObserverDeps = {}) {
    this.#deps = deps;
  }

  reset(): void {
    this.#cwdCache.clear();
    this.#stickySessionByPid.clear();
    this.#canonicalStartByPid.clear();
    this.#gitRootCache.clear();
    this.#heavyRuns.clear();
    this.#cpuSecondsByPid.clear();
    this.#lastObservedAtMs = null;
  }

  /**
   * Take over the runs an earlier daemon still followed, before the first tick. One whose
   * process still runs keeps its start, and so its id; `ps` gives a start only to the
   * second. Any other ends on the next tick that observes, when it was last seen.
   */
  resumeRuns(runs: readonly TrackedHeavyCommandRun[]): void {
    for (const run of runs) {
      this.#heavyRuns.set(run.id, { ...run, endedAtMs: null });
      this.#canonicalStartByPid.set(run.leaderPid, run.startedAtMs);
    }
  }

  /**
   * Run one observation tick. Returns null when hardware or OS load cannot be
   * sampled on this platform, and on a baseline tick: the first tick, or the
   * first after a gap longer than `maxGapSeconds` (sleep, a stalled daemon). CPU
   * spent across a gap is unattributable, so it is not observed rather than
   * spread over time nobody watched.
   *
   * The tick is dated by when `ps` looked, or by `nowMs` when a caller gives one.
   * CPU time is counted up to then, so a tick dated by its start would report too
   * many cores whenever `ps` was slow, and too few on the tick after. One dated by
   * when its answer was read would do the reverse whenever the event loop was held.
   *
   * One tick at a time: other work runs while a probe has not answered, and a
   * second tick begun then would measure from the baselines this one is still
   * replacing. The daemon's `samplingMachine` guard keeps them apart.
   *
   * `signal` ends the tool being waited for and starts no other. What the tick
   * then answers is missing whatever those tools would have said, so a caller
   * that aborted drops it.
   */
  async observeTick(input: {
    nowMs?: number;
    maxGapSeconds?: number;
    activeSessions: readonly ActiveLoggedSession[];
    sessionPids: readonly SessionPidBinding[];
    signal?: AbortSignal | undefined;
  }): Promise<MachineTickObservation | null> {
    const { activeSessions, sessionPids, signal } = input;
    const hardware = await (this.#deps.readHardware ?? sampleHardware)(signal);
    if (hardware === null || hardware.logicalCores <= 0) return null;

    const loadSample = await (this.#deps.sampleLoadAndSwap ?? sampleLoadAndSwap)(signal);
    if (loadSample === null) return null;

    const selfPid = this.#deps.selfPid ?? process.pid;
    const loopBusyMs =
      this.#deps.loopBusyMs ?? (() => performance.eventLoopUtilization().active);
    const asked = { atMs: Date.now(), loopBusyMs: loopBusyMs() };
    const table = await (this.#deps.runPsSnapshot ?? defaultRunPsSnapshot)(signal);
    if (table === null) return null;
    const nowMs =
      input.nowMs ??
      psLookedAtMs(
        table.find((row) => row.pid === selfPid),
        this.#deps.selfStartedAtMs ?? performance.timeOrigin,
        asked,
        loopBusyMs(),
      );
    const psRows = table.filter((row) => row.pid !== selfPid);

    const previousAtMs = this.#lastObservedAtMs;
    const gapSeconds =
      previousAtMs === null ? null : (nowMs - previousAtMs) / 1_000;
    const baseline =
      gapSeconds === null ||
      gapSeconds <= 0 ||
      gapSeconds > (input.maxGapSeconds ?? DEFAULT_MAX_GAP_SECONDS);
    const dtSeconds = baseline ? 0 : gapSeconds!;
    this.#lastObservedAtMs = nowMs;

    // Stabilize `startedAtMs` across 1-second `etime` rounding jitter for live PIDs.
    const livePids = new Set<number>();
    const priorCpu = new Map(this.#cpuSecondsByPid);
    this.#cpuSecondsByPid.clear();
    const processes: TickProcess[] = psRows.map((psRow) => {
      livePids.add(psRow.pid);
      let row = { ...psRow, startedAtMs: Math.max(0, nowMs - psRow.elapsedSeconds * 1_000) };
      const priorStart = this.#canonicalStartByPid.get(row.pid);
      const sameInstance =
        priorStart !== undefined &&
        sameProcessInstance(row.pid, priorStart, row.pid, row.startedAtMs);
      if (sameInstance) {
        row = { ...row, startedAtMs: priorStart };
      } else {
        this.#canonicalStartByPid.set(row.pid, row.startedAtMs);
      }
      this.#cpuSecondsByPid.set(row.pid, row.cpuSeconds);
      let coreSeconds = 0;
      if (!baseline) {
        const before = sameInstance ? priorCpu.get(row.pid) : undefined;
        if (before !== undefined) {
          coreSeconds = Math.max(0, row.cpuSeconds - before);
        } else if (row.startedAtMs >= previousAtMs! - ETIME_ROUNDING_MS) {
          // Started after the previous sample, so all of its CPU is this interval's.
          coreSeconds = row.cpuSeconds;
        }
        // Otherwise it was alive but unseen last tick: no baseline, no claim.
      }
      coreSeconds = Math.min(coreSeconds, dtSeconds * hardware.logicalCores);
      return {
        ...row,
        coreSeconds,
        cpuCores: dtSeconds > 0 ? coreSeconds / dtSeconds : 0,
      };
    });

    // Prune dead PIDs from caches so memory stays strictly O(live processes).
    for (const pid of this.#canonicalStartByPid.keys()) {
      if (!livePids.has(pid)) this.#canonicalStartByPid.delete(pid);
    }
    if (baseline) return null;
    for (const [pid, cached] of this.#cwdCache) {
      const canonicalStart = this.#canonicalStartByPid.get(pid);
      if (
        canonicalStart === undefined ||
        !sameProcessInstance(pid, cached.startedAtMs, pid, canonicalStart)
      ) {
        this.#cwdCache.delete(pid);
      }
    }
    for (const [pid, sticky] of this.#stickySessionByPid) {
      const canonicalStart = this.#canonicalStartByPid.get(pid);
      if (
        canonicalStart === undefined ||
        !sameProcessInstance(pid, sticky.startedAtMs, pid, canonicalStart)
      ) {
        this.#stickySessionByPid.delete(pid);
      }
    }

    const procByPid = new Map<number, TickProcess>();
    for (const proc of processes) procByPid.set(proc.pid, proc);

    // Only adapters declared joinable in MACHINE_PROCESS_JOIN may link sessions
    // to processes; any other adapter's work counts as unlogged load in its repo.
    const joinableSessions = activeSessions.filter((session) =>
      canJoinSessionProcesses(session.agent),
    );
    const sessionById = new Map<string, ActiveLoggedSession>();
    for (const session of joinableSessions) sessionById.set(session.sessionId, session);

    // Build initial bound-host-PID map (`pid -> { sessionId, startedAtMs }`).
    const hostPidToSession = new Map<number, { sessionId: string; startedAtMs: number }>();
    const boundSessionIds = new Set<string>();
    for (const binding of sessionPids) {
      if (!sessionById.has(binding.sessionId)) continue;
      const liveProc = procByPid.get(binding.pid);
      if (
        liveProc !== undefined &&
        sameProcessInstance(binding.pid, binding.startedAtMs, liveProc.pid, liveProc.startedAtMs)
      ) {
        hostPidToSession.set(liveProc.pid, {
          sessionId: binding.sessionId,
          startedAtMs: liveProc.startedAtMs,
        });
        boundSessionIds.add(binding.sessionId);
      }
    }

    // Step 1: Discover unbound rollout-holder sessions via open rollout file descriptors first.
    const discoveredSessionPids: SessionPidBinding[] = [];
    const unboundCodexSessions = joinableSessions.filter(
      (s) =>
        MACHINE_PROCESS_JOIN[s.agent] === "rollout-holder" &&
        s.endedAtMs === null &&
        !boundSessionIds.has(s.sessionId),
    );
    if (unboundCodexSessions.length > 0) {
      const rolloutMap = (
        this.#deps.readActiveCodexRolloutPaths ??
        (() => defaultReadActiveCodexRolloutPaths(codexTailStatePath()))
      )();
      const pathToSession = new Map<string, ActiveLoggedSession>();
      for (const session of unboundCodexSessions) {
        const rolloutPath = rolloutMap.get(session.sessionId);
        if (rolloutPath) pathToSession.set(rolloutPath, session);
      }
      if (pathToSession.size > 0) {
        const openByPath = await (
          this.#deps.lookupOpenFilePids ?? defaultLookupOpenFilePids
        )([...pathToSession.keys()], signal);
        for (const [rolloutPath, pids] of openByPath ?? []) {
          const session = pathToSession.get(rolloutPath);
          if (!session) continue;
          const candidatePids = [...pids].filter((p) => p !== selfPid && procByPid.has(p));
          if (candidatePids.length === 1) {
            const proc = procByPid.get(candidatePids[0]!)!;
            const discovered: SessionPidBinding = {
              sessionId: session.sessionId,
              pid: proc.pid,
              startedAtMs: proc.startedAtMs,
              source: "rollout-fd",
            };
            discoveredSessionPids.push(discovered);
            hostPidToSession.set(proc.pid, {
              sessionId: session.sessionId,
              startedAtMs: proc.startedAtMs,
            });
            boundSessionIds.add(session.sessionId);
          }
        }
      }
    }

    // Helper: walk ancestor chain in `procByPid` (cycle-safe, bounded to 32 hops).
    const ancestorsOf = (startPid: number): TickProcess[] => {
      const chain: TickProcess[] = [];
      const visited = new Set<number>();
      let cursor = startPid;
      for (let hop = 0; hop < 32; hop += 1) {
        if (cursor <= 1 || visited.has(cursor)) break;
        visited.add(cursor);
        const proc = procByPid.get(cursor);
        if (proc === undefined) break;
        chain.push(proc);
        cursor = proc.ppid;
      }
      return chain;
    };

    // Identify preliminary session-tree membership before cwd lookup so session
    // children are included and unbound Codex root processes can be matched by cwd.
    const preliminarySessionOf = (proc: TickProcess): string | null => {
      const sticky = this.#stickySessionByPid.get(proc.pid);
      if (sticky && sessionById.has(sticky.sessionId)) return sticky.sessionId;
      for (const anc of ancestorsOf(proc.pid)) {
        const host = hostPidToSession.get(anc.pid);
        if (host !== undefined) {
          const session = sessionById.get(host.sessionId);
          if (
            session &&
            proc.startedAtMs >= session.startedAtMs - 15_000 &&
            (session.endedAtMs === null || proc.startedAtMs <= session.endedAtMs + 5_000)
          ) {
            return session.sessionId;
          }
        }
      }
      return null;
    };

    // Step 2: Select bounded uncached candidate PIDs for `cwd` lookup.
    const hostCommandsNeedingCwd = new Set<string>();
    for (const session of joinableSessions) {
      const hostCommand = HOST_COMMAND_BY_AGENT[session.agent];
      if (hostCommand !== undefined && !boundSessionIds.has(session.sessionId)) {
        hostCommandsNeedingCwd.add(hostCommand);
      }
    }
    const uncachedCandidates = processes
      .filter((proc) => {
        if (proc.isSystemDaemon || proc.pid <= 1) return false;
        // The last answer stands until there is a new one: a process that is idle by
        // now, and so not asked for again, can lead a command whose work others do.
        const known = this.#cwdCache.get(proc.pid);
        if (known !== undefined && nowMs - known.cachedAtMs <= CWD_CACHE_TTL_MS) return false;
        if (hostCommandsNeedingCwd.has(proc.command)) return true;
        if (preliminarySessionOf(proc) !== null) return false; // Session already supplies repoId!
        return (
          proc.cpuCores >= CANDIDATE_MIN_CPU_CORES ||
          proc.rssBytes >= CANDIDATE_MIN_RSS_BYTES
        );
      })
      .sort((a, b) => b.cpuCores - a.cpuCores || b.rssBytes - a.rssBytes)
      .slice(0, MAX_CWD_LOOKUPS_PER_TICK);

    if (uncachedCandidates.length > 0) {
      const platformName = (this.#deps.platform ?? osPlatform)();
      const lookupCwds =
        this.#deps.lookupProcessCwds ??
        (platformName === "linux" ? defaultLookupCwdsLinux : defaultLookupCwdsDarwin);
      const queriedPids = uncachedCandidates.map((p) => p.pid);
      const foundCwds = await lookupCwds(queriedPids, signal);
      // Nothing is remembered of a lookup nobody answered, so the next tick asks
      // again. A process that was looked for and has no folder to show is not
      // looked for again for five minutes, like any other.
      if (foundCwds !== null) {
        for (const proc of uncachedCandidates) {
          this.#cwdCache.set(proc.pid, {
            startedAtMs: proc.startedAtMs,
            cwd: foundCwds.get(proc.pid) ?? null,
            cachedAtMs: nowMs,
          });
        }
      }
    }

    // Step 3: Resolve candidate `cwd` paths to `{ repoId, project }` via ledger + bounded git fallback.
    const ledger = (
      this.#deps.loadLedger ??
      (() => loadRepoIdentityLedger().ledger)
    )();
    const neverRepos = neverRepoIdsIn(ledger);
    const pathExists = this.#deps.pathExists ?? existsSync;
    const resolveGitDir = this.#deps.resolveGitDirIdentity ??
      ((gitRoot: string, stop: AbortSignal) => awaitSteps(locateFolder(gitRoot, stop, () => true)));
    const gitStop = signal ?? new AbortController().signal;
    let gitResolvesThisTick = 0;

    const resolveCwdRepo = async (
      cwd: string | null | undefined,
    ): Promise<{ repoId: string; project: string } | null> => {
      if (!cwd) return null;
      const fromLedger = matchPathInRepoLedger(cwd, ledger, neverRepos);
      if (fromLedger !== null) return fromLedger;

      if (this.#gitRootCache.has(cwd)) {
        return this.#gitRootCache.get(cwd) ?? null;
      }

      const gitTop = findEnclosingGitToplevel(cwd, pathExists);
      if (gitTop === null) {
        if (this.#gitRootCache.size >= DIR_REPO_CACHE_MAX) this.#gitRootCache.clear();
        this.#gitRootCache.set(cwd, null);
        return null;
      }
      if (this.#gitRootCache.has(gitTop)) {
        const hit = this.#gitRootCache.get(gitTop) ?? null;
        this.#gitRootCache.set(cwd, hit);
        return hit;
      }
      if (gitResolvesThisTick >= MAX_GIT_RESOLVES_PER_TICK) return null;
      gitResolvesThisTick += 1;

      const resolved = await resolveGitDir(gitTop, gitStop);
      if (resolved === null) return null;
      // Same fold the overview applies to an unanchored repo id.
      const value = neverRepos.has(resolved.repoId)
        ? { repoId: NON_REPO_PROJECT_ID, project: NON_REPO_PROJECT_LABEL }
        : { repoId: resolved.repoId, project: resolved.repoLabel };
      if (this.#gitRootCache.size >= DIR_REPO_CACHE_MAX) this.#gitRootCache.clear();
      this.#gitRootCache.set(gitTop, value);
      this.#gitRootCache.set(cwd, value);
      return value;
    };

    // Step 4: Fallback host-PID discovery by a unique `(repoId, root host process)`
    // match, for sessions whose hook or rollout never bound a pid (a session that
    // opened before this collector version, or a Codex rollout nobody holds open).
    for (const [agent, hostCommand] of Object.entries(HOST_COMMAND_BY_AGENT)) {
      if (!canJoinSessionProcesses(agent)) continue;
      const unbound = joinableSessions.filter(
        (s) => s.agent === agent && s.endedAtMs === null && !boundSessionIds.has(s.sessionId),
      );
      if (unbound.length === 0) continue;
      const procsByRepo = new Map<string, TickProcess[]>();
      for (const proc of processes) {
        if (proc.command !== hostCommand || hostPidToSession.has(proc.pid)) continue;
        if (procByPid.get(proc.ppid)?.command === hostCommand) continue;
        const repo = await resolveCwdRepo(this.#cwdCache.get(proc.pid)?.cwd);
        if (!repo) continue;
        const list = procsByRepo.get(repo.repoId) ?? [];
        list.push(proc);
        procsByRepo.set(repo.repoId, list);
      }
      const sessionsByRepo = new Map<string, ActiveLoggedSession[]>();
      for (const session of unbound) {
        const list = sessionsByRepo.get(session.repoId) ?? [];
        list.push(session);
        sessionsByRepo.set(session.repoId, list);
      }
      // Strict 1-to-1: never guess when two sessions or two host processes share a repo.
      for (const [repoId, sessionsInRepo] of sessionsByRepo) {
        const procsInRepo = procsByRepo.get(repoId) ?? [];
        if (sessionsInRepo.length !== 1 || procsInRepo.length !== 1) continue;
        const session = sessionsInRepo[0]!;
        const proc = procsInRepo[0]!;
        discoveredSessionPids.push({
          sessionId: session.sessionId,
          pid: proc.pid,
          startedAtMs: proc.startedAtMs,
          source: "proc-cwd",
        });
        hostPidToSession.set(proc.pid, {
          sessionId: session.sessionId,
          startedAtMs: proc.startedAtMs,
        });
        boundSessionIds.add(session.sessionId);
      }
    }

    // Step 5: Finalize per-process attribution (session-joined vs unlogged repo vs unattributed)
    // and roll up into command groups.
    const projectMap = new Map<string, ObservedTickProjectSlice>();
    const agentMap = new Map<string, ObservedTickAgentSlice>();
    const groupMap = new Map<string, AttributedCommandGroup>();
    let unattributedCores = 0;
    let unattributedCoreSeconds = 0;

    /**
     * The nearest of a process and its ancestors that leads an open run. A process
     * stays with that run when other rules would name another leader by now, as when
     * the session ends in which the command was started.
     */
    const leaderOfOpenRun = (
      chain: readonly TickProcess[],
      repoId: string | null,
    ): TickProcess | undefined =>
      chain.find((proc) => {
        const open = this.#heavyRuns.get(runIdOf(proc));
        if (open === undefined) return false;
        // A program outside every project, or a host, does not own what it starts.
        if (open.repoId === null || COMMAND_HOSTS.has(open.command)) return false;
        return repoId === null || open.sessionId !== null || open.repoId === repoId;
      });

    /** Count a process with the command its leader stands for. */
    const addToGroup = (
      proc: TickProcess,
      leader: TickProcess,
      owner: Pick<AttributedCommandGroup, "sessionId" | "agent" | "repoId" | "project">,
    ): void => {
      const groupKey = runIdOf(leader);
      let group = groupMap.get(groupKey);
      if (group === undefined) {
        group = {
          groupKey,
          leaderPid: leader.pid,
          leaderStartedAtMs: leader.startedAtMs,
          command: leader.command,
          cpuCores: 0,
          coreSeconds: 0,
          rssBytes: 0,
          processCount: 0,
          ...owner,
        };
        groupMap.set(groupKey, group);
      }
      group.cpuCores += proc.cpuCores;
      group.coreSeconds += proc.coreSeconds;
      group.rssBytes += proc.rssBytes;
      group.processCount += 1;
    };

    const getProjectSlice = (repoId: string, project: string): ObservedTickProjectSlice => {
      let slice = projectMap.get(repoId);
      if (slice === undefined) {
        slice = {
          repoId,
          project,
          loggedCoreSeconds: 0,
          unloggedCoreSeconds: 0,
          loggedCores: 0,
          unloggedCores: 0,
          memoryBytes: 0,
        };
        projectMap.set(repoId, slice);
      }
      return slice;
    };

    for (const proc of processes) {
      if (proc.pid <= 1) continue;
      const chain = ancestorsOf(proc.pid); // [proc, parent, ..., top]

      // Determine session join via host ancestor or sticky reparenting cache.
      let joinedSession: ActiveLoggedSession | null = null;
      let hostAncestorIndex = -1;
      for (let i = 0; i < chain.length; i += 1) {
        const anc = chain[i]!;
        const bound = hostPidToSession.get(anc.pid);
        if (bound !== undefined) {
          const candidate = sessionById.get(bound.sessionId);
          if (
            candidate &&
            proc.startedAtMs >= candidate.startedAtMs - 15_000 &&
            (candidate.endedAtMs === null || proc.startedAtMs <= candidate.endedAtMs + 5_000)
          ) {
            joinedSession = candidate;
            hostAncestorIndex = i;
            break;
          }
        }
      }
      if (joinedSession === null) {
        const sticky = this.#stickySessionByPid.get(proc.pid);
        if (sticky !== undefined) {
          const candidate = sessionById.get(sticky.sessionId);
          if (candidate !== undefined) {
            joinedSession = candidate;
          }
        }
      } else {
        this.#stickySessionByPid.set(proc.pid, {
          startedAtMs: proc.startedAtMs,
          sessionId: joinedSession.sessionId,
        });
      }

      if (joinedSession !== null) {
        const isNonRepo =
          joinedSession.repoId === NON_REPO_PROJECT_ID ||
          neverRepos.has(joinedSession.repoId);
        const repoId = isNonRepo ? NON_REPO_PROJECT_ID : joinedSession.repoId;
        const project = isNonRepo ? NON_REPO_PROJECT_LABEL : joinedSession.project;

        const projSlice = getProjectSlice(repoId, project);
        projSlice.loggedCores += proc.cpuCores;
        projSlice.loggedCoreSeconds += proc.coreSeconds;
        projSlice.memoryBytes += proc.rssBytes;

        let agentSlice = agentMap.get(joinedSession.agent);
        if (agentSlice === undefined) {
          agentSlice = {
            agent: joinedSession.agent,
            coreSeconds: 0,
            cores: 0,
            memoryBytes: 0,
          };
          agentMap.set(joinedSession.agent, agentSlice);
        }
        agentSlice.cores += proc.cpuCores;
        agentSlice.coreSeconds += proc.coreSeconds;
        agentSlice.memoryBytes += proc.rssBytes;

        // Command leader under the host agent: walk from just below `hostAncestorIndex`
        // down toward `proc`, picking the highest non-shell, non-host-agent process.
        // If `proc` IS the host agent itself or only shells sit above it, skip command
        // grouping for the bare shell/host unless a child command leader exists.
        if (hostAncestorIndex === 0 || proc.isShellWrapper) {
          continue;
        }
        let leader = proc;
        // Above the host when it is still an ancestor; otherwise (the tree was
        // reparented) the highest ancestor already joined to this session, so a
        // suite whose shell exited keeps one leader instead of splitting.
        let top = hostAncestorIndex - 1;
        if (hostAncestorIndex < 0) {
          for (let i = chain.length - 1; i >= 0; i -= 1) {
            if (this.#stickySessionByPid.get(chain[i]!.pid)?.sessionId === joinedSession.sessionId) {
              top = i;
              break;
            }
          }
        }
        for (let i = top; i >= 0; i -= 1) {
          const candidate = chain[i]!;
          if (!candidate.isShellWrapper && !COMMAND_HOSTS.has(candidate.command)) {
            leader = candidate;
            break;
          }
        }
        addToGroup(proc, leaderOfOpenRun(chain.slice(0, top + 1), null) ?? leader, {
          sessionId: joinedSession.sessionId,
          agent: joinedSession.agent,
          repoId,
          project,
        });
        continue;
      }

      // Unlogged process: attribute to project by cwd (or ancestor's cached cwd if in a pool).
      let resolvedRepo: { repoId: string; project: string } | null = null;
      for (const anc of chain) {
        const known = this.#cwdCache.get(anc.pid);
        // A shell leads no command, and by now it can be in any other folder.
        if (anc.isShellWrapper && known && nowMs - known.cachedAtMs > CWD_CACHE_TTL_MS) continue;
        const cwd = known?.cwd;
        if (cwd) {
          resolvedRepo = await resolveCwdRepo(cwd);
          if (resolvedRepo !== null) break;
        }
      }

      if (resolvedRepo !== null) {
        const projSlice = getProjectSlice(resolvedRepo.repoId, resolvedRepo.project);
        projSlice.unloggedCores += proc.cpuCores;
        projSlice.unloggedCoreSeconds += proc.coreSeconds;
        projSlice.memoryBytes += proc.rssBytes;

        if (!proc.isShellWrapper && ! proc.isSystemDaemon) {
          // Highest non-shell ancestor in the same repo becomes the command leader.
          let leader = proc;
          for (let i = chain.length - 1; i >= 0; i -= 1) {
            const anc = chain[i]!;
            if (anc.isShellWrapper || anc.isSystemDaemon) continue;
            if (COMMAND_HOSTS.has(anc.command)) continue;
            const ancRepo = await resolveCwdRepo(this.#cwdCache.get(anc.pid)?.cwd);
            if (ancRepo?.repoId === resolvedRepo.repoId) {
              leader = anc;
              break;
            }
          }
          addToGroup(proc, leaderOfOpenRun(chain, resolvedRepo.repoId) ?? leader, {
            sessionId: null,
            agent: null,
            ...resolvedRepo,
          });
        }
      } else {
        // Outside any git repository (OS, browser, editor GPU, standalone model server).
        unattributedCores += proc.cpuCores;
        unattributedCoreSeconds += proc.coreSeconds;
        if (!proc.isSystemDaemon && !proc.isShellWrapper) {
          // Roll identical helper descriptors (e.g. `chrome:renderer`) under their root parent.
          let leader = proc;
          for (let i = chain.length - 1; i >= 0; i -= 1) {
            const anc = chain[i]!;
            if (!anc.isSystemDaemon && anc.command === proc.command) {
              leader = anc;
              break;
            }
          }
          addToGroup(proc, leaderOfOpenRun(chain, null) ?? leader, {
            sessionId: null,
            agent: null,
            repoId: null,
            project: null,
          });
        }
      }
    }

    // Step 6: Update multi-tick heavy command episodes.
    // "Past one full set of cores" (saturated) and "already full" (the start fact)
    // are both measured at exactly 1x logical cores. The full_machine watch applies
    // the user's multiplier at evaluation time, so a stored fact never depends on
    // a setting that can change later.
    const saturated = loadSample.load1m > hardware.logicalCores;
    const machineFull = loadSample.load1m >= hardware.logicalCores;
    const newlyStartedHeavyCommands: TrackedHeavyCommandRun[] = [];
    const seenGroupKeys = new Set<string>();

    for (const group of groupMap.values()) {
      const existing = this.#heavyRuns.get(group.groupKey);
      if (existing !== undefined) {
        seenGroupKeys.add(group.groupKey);
        fillOwner(existing, group);
        existing.lastSeenAtMs = nowMs;
        existing.endedAtMs = null;
        existing.observedSeconds += dtSeconds;
        existing.coreSeconds += group.coreSeconds;
        existing.peakCores = Math.max(existing.peakCores, group.cpuCores);
        existing.peakMemoryBytes = Math.max(existing.peakMemoryBytes, group.rssBytes);
        existing.avgCores = existing.coreSeconds / existing.observedSeconds;
        if (saturated) existing.ranDuringSaturation = true;
        continue;
      }

      if (!isHeavyGroup(group.cpuCores, group.rssBytes)) continue;

      seenGroupKeys.add(group.groupKey);
      // A command counts as STARTING into the current load only when its leader
      // process began within the last couple of ticks; a daemon that boots into
      // an hours-old process records the run but claims nothing about its start.
      const startedRecently =
        nowMs - group.leaderStartedAtMs <= Math.max(60_000, dtSeconds * 2_500);

      const created: TrackedHeavyCommandRun = {
        id: group.groupKey,
        leaderPid: group.leaderPid,
        command: group.command,
        startedAtMs: group.leaderStartedAtMs,
        lastSeenAtMs: nowMs,
        endedAtMs: null,
        observedSeconds: dtSeconds,
        coreSeconds: group.coreSeconds,
        avgCores: group.cpuCores,
        peakCores: group.cpuCores,
        peakMemoryBytes: group.rssBytes,
        ranDuringSaturation: saturated,
        startedIntoFullMachine: startedRecently && machineFull,
        load1mAtStart: startedRecently ? loadSample.load1m : null,
        repoId: group.repoId,
        project: group.project,
        sessionId: group.sessionId,
        agent: group.agent,
      };
      this.#heavyRuns.set(group.groupKey, created);
      if (startedRecently) {
        newlyStartedHeavyCommands.push({ ...created });
      }
    }

    // Close heavy runs whose leader process exited, which another process can have the pid
    // of since, and prune runs ended > 2 hours ago from memory. One closed here stays for
    // this tick however long ago it ended, because its end is not on the event log yet.
    for (const [key, run] of this.#heavyRuns) {
      if (run.endedAtMs === null) {
        if (!seenGroupKeys.has(key) && this.#canonicalStartByPid.get(run.leaderPid) !== run.startedAtMs) {
          run.endedAtMs = run.lastSeenAtMs;
        }
      } else if (nowMs - run.endedAtMs > 2 * 3_600_000) {
        this.#heavyRuns.delete(key);
      }
    }

    return {
      observedAtMs: nowMs,
      dtSeconds,
      hardware,
      load1m: loadSample.load1m,
      load5m: loadSample.load5m,
      load15m: loadSample.load15m,
      swapUsedBytes: loadSample.swapUsedBytes,
      swapTotalBytes: loadSample.swapTotalBytes,
      saturated,
      byProject: [...projectMap.values()],
      byAgent: [...agentMap.values()],
      unattributedCoreSeconds,
      unattributedCores,
      commandGroups: [...groupMap.values()],
      newlyStartedHeavyCommands,
      heavyCommands: [...this.#heavyRuns.values()].map((r) => ({ ...r })),
      discoveredSessionPids,
      processes: processes.map(
        ({
          pid,
          ppid,
          cpuSeconds,
          rssBytes,
          elapsedSeconds,
          startedAtMs,
          command,
          isSystemDaemon,
          isShellWrapper,
        }) => ({
          pid,
          ppid,
          cpuSeconds,
          rssBytes,
          elapsedSeconds,
          startedAtMs,
          command,
          isSystemDaemon,
          isShellWrapper,
        }),
      ),
    };
  }
}
