/**
 * The reads the integration layer serves over MCP and `/api/v1` (ADR 011
 * decisions 7, 9, 10), and the two the on-demand runner calls before it acts.
 *
 * Local ids in, local ids out. The read layer mints the opaque refs
 * (`rsc_`, `prj_`, `ses_`, `leak_`) and fills `pending`; this module never sees
 * either. No read here returns a location except `resourceForAction`, which
 * exists for the runner on this machine and is never served.
 *
 * Sizes are private bytes. Totals sum measured private bytes only: an item
 * whose size is unmeasured adds nothing, and is never sized by apparent bytes.
 * A total is null only when it covers items and none of them is measured, so
 * a total is a floor, like the observer's core-seconds (ADR 009), and
 * `unmeasuredItems` discloses how many items it leaves out.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  FOOTPRINT_LAYERS,
  FOOTPRINT_MACHINE_KINDS,
  RESOURCE_READ_LIMITS,
  isResourceKind,
  isResourceState,
  type FootprintLayer,
  type FootprintMachineKind,
  type LayerTotals,
  type LeakConfidence,
  type LeakRangeDays,
  type LeakStatus,
  type ResourceAttribution,
  type ResourceFixAction,
  type ResourceFixVia,
  type ResourceKind,
  type ResourceLayer,
  type ResourceOwnerState,
  type ResourcePreventAction,
  type ResourceReason,
  type ResourceScope,
  type ResourceState,
  type ResourceTool,
} from "@seorak/types";
import { catalogEntryFor, type ResourceClassificationNow } from "./classifier.ts";
export type { ResourceClassificationNow };
import { leakPrevent, prunesThroughTool } from "./offers.ts";
import { rowToRecord, type ResourceRecord, type ResourceStore } from "./store.ts";

export type ResourceQueryErrorCode = "invalid_cursor" | "invalid_filter" | "invalid_range";

/** A caller asked for something this read cannot answer; the read layer maps it to a 400. */
export class ResourceQueryError extends Error {
  readonly code: ResourceQueryErrorCode;
  constructor(code: ResourceQueryErrorCode, message: string) {
    super(message);
    this.name = "ResourceQueryError";
    this.code = code;
  }
}

/** `ResourceRow` with local ids and without `pending`, which the read layer owns. */
export interface LocalResourceRow {
  resourceId: string;
  kind: ResourceKind;
  tool: ResourceTool;
  scope: ResourceScope;
  repoId: string | null;
  /** Display label, never a path. */
  project: string | null;
  layer: ResourceLayer | null;
  label: string;
  owner: {
    sessionId: string | null;
    agent: string | null;
    attribution: ResourceAttribution;
    state: ResourceOwnerState;
  };
  bytes: { private: number | null; apparent: number | null; measuredAt: string | null };
  state: ResourceState;
  reasons: ResourceReason[];
  fingerprint: string;
  lastActivityAt: string | null;
  fix: ResourceFixAction | null;
  /** How `fix` is carried out where not by removing the item: a tool's own prune (A2); null otherwise. */
  fixVia: ResourceFixVia | null;
  prevent: ResourcePreventAction | null;
  /**
   * A temp group's member counts, with how many were eligible when it was
   * last checked and the bytes those hold; null for every other row. The
   * last two are null beside `unverified`.
   */
  group: { members: number; measuredMembers: number; eligible: number | null; eligibleBytes: number | null } | null;
}

export interface ResourceListFilter {
  repoId?: string;
  kinds?: readonly string[];
  states?: readonly string[];
  sessionId?: string;
  cursor?: string;
  limit?: number;
}

export interface ResourceListPage {
  rows: LocalResourceRow[];
  nextCursor: string | null;
}

/** `FootprintReading` with local project ids; the read layer adds `drained` and `capacity`. */
export interface LocalFootprint {
  observedAt: string | null;
  volume: { totalBytes: number; freeBytes: number } | null;
  projects: Array<{
    repoId: string;
    project: string;
    layers: Record<FootprintLayer, LayerTotals>;
    sessions: { live: number; ended: number };
  }>;
  machine: {
    layers: Array<{ tool: ResourceTool; kind: FootprintMachineKind; totals: LayerTotals }>;
  };
}

