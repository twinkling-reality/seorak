/**
 * The footprint's `drained` (ADR 011 decisions 8a and 9, U5c): what the
 * reclaim runner freed in the last 24 hours, read from its local audit
 * (`audit.ts`, `~/.seorak/actions/audit.jsonl` and the files rotated aside
 * beside it, read through audit-files.ts).
 *
 * WHAT COUNTS. A member counts when its "after" line says the runner removed
 * it whole, and the same run's "before" line for the same request and
 * location says what it was: `removed`, for `clean` and `remove_worktree`
 * alike. A partial removal counts nothing: its bound below, the whole item's
 * private size, may be exactly the part that stayed (an item whose unlinked
 * part was mostly clones), and git does not say what a partial worktree
 * removal deleted. What stayed is a named remainder. `trash` frees nothing
 * until the developer empties the Trash, and `clear_lock` frees a lock in the
 * git dir, which is bedrock and drains no layer; neither is ever a drain. A
 * tool's own prune (`pruned`, prune.ts) removes part of an item, and nothing
 * says how much of that part was private, so it is never a drain either. The
 * request summary lines are not read: a run that stops part way writes none,
 * yet the members it finished did free their bytes.
 *
 * WHAT IT FREED. The smaller of what the removal counted and the ledger's
 * private size for the item at the moment the runner took the request
 * (`ledgerPrivateBytes` on the "before" line). That size is null when the
 * ledger never measured the item or holds it due for re-measuring: by the
 * scanner's own rule for a path or worktree row (store.ts `sizeDue`), by the
 * ledger's mark for a temp member. The removal counts allocated blocks, and an
 * APFS clone reports its full blocks while sharing them; the ledger's
 * private size leaves out blocks that were shared when it measured. So the
 * figure is a floor only while the item's data has not been cloned
 * elsewhere since that measure: such a clone keeps blocks the measure
 * counted as private, and the drain can read as more than was freed. A
 * member with no ledger size reports nothing, and moves no entry's time.
 *
 * WHERE IT DRAINED. From the "before" line's recorded kind, scope and salted
 * repo id, never from a fresh read: the row is gone once drained. A project
 * drain is a project layer (`sediment`, `surface`, `water`), a machine drain
 * is a machine kind (`cache`, `agent_data`, `temp_dir`), mirroring where the
 * footprint draws them; anything else reports nothing.
 *
 * WHAT IS READ. At most `AUDIT_TAIL_BYTES` in all, newest first: the
 * current file's tail, then the tail the budget leaves of each rotated file
 * that ended within the 24 hours, newest first. A rotated file's stamp is its
 * end, so one that ended earlier holds no line in the window and is not read.
 * The current file is opened before the rotated ones are listed and no file
 * is read twice, so a rotation during the read misses nothing and counts
 * nothing twice (audit-files.ts, THE ORDER), and lines are fed oldest file
 * first. Every file passes audit-files.ts's checks: a real actions folder,
 * one descriptor opened without following a link, a regular file this user
 * owns that neither group nor others may write; a FIFO cannot hold the read.
 * The line a tail starts in, a trailing line still being written, and any
 * line over 64 KiB are dropped. A budget that cuts a request's lines can only
 * leave a member out, since a member counts only with both its lines: a
 * drain may under-report, never over-report. A line or a file that cannot be
 * read reports nothing, and the rest still count. Nothing here writes, and no
 * path, set-aside name, request ref or local id leaves this module: a drain
 * carries a time, a place and a count.
 */
import {
  FOOTPRINT_MACHINE_KINDS,
  RESOURCE_KINDS,
  RESOURCE_SCOPES,
  type FootprintDrainedLayer,
  type ResourceKind,
  type ResourceScope,
} from "@seorak/types";
import { layerFor } from "../resources/model.ts";
import { AUDIT_ROTATE_BYTES, readAuditFileTail, readAuditTails } from "./audit-files.ts";

/** The most of the audit one read takes, across its files, from the newest end: the size a run rotates it at. */
export const AUDIT_TAIL_BYTES = AUDIT_ROTATE_BYTES;

/** The most drains a footprint serves, newest first. */
export const DRAINED_MAX = 100;

const LINE_MAX_BYTES = 64 * 1024;
const WINDOW_MS = 24 * 60 * 60_000;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const REPO_ID = /^[0-9a-f]{64}$/;
const PROJECT_LAYERS: ReadonlySet<string> = new Set(["sediment", "surface", "water"]);

/** One request's drain. Local: `repoId` is the ledger's salted id, minted into a ref only at the read boundary. */
export interface LocalDrain {
  atMs: number;
  scope: ResourceScope;
  /** Null for a machine drain. */
  repoId: string | null;
  layer: FootprintDrainedLayer;
  bytesFreed: number;
}

export interface ReadDrainsOptions {
  /** The user the file must belong to; defaults to this process's. */
  uid?: number;
  /** Tests only: a smaller budget. */
  tailBytes?: number;
}

interface Before {
  /** The request context every member of one request shares. */
  context: string;
  action: string;
  scope: ResourceScope;
  repoId: string | null;
  layer: FootprintDrainedLayer;
  ledgerPrivateBytes: number | null;
}

