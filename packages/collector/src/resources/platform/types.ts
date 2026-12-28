/**
 * The questions a platform adapter answers for the resource ledger (ADR 011
 * decision 5). The general model never names APFS, lsof, or /proc; only the
 * adapters do. A question an adapter cannot answer returns null, and the
 * classifier treats null as `unverified`.
 *
 * Every answer is observational: nothing here opens a file's contents,
 * follows a symlink, signals a process, or writes anywhere.
 */
import { sep } from "node:path";
import { foldedUnremembered, matchKey } from "../protection.ts";
import type { ResourceBytesBasis } from "../model.ts";
import type { ListeningPort } from "./lsof.ts";
import type { WalkResult, WalkState } from "./walker.ts";

export type { ListeningPort } from "./lsof.ts";
export type { TreeMeasure, WalkResult, WalkState } from "./walker.ts";

/** One process, content-free: no arguments, no environment. */
export interface ProcessRecord {
  pid: number;
  ppid: number;
  uid: number;
  /** Start time from elapsed seconds; compare with `sameProcessInstance`. */
  startedAtMs: number;
  /** Sanitized command descriptor (MACHINE_COMMAND_DESCRIPTOR_PATTERN). */
  command: string;
  rssBytes: number;
  /** A shell (tool calls run through one); judged from its arguments, which are not kept. */
  shell: boolean;
  /** A stdio MCP server of a live session host (capacity-processes matcher). */
  stdioMcpServer: boolean;
}

/** One snapshot of the user's processes and the paths they hold. Local only. */
export interface ProcessSnapshot {
  takenAtMs: number;
  processes: ProcessRecord[];
  cwd: Map<number, string>;
  /**
   * A working directory's other readings, where the snapshot could not tell
   * one name from another (lsof's caret notation). Every matching site tests
   * them as it tests `cwd`; labels use `cwd`.
   */
  cwdAlso?: Map<number, string[]>;
  /** Executable and mapped program text. */
  text: Map<number, string[]>;
  open: Map<number, string[]>;
}

export type ProcessUseKind = "cwd" | "text" | "open";

export interface ProcessUse {
  pid: number;
  startedAtMs: number | null;
  command: string | null;
  how: ProcessUseKind[];
}

export interface SyncState {
  /** True when removal would propagate through iCloud; null when unknown. */
  synced: boolean | null;
}

export interface MeasureOptions {
  /** Wall time this call may spend, in ms. Zero reads one directory. */
  budgetMs: number;
  /** A previous call's unfinished state, to resume. */
  resume?: WalkState | null;
}

/**
 * Asked once by a process table read, with every row ps read (every user's
 * processes, before a snapshot keeps its own) and none yet marked: the pids
 * of the session hosts running among them. Only a direct child of one of
 * those can be a stdio MCP server.
 */
export type SessionHostsQuestion = (table: readonly ProcessRecord[]) => ReadonlySet<number>;

export interface SnapshotOptions {
  timeoutMs: number;
  /** Which of the processes read are live session hosts, so stdio MCP servers can be named; without it none is one. */
  sessionHosts?: SessionHostsQuestion;
  /** Restrict to these pids (tests, and the runner's re-check of one item). */
  pids?: readonly number[];
  /** Keep only text and open-file names under these roots, compared folded as `processesUnder` compares them. */
  underRoots?: readonly string[];
}

/** One root to measure, and a previous call's unfinished state for it. */
export interface MeasureItem {
  path: string;
  resume?: WalkState | null;
}