/** The machine group's kinds as SQL literals, from the one list the types package exports. */
const MACHINE_KINDS_SQL = FOOTPRINT_MACHINE_KINDS.map((kind) => `'${kind}'`).join(", ");

/** `LeakFinding` with local ids. */
export interface LocalLeakFinding {
  leakId: string;
  fingerprint: string;
  pattern: string;
  kind: ResourceKind;
  tool: ResourceTool;
  tracedTo: {
    repoId: string | null;
    project: string | null;
    command: string | null;
    sessionIds: string[];
    confidence: LeakConfidence;
  };
  bornPerDay: number;
  bytesPerDay: number | null;
  survivalRate: number;
  firstSeenAt: string;
  lastBornAt: string;
  status: LeakStatus;
  /** What the finding offers (offers.ts `leakPrevent`). */
  prevent: "fix_at_source" | null;
  fix: { pullRequestUrl: string | null; startedAt: string } | null;
}

/** Classifies one stored resource from fresh measurements. */
export type ResourceClassifier = (
  record: ResourceRecord,
  now: Date,
) => ResourceClassificationNow;

// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

/**
 * How long a stored `safe` stands: the same bound as a walk's facts
 * (CLASSIFY_FACTS_MAX_AGE_MS in evidence.ts, which imports this file). Past
 * it, or with a check time in the future, a stored `safe` is served as
 * `needs_review` with `unverified`; every other state is served as stored.
 */
export const SAFE_MAX_AGE_MS = 60 * 60_000;

/** Whether a stored classification checked at `checkedAt` is within (now - SAFE_MAX_AGE_MS, now]. */
export function safeStillFresh(checkedAt: string, nowMs: number): boolean {
  const age = nowMs - Date.parse(checkedAt);
  return Number.isFinite(age) && age >= 0 && age < SAFE_MAX_AGE_MS;
}

/** The state SQL serves: a `safe` past its bound reads `needs_review`. Takes servedStateParams(now). */
const SERVED_STATE = "(CASE WHEN state = 'safe' AND checked_at > ? AND checked_at <= ? THEN 'safe' WHEN state = 'safe' THEN 'needs_review' ELSE state END)";

function servedStateParams(nowMs: number): [string, string] {
  return [new Date(nowMs - SAFE_MAX_AGE_MS).toISOString(), new Date(nowMs).toISOString()];
}

/** The classification a read serves: as stored, or fail closed when a stored `safe` is past its bound. */
function servedClassification(record: ResourceRecord, nowMs: number): Pick<LocalResourceRow, "state" | "reasons" | "fingerprint" | "fix" | "prevent"> {
  if (record.classification.state !== "safe" || safeStillFresh(record.classification.checkedAt, nowMs)) {
    return {
      state: record.classification.state,
      reasons: record.classification.reasons,
      fingerprint: record.classification.fingerprint,
      fix: record.fix,
      prevent: record.prevent,
    };
  }
  const verdict = failClosedClassifier(record, new Date(nowMs));
  return { state: verdict.state, reasons: verdict.reasons, fingerprint: verdict.fingerprint, fix: verdict.fix, prevent: verdict.prevent };
}

/** The platform the rows are served on, whose catalog the scanner offered from. */
const SERVED_PLATFORM = process.platform === "darwin" ? "darwin" : "linux";

/**
 * How a served fix is carried out: a `clean` under a catalog entry that prunes
 * through its tool, and declares how, is that tool's prune. Under one that
 * declares no prune the runner builds no clean at all, so no way is served.
 */
function servedFixVia(record: ResourceRecord, fix: ResourceFixAction | null): ResourceFixVia | null {
  const entry = catalogEntryFor(record, { platform: SERVED_PLATFORM });
  return fix === "clean" && prunesThroughTool(entry) && entry?.prune !== undefined ? "tool_prune" : null;
}