interface Draft {
  atMs: number;
  scope: ResourceScope;
  repoId: string | null;
  layer: FootprintDrainedLayer;
  bytesFreed: number;
  poisoned: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isByteCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isName = (value: unknown): value is string => typeof value === "string" && value !== "";

/**
 * The whole lines of the audit's last `tailBytes`; null when the file is not one to read. One file only, never the
 * files rotated aside beside it: `readDrains` reads those through `readAuditTails`, and a reader of every audit file
 * streams them with `forEachAuditLine` (both audit-files.ts).
 */
export function readTail(path: string, uid: number, tailBytes: number): string[] | null {
  return readAuditFileTail(path, uid, tailBytes);
}

/** A "before" line's place and bound; null when it names no place a drain can report. */
function parseBefore(line: Record<string, unknown>): Before | null {
  const { kind, scope, repoId, action } = line;
  if (typeof kind !== "string" || !(RESOURCE_KINDS as readonly string[]).includes(kind)) return null;
  if (typeof scope !== "string" || !(RESOURCE_SCOPES as readonly string[]).includes(scope)) return null;
  if (!isName(action)) return null;
  let layer: FootprintDrainedLayer;
  if (scope === "project") {
    if (typeof repoId !== "string" || !REPO_ID.test(repoId)) return null;
    const projectLayer = layerFor(kind as ResourceKind, "project");
    if (projectLayer === null || !PROJECT_LAYERS.has(projectLayer)) return null;
    layer = projectLayer as FootprintDrainedLayer;
  } else {
    if (repoId !== null) return null;
    if (!(FOOTPRINT_MACHINE_KINDS as readonly string[]).includes(kind)) return null;
    layer = kind as FootprintDrainedLayer;
  }
  return {
    context: JSON.stringify([kind, scope, repoId, action]),
    action,
    scope: scope as ResourceScope,
    repoId: repoId as string | null,
    layer,
    ledgerPrivateBytes: isByteCount(line.ledgerPrivateBytes) ? line.ledgerPrivateBytes : null,
  };
}

/** Whether a member with this action and outcome freed what its "after" line counts. */
function freesBytes(action: string, outcome: unknown): boolean {
  return (action === "clean" || action === "remove_worktree") && outcome === "removed";
}

/**
 * The drains of the 24 hours up to `now`, one per request, newest first.
 * Never throws: an audit that cannot be read reports nothing.
 */
export function readDrains(directory: string | undefined, now: Date, options: ReadDrainsOptions = {}): LocalDrain[] {
  try {
    const nowMs = now.getTime();
    // A clock that is no instant bounds no window.
    if (!Number.isFinite(nowMs)) return [];
    const lines = readAuditTails(directory, options.uid ?? process.getuid?.() ?? -1, options.tailBytes ?? AUDIT_TAIL_BYTES, nowMs - WINDOW_MS);
    if (lines === null) return [];
    /** Each member's "before", by run, request and location; null once used, or when it appeared twice. */
    const befores = new Map<string, Before | null>();
    /** Each request's context, from its first readable "before". */
    const contexts = new Map<string, string>();
    const drafts = new Map<string, Draft>();

    for (const text of lines) {
      if (text === "" || Buffer.byteLength(text, "utf8") > LINE_MAX_BYTES) continue;
      let line: unknown;
      try {
        line = JSON.parse(text);
      } catch {
        continue;
      }
      if (!isRecord(line) || line.v !== 1) continue;
      const { runId, requestRef, location, phase } = line;
      if (!isName(runId) || !isName(requestRef) || !isName(location)) continue;
      const request = `${runId}\0${requestRef}`;
      const key = `${request}\0${location}`;

      if (phase === "before") {
        if (befores.has(key)) {
          befores.set(key, null);
          continue;
        }
        const before = parseBefore(line);
        befores.set(key, before);
        if (before !== null && !contexts.has(request)) contexts.set(request, before.context);
        continue;
      }
      if (phase !== "after") continue;

      const before = befores.get(key);
      befores.set(key, null);
      if (before === undefined || before === null || before.context !== contexts.get(request)) continue;
      if (!freesBytes(before.action, line.outcome) || !isByteCount(line.bytesFreed) || before.ledgerPrivateBytes === null) continue;
      if (typeof line.at !== "string" || !ISO_INSTANT.test(line.at)) continue;
      const atMs = Date.parse(line.at);
      // Reject calendar date rollovers (e.g. 2026-02-30) that V8 Date.parse silently shifts forward.
      if (!Number.isFinite(atMs) || !new Date(atMs).toISOString().startsWith(line.at.slice(0, 19)) || atMs <= nowMs - WINDOW_MS || atMs > nowMs) continue;

      const freed = Math.min(line.bytesFreed, before.ledgerPrivateBytes);
      const draft = drafts.get(request);
      if (draft === undefined) {
        drafts.set(request, { atMs, scope: before.scope, repoId: before.repoId, layer: before.layer, bytesFreed: freed, poisoned: false });
        continue;
      }
      draft.atMs = Math.max(draft.atMs, atMs);
      draft.bytesFreed += freed;
      if (!Number.isSafeInteger(draft.bytesFreed)) draft.poisoned = true;
    }

    return [...drafts.values()]
      .filter((draft) => !draft.poisoned && draft.bytesFreed > 0)
      .sort((a, b) => b.atMs - a.atMs)
      .map(({ atMs, scope, repoId, layer, bytesFreed }) => ({ atMs, scope, repoId, layer, bytesFreed }));
  } catch {
    return [];
  }
}
