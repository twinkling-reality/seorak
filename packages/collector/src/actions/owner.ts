/**
 * Owner liveness at the moment an item would be acted on (ADR 011 decision
 * 8c, item 4). The ledger's owner state is a scan's answer and may be hours
 * old, so the runner derives it again from the history and the process table
 * as they are now.
 *
 * The candidates are the item's recorded owner and every Claude Code session
 * recorded working at the item or anywhere below it: the `<id>.jsonl` names in
 * the `~/.claude/projects` folders whose names encode such a path. When the
 * item is itself a Claude Code project folder (its parent is
 * `~/.claude/projects`), every session whose `<id>.jsonl` it holds is a
 * candidate too: trashing the folder takes those transcripts from under a
 * session that may still run, wherever that session works. Another agent's
 * data names none of its sessions, so when an agent is given (`trash` on its
 * agent data) every session of that agent counts that has an event within
 * the idle threshold, or whose recorded host still runs; a history or process
 * table that cannot be read leaves the item `in_use_unknown`. A session of
 * that agent with no recorded host and no recent event is not seen: there the
 * 30 s quiet window (kinds.ts) is the only guard, and it sees only writes. Names and
 * times only: no transcript is opened. A folder name encodes every character
 * that is not a letter or a digit as `-`, so a name can stand for several
 * paths, and every path it could stand for counts. All of it errs toward
 * leaving the item. Sessions recorded for a folder above the item, or
 * elsewhere in its repository, are not candidates.
 *
 * How a folder matches follows Claude Code's own naming, read from Claude
 * Code 2.1.300's project-folder function: an encoded name of up to 200
 * characters is kept whole, and a longer one is cut to its first 200
 * characters, a dash, and a base-36 hash of the path. So with k the smaller of
 * the item encoding's length and 200, a folder matches when its first k
 * characters are the encoding's first k, in any case. Nothing is asked of what
 * follows: a longer name beside the item matches, and past 200 characters so
 * does any path that shares the first 200, a folder above the item included.
 * Claude Code (2.1.280, 2.1.300 and 2.1.335 read) normalizes the folder it
 * runs in to NFC before naming it, so the NFC encoding is the one it writes.
 * The item is also encoded as given and in NFD, and any of the three
 * matches: they only add matches, for a path whose names mix the forms and
 * for a Claude Code without that step. A later change in Claude Code's naming
 * must be checked again against this rule.
 *
 * A transcript written within the idle threshold leaves the item
 * (`owner_live`) whatever the history holds: a session the collector never
 * recorded, or a subagent's transcript under `<id>/subagents/`, still shows
 * work going on. Each matching folder is read three levels down for that, by
 * readdir and lstat alone. A matching folder that is itself a link leaves the
 * item `in_use_unknown`, and nothing is listed through it: it may lead into a
 * protected folder or onto a volume that hangs. Below that, nothing is
 * followed: a link to a folder is not entered, and a link named `x.jsonl` is
 * read by its own time, never its target's, which errs toward leaving. Above
 * it, a `~/.claude/projects` that is itself a link is followed when the
 * privacy guard allows it, which refuses a target inside a protected folder
 * or under `/Volumes`.
 *
 * Sessions Claude Code records elsewhere are not seen: under
 * `CLAUDE_CONFIG_DIR`, under a `CLAUDE_CODE_PROJECT_DIR_NAME` (a name that
 * encodes no path), or in diskless mode, which writes no transcript. A
 * session's environment is not visible here, so for them the process
 * snapshot is the only guard.
 *
 * Any candidate live leaves the item too (`owner_live`): one whose recorded
 * host runs, whatever the history holds for it (a host is recorded at the
 * session's start, before the history may hold the session), or one the
 * history shows acting within the idle threshold. The hosts are those the
 * history records for the processes running now (runner.ts), however long ago
 * their sessions acted. Candidates the history cannot be read for, a history
 * any read of which has failed, project folders that cannot be listed, more
 * of anything than the bounds allow, or no process table or recorded hosts
 * leave it as well (`in_use_unknown`): the run cannot rule out a live owner,
 * and a session's recorded activity alone never does.
 */