function toLocalRow(record: ResourceRecord, nowMs: number): LocalResourceRow {
  const served = servedClassification(record, nowMs);
  return {
    resourceId: record.resourceId,
    kind: record.kind,
    tool: record.tool,
    scope: record.scope,
    repoId: record.repoId,
    project: record.repoLabel,
    layer: record.layer,
    label: record.label,
    owner: {
      sessionId: record.owner.sessionId,
      agent: record.owner.agent,
      attribution: record.owner.attribution,
      state: record.owner.state,
    },
    bytes: {
      private: record.bytes.private,
      apparent: record.bytes.apparent,
      measuredAt: record.bytes.measuredAt,
    },
    state: served.state,
    reasons: served.reasons,
    fingerprint: served.fingerprint,
    lastActivityAt: record.lastActivityAt,
    fix: served.fix,
    fixVia: servedFixVia(record, served.fix),
    prevent: served.prevent,
    // No number stands beside `unverified`: a stored `safe` past its bound serves none.
    group:
      record.group === null || !served.reasons.includes("unverified")
        ? record.group
        : { ...record.group, eligible: null, eligibleBytes: null },
  };
}

const ORDER = "ORDER BY (bytes_private IS NULL) ASC, bytes_private DESC, resource_id ASC";

interface Cursor {
  p: number | null;
  id: string;
}

function encodeCursor(row: ResourceRecord): string {
  const cursor: Cursor = { p: row.bytes.private, id: row.resourceId };
  return Buffer.from(JSON.stringify({ v: 1, ...cursor }), "utf8").toString("base64url");
}

function decodeCursor(raw: string): Cursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      v?: unknown;
      p?: unknown;
      id?: unknown;
    };
    const validBytes =
      parsed.p === null || (typeof parsed.p === "number" && Number.isSafeInteger(parsed.p) && parsed.p >= 0);
    if (parsed.v === 1 && validBytes && typeof parsed.id === "string" && /^rsc_[0-9a-f]{32}$/.test(parsed.id)) {
      return { p: parsed.p as number | null, id: parsed.id };
    }
  } catch {
    // Fall through to the typed error.
  }
  throw new ResourceQueryError("invalid_cursor", "the cursor is not one this read issued");
}

function checkedList(
  values: readonly string[] | undefined,
  guard: (value: unknown) => boolean,
  what: string,
): string[] | undefined {
  if (values === undefined) return undefined;
  for (const value of values) {
    if (!guard(value)) throw new ResourceQueryError("invalid_filter", `unknown ${what}: ${String(value)}`);
  }
  return [...new Set(values)];
}

/** `list_resources`: present resources, largest first, unmeasured last, paged. */
export function listResources(store: ResourceStore, filter: ResourceListFilter = {}, now: Date = new Date()): ResourceListPage {
  const nowMs = now.getTime();
  const kinds = checkedList(filter.kinds, isResourceKind, "kind");
  const states = checkedList(filter.states, isResourceState, "state");
  const limit = Math.min(
    RESOURCE_READ_LIMITS.listPageMax,
    Math.max(1, Math.floor(Number.isFinite(filter.limit) ? filter.limit! : 50)),
  );

  const where = ["gone_at IS NULL"];
  const params: Array<string | number> = [];
  if (filter.repoId !== undefined) {
    where.push("repo_id = ?");
    params.push(filter.repoId);
  }
  if (kinds !== undefined) {
    if (kinds.length === 0) return { rows: [], nextCursor: null };
    where.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
    params.push(...kinds);
  }
  if (states !== undefined) {
    if (states.length === 0) return { rows: [], nextCursor: null };
    where.push(`${SERVED_STATE} IN (${states.map(() => "?").join(", ")})`);
    params.push(...servedStateParams(nowMs), ...states);
  }
  if (filter.sessionId !== undefined) {
    where.push("owner_session_id = ?");
    params.push(filter.sessionId);
  }
  if (filter.cursor !== undefined) {
    const cursor = decodeCursor(filter.cursor);
    if (cursor.p === null) {
      where.push("(bytes_private IS NULL AND resource_id > ?)");
      params.push(cursor.id);
    } else {
      where.push(
        "(bytes_private IS NULL OR bytes_private < ? OR (bytes_private = ? AND resource_id > ?))",
      );
      params.push(cursor.p, cursor.p, cursor.id);
    }
  }

  const rows = (
    store.db
      .prepare(`SELECT * FROM resource WHERE ${where.join(" AND ")} ${ORDER} LIMIT ?`)
      .all(...params, limit + 1) as Row[]
  ).map(rowToRecord);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    rows: page.map((record) => toLocalRow(record, nowMs)),
    nextCursor: rows.length > limit && last !== undefined ? encodeCursor(last) : null,
  };
}

