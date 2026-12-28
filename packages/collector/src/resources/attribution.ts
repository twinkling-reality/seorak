/**
 * Attribution and owner state (ADR 011 decision 3). How Seorak knows who made
 * a resource, strongest evidence first, and what that session's state is now.
 * Pure: the scanner gathers the evidence (one process snapshot, the history's
 * sessions and command runs, one folder listing) and these decide.
 *
 * `recorded`: the agent's own files name the path. Today that is Claude
 *   Code's per-project transcript folder, whose name encodes the working
 *   directory and whose `<sessionId>.jsonl` names the sessions; the listing
 *   is read, never a file.
 * `declared`: never claimed here. There is no `seorak emit resource` ingest
 *   yet, and a guess must never look like a declaration.
 * `lineage`: a process in a live session host's tree had its working
 *   directory, program text, or an open file inside the path, or is the row.
 * `correlated`: born while exactly one heavy command ran, in one project.
 * `pattern` and `none`: set at discovery.
 *
 * An owner, once found, stays: equal or stronger evidence replaces it, weaker
 * never does. Only its state is refreshed every cycle. `archived` is never
 * reported: no adapter has evidence of it yet.
 */
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { IDLE_THRESHOLD_MS, type ResourceAttribution, type ResourceOwnerState } from "@seorak/types";
import { SESSION_ID_SHAPE } from "../adapters/types.ts";
import type { ProcessSnapshot } from "./platform/types.ts";
import type { CommandWindow, SessionView } from "./sessions.ts";
import type { ResourceRecord } from "./store.ts";
import { claudeProjectFolderName } from "./tools/index.ts";

export const ATTRIBUTION_STRENGTH: Readonly<Record<ResourceAttribution, number>> = {
  recorded: 5,
  declared: 4,
  lineage: 3,
  correlated: 2,
  pattern: 1,
  none: 0,
};

export type ResourceOwner = ResourceRecord["owner"];

/** Stronger or equal evidence replaces the owner; weaker never does. */
export function preferOwner(current: ResourceOwner, candidate: ResourceOwner): ResourceOwner {
  return ATTRIBUTION_STRENGTH[candidate.attribution] >= ATTRIBUTION_STRENGTH[current.attribution] ? candidate : current;
}

/** What the process snapshot said about session hosts; null when there was no snapshot. */
export interface HostLiveness {
  /** Sessions whose recorded host process is running (same pid, same start). */
  live: ReadonlySet<string>;
  /** Sessions with a recorded host process at all. */
  bound: ReadonlySet<string>;
}

/**
 * live: its host is alive, whatever the history holds for the session (a host
 * is recorded at the session's start, and the history may not hold it yet or
 * may not trust its stored times), or it acted inside the idle threshold.
 * ended: it recorded an end, or its recorded host is gone, and it is not live.
 * unknown: no owner, a session the history does not hold and whose host is not
 * seen running, or no evidence either way. Without a snapshot, a live owner
 * stays live until an event says otherwise.
 */
export function ownerState(
  sessionId: string | null,
  session: SessionView | undefined,
  hosts: HostLiveness | null,
  nowMs: number,
  previous: ResourceOwnerState,
): ResourceOwnerState {
  if (sessionId === null) return "unknown";
  if (hosts?.live.has(sessionId) === true) return "live";
  if (session === undefined) return "unknown";
  if (nowMs - session.lastEventAtMs < IDLE_THRESHOLD_MS) return "live";
  if (hosts === null) {
    if (previous === "live") return "live";
    return session.endedAtMs !== null ? "ended" : previous;
  }
  if (session.endedAtMs !== null || hosts.bound.has(sessionId)) return "ended";
  return "unknown";
}

function listNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The Claude Code sessions whose transcripts name `path`: the `<id>.jsonl`
 * files in the per-project folder its name encodes (or, for that folder
 * itself, its own). Names only, from one listing, sorted.
 */
export function recordedSessions(home: string, path: string, options: { transcriptFolder?: boolean } = {}): string[] {
  const folder = options.transcriptFolder === true ? path : join(home, ".claude", "projects", claudeProjectFolderName(path));
  return listNames(folder)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => name.slice(0, -".jsonl".length))
    .filter((id) => SESSION_ID_SHAPE.test(id))
    .sort();
}

/**
 * Of the sessions evidence names, the owner: a live one first, then the one
 * that acted last. Ids the history does not hold come last, by name.
 */