export interface PlatformAdapter {
  readonly platform: "darwin" | "linux";
  /** How this adapter's private sizes are measured. */
  readonly bytesBasis: ResourceBytesBasis;
  /** Walk a directory (or measure a file) within the budget. Null on failure. */
  measureTree(path: string, options: MeasureOptions): Promise<WalkResult | null>;
  /**
   * Measure roots in order in one call until the budget runs out; the first
   * root always gets at least one directory. The result holds one entry per
   * root reached (null for a root that could not be read), so a shorter array
   * means the rest wait. Null when the call itself failed.
   */
  measureMany(items: readonly MeasureItem[], options: { budgetMs: number }): Promise<Array<WalkResult | null> | null>;
  processSnapshot(options: SnapshotOptions): Promise<ProcessSnapshot | null>;
  listeningPorts(options: { timeoutMs: number; pids?: readonly number[] }): Promise<ListeningPort[] | null>;
  birthTimeMs(path: string): number | null;
  volumeSpace(path: string): { totalBytes: number; freeBytes: number } | null;
  syncState(path: string): Promise<SyncState>;
  /**
   * Folders whose reading could raise an OS privacy prompt or reach another
   * app's private data. Never read, whatever lives inside.
   */
  isPrivacyProtected(path: string): boolean;
}

/** How an adapter reads the process table; injectable for tests. */
export type ProcessTableReader = (
  timeoutMs: number,
  nowMs: number,
  pids?: readonly number[],
  sessionHosts?: SessionHostsQuestion,
  signal?: AbortSignal,
) => Promise<ProcessRecord[] | null>;

/**
 * True when `path` is `root` or inside it. Both must be normalized absolute
 * paths. Exact: labels and attribution compare names as stored.
 */
export function isWithin(path: string, root: string): boolean {
  if (root === sep) return path.startsWith(sep);
  return path === root || path.startsWith(root + sep);
}

/** A snapshot's names, folded: the name at each index is held by that pid, in that way. */
export interface FoldedSnapshot {
  readonly pids: readonly number[];
  readonly hows: readonly ProcessUseKind[];
  /** Folded as protection.ts `folded` folds: working directories (and their other readings), then program text, then open files. */
  readonly keys: readonly string[];
}

const FOLDED_SNAPSHOTS = new WeakMap<ProcessSnapshot, FoldedSnapshot>();

/**
 * Every name a snapshot holds, folded once for that snapshot, however many
 * rows and groups compare against it. A snapshot is not changed once taken.
 */
export function foldedSnapshot(snapshot: ProcessSnapshot): FoldedSnapshot {
  let held = FOLDED_SNAPSHOTS.get(snapshot);
  if (held === undefined) {
    const pids: number[] = [];
    const hows: ProcessUseKind[] = [];
    const keys: string[] = [];
    const add = (pid: number, how: ProcessUseKind, name: string) => {
      pids.push(pid);
      hows.push(how);
      keys.push(foldedUnremembered(name));
    };
    for (const [pid, cwd] of snapshot.cwd) add(pid, "cwd", cwd);
    for (const [pid, names] of snapshot.cwdAlso ?? []) for (const name of names) add(pid, "cwd", name);
    for (const [pid, names] of snapshot.text) for (const name of names) add(pid, "text", name);
    for (const [pid, names] of snapshot.open) for (const name of names) add(pid, "open", name);
    held = { pids, hows, keys };
    FOLDED_SNAPSHOTS.set(snapshot, held);
  }
  return held;
}

/**
 * Which processes have a working directory, program text, or an open file
 * under `path`. Compared folded (protection.ts `folded`), on every platform and
 * volume: another case or Unicode form of the path holds it too, since a
 * process counted inside only holds a row back.
 */
export function processesUnder(snapshot: ProcessSnapshot, path: string): ProcessUse[] {
  const root = matchKey(path);
  const { pids, hows, keys } = foldedSnapshot(snapshot);
  const byPid = new Map<number, Set<ProcessUseKind>>();
  for (let index = 0; index < keys.length; index += 1) {
    if (!isWithin(keys[index]!, root)) continue;
    const pid = pids[index]!;
    let set = byPid.get(pid);
    if (set === undefined) {
      set = new Set();
      byPid.set(pid, set);
    }
    set.add(hows[index]!);
  }
  const processes = new Map(snapshot.processes.map((p) => [p.pid, p]));
  return [...byPid.entries()]
    .sort(([a], [b]) => a - b)
    .map(([pid, how]) => ({
      pid,
      startedAtMs: processes.get(pid)?.startedAtMs ?? null,
      command: processes.get(pid)?.command ?? null,
      how: [...how].sort(),
    }));
}