// ---------------------------------------------------------------------------
// Footprint
// ---------------------------------------------------------------------------

interface Group {
  state: string;
  items: number;
  measured: number;
  bytes: number;
}

function partTotal(groups: readonly Group[], keep: (state: string) => boolean): number | null {
  let items = 0;
  let measured = 0;
  let bytes = 0;
  for (const group of groups) {
    if (!keep(group.state)) continue;
    items += group.items;
    measured += group.measured;
    bytes += group.bytes;
  }
  if (items === 0) return 0;
  return measured === 0 ? null : bytes;
}

function totalsOf(groups: readonly Group[], approvedItems: number): LayerTotals {
  return {
    privateBytes: partTotal(groups, () => true),
    safeBytes: partTotal(groups, (state) => state === "safe"),
    needsReviewBytes: partTotal(groups, (state) => state === "needs_review"),
    items: groups.reduce((sum, group) => sum + group.items, 0),
    unmeasuredItems: groups.reduce((sum, group) => sum + group.items - group.measured, 0),
    approvedItems,
  };
}

function emptyTotals(): LayerTotals {
  return {
    privateBytes: 0,
    safeBytes: 0,
    needsReviewBytes: 0,
    items: 0,
    unmeasuredItems: 0,
    approvedItems: 0,
  };
}

function readPassAt(store: ResourceStore): string | null {
  const value = store.readState("pass") as { completedAt?: unknown } | null;
  return typeof value?.completedAt === "string" ? value.completedAt : null;
}

function readVolume(store: ResourceStore): LocalFootprint["volume"] {
  const value = store.readState("volume") as { totalBytes?: unknown; freeBytes?: unknown } | null;
  if (
    typeof value?.totalBytes === "number" &&
    typeof value.freeBytes === "number" &&
    value.totalBytes >= 0 &&
    value.freeBytes >= 0
  ) {
    return { totalBytes: value.totalBytes, freeBytes: value.freeBytes };
  }
  return null;
}

/** Items in a layer: a temp group counts each member, every other row counts once. */
const ITEMS = "sum(coalesce(group_members, 1)) AS items";
/** Measured items: a group's measured members, or a row whose private size is known. */
const MEASURED =
  "sum(CASE WHEN group_members IS NULL THEN (bytes_private IS NOT NULL) ELSE group_measured END) AS measured";

function groupRow(row: Row): Group {
  return {
    state: String(row.state),
    items: Number(row.items),
    measured: Number(row.measured),
    bytes: Number(row.bytes ?? 0),
  };
}

/**
 * A temp group served `safe` is left out of the grouped sums and counted in
 * two parts instead. Takes servedStateParams(now).
 */
const NOT_SAFE_GROUP = `NOT (location_type = 'group' AND ${SERVED_STATE} = 'safe')`;

/**
 * The parts a temp group served `safe` counts as (decision 4, group rows):
 * its eligible members and their bytes are safe, and every other member and
 * byte is needs_review, so the layer's items and floor stay whole. A row with
 * no count behind it is needs_review whole.
 */
function safeGroupParts(row: Row): Group[] {
  const members = Number(row.group_members);
  const measured = Number(row.group_measured);
  const bytes = Number(row.bytes_private ?? 0);
  const whole: Group[] = [{ state: "needs_review", items: members, measured, bytes }];
  if (row.group_eligible === null || row.group_eligible === undefined || row.group_eligible_bytes === null || row.group_eligible_bytes === undefined) {
    return whole;
  }
  const eligible = Number(row.group_eligible);
  const eligibleBytes = Number(row.group_eligible_bytes);
  if (eligible > measured || eligibleBytes > bytes) return whole;
  return [
    { state: "safe", items: eligible, measured: eligible, bytes: eligibleBytes },
    { state: "needs_review", items: members - eligible, measured: measured - eligible, bytes: bytes - eligibleBytes },
  ];
}

/**
 * `machine_footprint`: per-project layers, largest first and capped, plus the
 * machine group. Content-free: ids, labels of projects, and totals only.
 */