export function pickSession(
  ids: readonly string[],
  sessions: ReadonlyMap<string, SessionView>,
  isLive: (id: string) => boolean,
): string | null {
  if (ids.length === 0) return null;
  const rank = (id: string): [number, number] => {
    const view = sessions.get(id);
    if (view === undefined) return [0, 0];
    return [isLive(id) ? 2 : 1, view.lastEventAtMs];
  };
  return [...ids].sort((a, b) => {
    const [ra, ta] = rank(a);
    const [rb, tb] = rank(b);
    return rb - ra || tb - ta || (a < b ? 1 : a > b ? -1 : 0);
  })[0]!;
}

/** A stretch of time and the command runs active through all of it. */
export interface CommandSegment {
  fromMs: number;
  untilMs: number;
  active: CommandWindow[];
}

/** Cut time into stretches with a fixed set of running commands, so a birth time finds its set by search. */
export function commandSegments(commands: readonly CommandWindow[], nowMs: number): CommandSegment[] {
  const points = new Set<number>();
  for (const run of commands) {
    points.add(run.startedAtMs);
    points.add(run.endedAtMs ?? nowMs);
  }
  const sorted = [...points].sort((a, b) => a - b);
  const segments: CommandSegment[] = [];
  for (let i = 0; i + 1 < sorted.length; i += 1) {
    const fromMs = sorted[i]!;
    const untilMs = sorted[i + 1]!;
    const active = commands.filter((run) => run.startedAtMs <= fromMs && (run.endedAtMs ?? nowMs) >= untilMs);
    segments.push({ fromMs, untilMs, active });
  }
  return segments;
}

/** The one command running at `bornAtMs`, when exactly one ran and it names a project. */
export function correlatedCommand(segments: readonly CommandSegment[], bornAtMs: number): CommandWindow | null {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const segment = segments[mid]!;
    if (bornAtMs < segment.fromMs) hi = mid - 1;
    else if (bornAtMs >= segment.untilMs) lo = mid + 1;
    else return segment.active.length === 1 && segment.active[0]!.repoId !== null ? segment.active[0]! : null;
  }
  return null;
}

/** Resolves each pid to the session whose live host is it or an ancestor, remembering answers. */
function ownerResolver(snapshot: ProcessSnapshot, hostSessionByPid: ReadonlyMap<number, string>): (pid: number) => string | null {
  const parent = new Map(snapshot.processes.map((p) => [p.pid, p.ppid]));
  const known = new Map<number, string | null>();
  return (pid) => {
    const path: number[] = [];
    let current: number | undefined = pid;
    let answer: string | null = null;
    for (let hop = 0; current !== undefined && hop < 64; hop += 1) {
      const remembered = known.get(current);
      if (remembered !== undefined) {
        answer = remembered;
        break;
      }
      path.push(current);
      const session = hostSessionByPid.get(current);
      if (session !== undefined) {
        answer = session;
        break;
      }
      const next = parent.get(current);
      current = next === current ? undefined : next;
    }
    for (const seen of path) known.set(seen, answer);
    return answer;
  };
}

/** The session whose live host is `pid` or one of its ancestors. */
export function processOwner(snapshot: ProcessSnapshot, pid: number, hostSessionByPid: ReadonlyMap<number, string>): string | null {
  return ownerResolver(snapshot, hostSessionByPid)(pid);
}

/**
 * Path rows a live session's tree is working in: each process under a live
 * host, the host included, maps its working directory, program text, and
 * open files to the nearest path row that contains them.
 */
export { ownerResolver };

export function lineageOwners(
  snapshot: ProcessSnapshot,
  hostSessionByPid: ReadonlyMap<number, string>,
  pathRows: ReadonlyMap<string, string>,
): Map<string, string> {
  const out = new Map<string, string>();
  if (hostSessionByPid.size === 0 || pathRows.size === 0) return out;
  const rowFor = (file: string): string | null => {
    let current = file;
    for (let depth = 0; depth < 128; depth += 1) {
      const id = pathRows.get(current);
      if (id !== undefined) return id;
      const up = dirname(current);
      if (up === current) return null;
      current = up;
    }
    return null;
  };
  const ownerOf = ownerResolver(snapshot, hostSessionByPid);
  for (const p of snapshot.processes) {
    const session = ownerOf(p.pid);
    if (session === null) continue;
    const files = [snapshot.cwd.get(p.pid), ...(snapshot.text.get(p.pid) ?? []), ...(snapshot.open.get(p.pid) ?? [])];
    for (const file of files) {
      if (file === undefined) continue;
      const id = rowFor(file);
      if (id !== null && !out.has(id)) out.set(id, session);
    }
  }
  return out;
}