import { lstatSync, readdirSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { IDLE_THRESHOLD_MS } from "@seorak/types";
import { SESSION_ID_SHAPE } from "../adapters/types.ts";
import { liveSessionHosts, type CapacitySessionHostBinding } from "../capacity-processes.ts";
import { ownerState, type HostLiveness } from "../resources/attribution.ts";
import type { ProcessRecord } from "../resources/platform/types.ts";
import type { PrivacyGuard } from "../resources/privacy.ts";
import type { HistorySessions } from "../resources/sessions.ts";
import { claudeProjectFolderName } from "../resources/tools/agents.ts";

/** Project folders one item may match; past it the item is `in_use_unknown`. */
export const OWNER_FOLDERS_MAX = 64;
/** Session ids one item may collect; past it the item is `in_use_unknown`. */
export const OWNER_IDS_MAX = 4_096;
/** Entries read for one item, over all its project folders and every level; past it the item is `in_use_unknown`. */
export const OWNER_ENTRIES_MAX = 16_384;
/** Levels read below a project folder: `<id>.jsonl` is at 1, `<id>/subagents/<name>.jsonl` at 3. */
export const OWNER_DEPTH_MAX = 3;
/** The characters of an encoded path Claude Code keeps in a project folder's name before it cuts and hashes (see the header). */
export const CLAUDE_PROJECT_NAME_KEPT = 200;

const projectsFolder = (home: string) => join(home, ".claude", "projects");

/**
 * The folder names in `~/.claude/projects`, read once per run. Empty when the
 * folder is missing; null when it is there and cannot be listed, or the
 * privacy guard refuses it.
 */
export function readProjectNames(home: string, guard: Pick<PrivacyGuard, "isProtected">): string[] | null {
  const folder = projectsFolder(home);
  if (guard.isProtected(folder)) return null;
  try {
    return readdirSync(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? [] : null;
  }
}

/** What `~/.claude/projects` shows for one item. */
export interface OwnerCandidates {
  /** The sessions Claude Code recorded working at the item or below it, sorted. */
  ids: string[];
  /** A transcript in one of their folders, a subagent's included, was written within the idle threshold of now. */
  fresh: boolean;
}

/** Whether a project folder's name could be Claude Code's for the item or a path below it: its first k characters are an encoding's first k. */
function matchesItem(name: string, encodings: readonly string[]): boolean {
  const lower = name.toLowerCase();
  return encodings.some((encoded) => lower.startsWith(encoded.slice(0, Math.min(encoded.length, CLAUDE_PROJECT_NAME_KEPT))));
}

/**
 * The sessions Claude Code recorded working at `path` or below it, by the
 * names in `names` (from `readProjectNames`), and whether any transcript
 * there is being written now. Entries are read by lstat, never opened. A
 * matching folder that is a link answers null without being listed; below
 * it no link is followed. Null past any bound, or when a matching folder or
 * anything in it cannot be read. `entriesMax` is `OWNER_ENTRIES_MAX` for every
 * caller but a test of the bound itself.
 */
export function ownerCandidates(
  path: string,
  home: string,
  names: readonly string[],
  nowMs: number,
  entriesMax: number = OWNER_ENTRIES_MAX,
): OwnerCandidates | null {
  const encodings = [...new Set([path, path.normalize("NFC"), path.normalize("NFD")].map((form) => claudeProjectFolderName(form).toLowerCase()))];
  const matching = names.filter((name) => matchesItem(name, encodings));
  if (matching.length > OWNER_FOLDERS_MAX) return null;
  const ids = new Set<string>();
  let fresh = false;
  let visited = 0;
  for (const name of matching) {
    const top = join(projectsFolder(home), name);
    let found: Stats;
    try {
      found = lstatSync(top);
    } catch (error) {
      // A folder gone since the listing holds no session.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return null;
    }
    // A link is never listed through: what it leads to is not Claude Code's folder, and may be protected or hang.
    if (found.isSymbolicLink()) return null;
    // A file by a matching name holds no session.
    if (!found.isDirectory()) continue;
    const folders: Array<{ path: string; depth: number }> = [{ path: top, depth: 1 }];
    while (folders.length > 0) {
      const folder = folders.pop()!;
      let entries: string[];
      try {
        entries = readdirSync(folder.path);
      } catch {
        return null;
      }
      for (const entry of entries) {
        visited += 1;
        if (visited > entriesMax) return null;
        let stats: Stats;
        try {
          stats = lstatSync(join(folder.path, entry));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          return null;
        }
        if (stats.isDirectory()) {
          if (folder.depth < OWNER_DEPTH_MAX) folders.push({ path: join(folder.path, entry), depth: folder.depth + 1 });
          continue;
        }
        if (!entry.endsWith(".jsonl")) continue;
        if (nowMs - stats.mtimeMs < IDLE_THRESHOLD_MS) fresh = true;
        if (folder.depth !== 1) continue;
        const id = entry.slice(0, -".jsonl".length);
        if (!SESSION_ID_SHAPE.test(id)) continue;
        ids.add(id);
        if (ids.size > OWNER_IDS_MAX) return null;
      }
    }
  }
  return { ids: [...ids].sort(), fresh };
}

/**
 * The sessions whose transcripts a Claude Code project folder holds: its own
 * `<id>.jsonl` names, read once by name. Empty when the folder is gone; null
 * when it cannot be listed or holds more than `OWNER_IDS_MAX`.
 */
function heldTranscripts(folder: string): string[] | null {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  const ids = names
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => name.slice(0, -".jsonl".length))
    .filter((id) => SESSION_ID_SHAPE.test(id));
  return ids.length > OWNER_IDS_MAX ? null : ids;
}

/**
 * Whether any session of `agent` is live now: an event within the idle
 * threshold, or a recorded host that still runs. `in_use_unknown` when the
 * history cannot say.
 */
function agentLive(
  agent: string,
  history: OwnerFacts["history"],
  hosts: HostLiveness,
  nowMs: number,
): "owner_live" | "in_use_unknown" | null {
  if (history === null) return "in_use_unknown";
  const recent = history.recentSessions(agent, nowMs - IDLE_THRESHOLD_MS);
  if (recent === null) return "in_use_unknown";
  if (recent.length > 0) return "owner_live";
  const hosted = [...hosts.live];
  if (hosted.length === 0) return null;
  const views = history.sessions(hosted);
  // Every recorded host belongs to a session the history holds: one it does not answer for is a read that failed.
  if (hosted.some((id) => !views.has(id))) return "in_use_unknown";
  return hosted.some((id) => views.get(id)!.agent === agent) ? "owner_live" : null;
}

/**
 * Which recorded session hosts are running now, from the whole process table:
 * same pid and same start time, so a reused pid never makes an ended session
 * look alive. Null when there is no table.
 */
export function hostLiveness(table: readonly ProcessRecord[] | null, bindings: readonly CapacitySessionHostBinding[]): HostLiveness | null {
  if (table === null) return null;
  const live = liveSessionHosts(
    table.map((row) => ({ pid: row.pid, ppid: row.ppid, rssBytes: row.rssBytes, elapsedSeconds: 0, startedAtMs: row.startedAtMs, args: "" })),
    bindings,
  );
  return { live: new Set(live.keys()), bound: new Set(bindings.map((binding) => binding.sessionId)) };
}

export interface OwnerFacts {
  home: string;
  /** From `readProjectNames`; null when they could not be read. */
  projectNames: readonly string[] | null;
  /** Null when the history could not be opened. */
  history: Pick<HistorySessions, "sessions" | "recentSessions" | "readFailed"> | null;
  hosts: HostLiveness | null;
  nowMs: number;
}

/**
 * Why an item is left for its owner, or null when no candidate is live. The
 * owner's recorded state is not read: it is a scan's answer, and the hosts and
 * the history as they are now decide. `agent` is the history's name for
 * the agent whose data the item is, and any live session of it leaves the
 * item; null for an item no agent-wide session holds (every kind but agent
 * data, and Claude Code's, whose sessions the item names). Omitted, nothing
 * can be ruled out: `in_use_unknown`.
 */
export function ownerVerdict(
  path: string,
  owner: { sessionId: string | null },
  facts: OwnerFacts,
  agent: string | null,
): "owner_live" | "in_use_unknown" | null {
  if (typeof agent !== "string" && agent !== null) return "in_use_unknown";
  if (facts.projectNames === null) return "in_use_unknown";
  // With no process table, which session hosts still run is unknown, and nothing else stands in for it.
  if (facts.hosts === null) return "in_use_unknown";
  const recorded = ownerCandidates(path, facts.home, facts.projectNames, facts.nowMs);
  if (recorded === null) return "in_use_unknown";
  if (recorded.fresh) return "owner_live";
  if (agent !== null) {
    const live = agentLive(agent, facts.history, facts.hosts, facts.nowMs);
    if (live !== null) return live;
  }
  const candidates = new Set(recorded.ids);
  if (owner.sessionId !== null) candidates.add(owner.sessionId);
  if (dirname(path) === projectsFolder(facts.home)) {
    const held = heldTranscripts(path);
    if (held === null) return "in_use_unknown";
    for (const id of held) candidates.add(id);
  }
  if (candidates.size === 0) return null;
  // A recorded host that runs is a live session, whatever the history holds for it: a host is recorded at the
  // session's start, and the history may not hold the session yet.
  for (const id of candidates) if (facts.hosts.live.has(id)) return "owner_live";
  if (facts.history === null) return "in_use_unknown";
  const views = facts.history.sessions([...candidates]);
  // An empty answer from a read that failed is not no session; nor is one from a reader that cannot say.
  if (typeof facts.history.readFailed !== "function" || facts.history.readFailed() !== false) return "in_use_unknown";
  for (const id of candidates) {
    if (ownerState(id, views.get(id), facts.hosts, facts.nowMs, "unknown") === "live") return "owner_live";
  }
  return null;
}