export function buildFootprint(
  store: ResourceStore,
  options: { repoId?: string; approvedResourceIds?: ReadonlySet<string>; now?: Date } = {},
): LocalFootprint {
  const served = servedStateParams((options.now ?? new Date()).getTime());
  const repoFilter = options.repoId === undefined ? "" : "AND repo_id = ?";
  const repoParams = options.repoId === undefined ? [] : [options.repoId];

  // Approved items per (project, layer) or (tool, kind), from the ids passed in.
  const approved = new Map<string, number>();
  for (const id of options.approvedResourceIds ?? []) {
    const record = store.getResource(id);
    if (record === null || record.goneAt !== null) continue;
    const key =
      record.scope === "project"
        ? `p\0${record.repoId}\0${record.layer}`
        : `m\0${record.tool}\0${record.kind}`;
    approved.set(key, (approved.get(key) ?? 0) + 1);
  }

  const projects = new Map<
    string,
    { label: string; groups: Map<FootprintLayer, Group[]>; live: number; ended: number }
  >();
  const project = (repoId: string, label: string) => {
    let entry = projects.get(repoId);
    if (entry === undefined) {
      entry = { label, groups: new Map(), live: 0, ended: 0 };
      projects.set(repoId, entry);
    }
    return entry;
  };

  const layerRows = store.db
    .prepare(
      `SELECT repo_id, max(repo_label) AS repo_label, layer, ${SERVED_STATE} AS state, ${ITEMS}, ${MEASURED},
              sum(bytes_private) AS bytes
       FROM resource
       WHERE gone_at IS NULL AND scope = 'project' AND layer IN ('sediment', 'surface', 'water')
       AND ${NOT_SAFE_GROUP} ${repoFilter}
       GROUP BY repo_id, layer, 4`,
    )
    .all(...served, ...served, ...repoParams) as Row[];
  for (const row of layerRows) {
    const entry = project(String(row.repo_id), String(row.repo_label ?? ""));
    const layer = String(row.layer) as FootprintLayer;
    const list = entry.groups.get(layer) ?? [];
    list.push(groupRow(row));
    entry.groups.set(layer, list);
  }

  // Temp groups served safe, one row each, counted in their two parts.
  const safeGroups = store.db
    .prepare(
      `SELECT scope, repo_id, repo_label, layer, tool, kind, group_members, group_measured, group_eligible, group_eligible_bytes, bytes_private
       FROM resource
       WHERE gone_at IS NULL AND location_type = 'group' AND ${SERVED_STATE} = 'safe' ${repoFilter}
       ORDER BY resource_id`,
    )
    .all(...served, ...repoParams) as Row[];
  for (const row of safeGroups) {
    if (row.scope !== "project" || !["sediment", "surface", "water"].includes(String(row.layer))) continue;
    const entry = project(String(row.repo_id), String(row.repo_label ?? ""));
    const layer = String(row.layer) as FootprintLayer;
    const list = entry.groups.get(layer) ?? [];
    list.push(...safeGroupParts(row));
    entry.groups.set(layer, list);
  }

  const sessionRows = store.db
    .prepare(
      `SELECT repo_id, max(repo_label) AS repo_label, owner_state,
              count(DISTINCT owner_session_id) AS sessions
       FROM resource
       WHERE gone_at IS NULL AND scope = 'project' AND owner_session_id IS NOT NULL ${repoFilter}
       GROUP BY repo_id, owner_state`,
    )
    .all(...repoParams) as Row[];
  for (const row of sessionRows) {
    const entry = project(String(row.repo_id), String(row.repo_label ?? ""));
    const count = Number(row.sessions);
    if (row.owner_state === "live") entry.live += count;
    if (row.owner_state === "ended" || row.owner_state === "archived") entry.ended += count;
  }

  const bedrock = new Map<string, number | null>();
  for (const record of store.listBedrock()) {
    if (options.repoId !== undefined && record.repoId !== options.repoId) continue;
    bedrock.set(record.repoId, record.privateBytes);
    const entry = project(record.repoId, record.repoLabel);
    if (entry.label === "") entry.label = record.repoLabel;
  }

  const built: LocalFootprint["projects"] = [];
  for (const [repoId, entry] of projects) {
    const layers = {} as Record<FootprintLayer, LayerTotals>;
    for (const layer of FOOTPRINT_LAYERS) {
      if (layer === "bedrock") {
        layers.bedrock = {
          ...emptyTotals(),
          privateBytes: bedrock.has(repoId) ? bedrock.get(repoId)! : null,
        };
        continue;
      }
      const groups = entry.groups.get(layer);
      layers[layer] =
        groups === undefined
          ? emptyTotals()
          : totalsOf(groups, approved.get(`p\0${repoId}\0${layer}`) ?? 0);
    }
    built.push({ repoId, project: entry.label, layers, sessions: { live: entry.live, ended: entry.ended } });
  }
  const size = (p: LocalFootprint["projects"][number]) =>
    FOOTPRINT_LAYERS.reduce((sum, layer) => sum + (p.layers[layer].privateBytes ?? 0), 0);
  built.sort((a, b) => size(b) - size(a) || a.repoId.localeCompare(b.repoId));

  const machine: LocalFootprint["machine"]["layers"] = [];
  if (options.repoId === undefined) {
    const machineRows = store.db
      .prepare(
        `SELECT tool, kind, ${SERVED_STATE} AS state, ${ITEMS}, ${MEASURED}, sum(bytes_private) AS bytes
         FROM resource
         WHERE gone_at IS NULL AND scope = 'machine' AND kind IN (${MACHINE_KINDS_SQL})
         AND ${NOT_SAFE_GROUP}
         GROUP BY tool, kind, 3`,
      )
      .all(...served, ...served) as Row[];
    const byKey = new Map<string, { tool: string; kind: FootprintMachineKind; groups: Group[] }>();
    const machineEntry = (row: Row) => {
      const key = `${row.tool}\0${row.kind}`;
      const entry =
        byKey.get(key) ??
        { tool: String(row.tool), kind: String(row.kind) as FootprintMachineKind, groups: [] };
      byKey.set(key, entry);
      return entry;
    };
    for (const row of machineRows) machineEntry(row).groups.push(groupRow(row));
    for (const row of safeGroups) {
      if (row.scope !== "machine" || !(FOOTPRINT_MACHINE_KINDS as readonly string[]).includes(String(row.kind))) continue;
      machineEntry(row).groups.push(...safeGroupParts(row));
    }
    for (const entry of byKey.values()) {
      machine.push({
        tool: entry.tool,
        kind: entry.kind,
        totals: totalsOf(entry.groups, approved.get(`m\0${entry.tool}\0${entry.kind}`) ?? 0),
      });
    }
    machine.sort(
      (a, b) =>
        (b.totals.privateBytes ?? 0) - (a.totals.privateBytes ?? 0) ||
        a.tool.localeCompare(b.tool) ||
        a.kind.localeCompare(b.kind),
    );
  }

  return {
    observedAt: readPassAt(store),
    volume: readVolume(store),
    projects: built.slice(0, RESOURCE_READ_LIMITS.footprintProjectsMax),
    machine: { layers: machine },
  };
}

// ---------------------------------------------------------------------------
// Session footprint, leaks, and the runner's two reads
// ---------------------------------------------------------------------------

/** `session_footprint`: what one session made that is still here, largest first. */
export function sessionFootprint(store: ResourceStore, sessionId: string, now: Date = new Date()): LocalResourceRow[] {
  return (
    store.db
      .prepare(
        `SELECT * FROM resource WHERE gone_at IS NULL AND owner_session_id = ? ${ORDER} LIMIT ?`,
      )
      .all(sessionId, RESOURCE_READ_LIMITS.listPageMax) as Row[]
  )
    .map(rowToRecord)
    .map((record) => toLocalRow(record, now.getTime()));
}

/** `leak_report`: findings over a 7 or 30 day window. */
export function listLeaks(store: ResourceStore, rangeDays: LeakRangeDays): LocalLeakFinding[] {
  if (!(RESOURCE_READ_LIMITS.leakRangeDays as readonly number[]).includes(rangeDays)) {
    throw new ResourceQueryError("invalid_range", "rangeDays must be 7 or 30");
  }
  return store.listLeakRecords(rangeDays).map((leak) => ({
    leakId: leak.leakId,
    fingerprint: leak.fingerprint,
    pattern: leak.pattern,
    kind: leak.kind,
    tool: leak.tool,
    tracedTo: {
      repoId: leak.repoId,
      project: leak.repoLabel,
      command: leak.command,
      sessionIds: leak.sessionIds.slice(0, RESOURCE_READ_LIMITS.leakSessionRefsMax),
      confidence: leak.confidence,
    },
    bornPerDay: leak.bornPerDay,
    bytesPerDay: leak.bytesPerDay,
    survivalRate: leak.survivalRate,
    firstSeenAt: leak.firstSeenAt,
    lastBornAt: leak.lastBornAt,
    status: leak.status,
    prevent: leakPrevent(leak.status),
    fix: leak.fix,
  }));
}

/**
 * For the runner only, on this machine: the full local record, including the
 * location, the declared root, device and inode, and what the stored
 * classification rested on. Never served over any read.
 */
export function resourceForAction(store: ResourceStore, resourceId: string): ResourceRecord | null {
  return store.getResource(resourceId);
}

/** One temp group member as the runner needs it. Local only, never served. */
export interface GroupMemberForAction {
  /** Absolute location of the top-level entry. */
  path: string;
  inode: number;
  /** The temp root's device, which the member must still be on. */
  device: number | null;
  bornAt: string | null;
  /** Newest content as last measured; null when never measured. */
  lastActivityAt: string | null;
  privateBytes: number | null;
  measuredAt: string | null;
}

const MEMBER_PAGE_DEFAULT = 500;
const MEMBER_PAGE_MAX = 5_000;

/**
 * For the runner only, on this machine: one page of a group row's present
 * members, by name, measured or not. The ledger's sizes only drive the bytes
 * a read shows; what an action may touch is decided when the runner
 * re-verifies each member at run time (decision 8c), including how recent its
 * newest content is, so a member the measure lap never reached can still be
 * cleaned. Null when the id is not a group row. Never served.
 */
export function groupMembersForAction(
  store: ResourceStore,
  resourceId: string,
  page: { after?: string | null; limit?: number } = {},
): { members: GroupMemberForAction[]; next: string | null } | null {
  const record = store.getResource(resourceId);
  if (record === null || record.location.type !== "group") return null;
  const limit = Math.min(MEMBER_PAGE_MAX, Math.max(1, Math.floor(page.limit ?? MEMBER_PAGE_DEFAULT)));
  const rows = store.listTempMembers(resourceId, { after: page.after ?? null, limit: limit + 1 });
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  const members = rows.slice(0, limit).map((member) => ({
    path: join(member.root, member.name),
    inode: member.inode,
    device: record.device,
    bornAt: iso(member.bornMs),
    lastActivityAt: iso(member.newestMs),
    privateBytes: member.privateBytes,
    measuredAt: iso(member.measuredMs),
  }));
  return { members, next: rows.length > limit ? rows[limit - 1]!.name : null };
}

/**
 * Until the classifier can prove something, every answer is `needs_review`
 * with `unverified`, and it offers no fix. Its fingerprint is a fixed function
 * of the resource id, so it can equal a stored one: the scanner stores
 * readings from this same classifier. What refuses every request is the
 * missing fix: the runner acts only when a fresh reading offers the action
 * requested.
 */
export const failClosedClassifier: ResourceClassifier = (record, now) => ({
  state: "needs_review",
  reasons: ["unverified"],
  fingerprint: createHash("sha256")
    .update(`unverified\0${record.resourceId}`)
    .digest("hex"),
  checkedAt: now.toISOString(),
  fix: null,
  prevent: null,
});

/** Re-classify one resource now. Null when the ledger has no such resource. */
export function classifyNow(
  store: ResourceStore,
  resourceId: string,
  options: { classifier?: ResourceClassifier; now?: Date } = {},
): ResourceClassificationNow | null {
  const record = store.getResource(resourceId);
  if (record === null) return null;
  const classifier = options.classifier ?? failClosedClassifier;
  try {
    return classifier(record, options.now ?? new Date());
  } catch {
    return failClosedClassifier(record, options.now ?? new Date());
  }
}
