import type {
  LeakConfidence,
  LeakStatus,
  ResourceAttribution,
  ResourceFixAction,
  ResourceKind,
  ResourceLayer,
  ResourceOwnerState,
  ResourcePreventAction,
  ResourceReason,
  ResourceScope,
  ResourceState,
} from "@seorak/types";
import type { ResourceBytesBasis, ResourceLocation } from "./model.ts";
import type { LeakRecord, ResourceRecord, TempMember } from "./store-types.ts";

export type Row = Record<string, unknown>;

export const RESOURCE_COLUMNS = [
  "resource_id",
  "kind",
  "tool",
  "scope",
  "repo_id",
  "repo_label",
  "location_type",
  "path",
  "pid",
  "process_started_at_ms",
  "port",
  "root",
  "device",
  "inode",
  "label",
  "layer",
  "rule_id",
  "pattern",
  "owner_session_id",
  "owner_agent",
  "attribution",
  "owner_state",
  "owner_command",
  "bytes_apparent",
  "bytes_private",
  "bytes_basis",
  "bytes_measured_at",
  "bytes_top_mtime_ms",
  "clone_group",
  "first_seen_at",
  "born_at",
  "last_activity_at",
  "last_seen_at",
  "gone_at",
  "state",
  "reasons_json",
  "checked_at",
  "fingerprint",
  "fix",
  "prevent",
  "facts_json",
  "group_pattern",
  "group_members",
  "group_measured",
  "group_eligible",
  "group_eligible_bytes",
] as const;

export const MEMBER_SELECT = `SELECT r.path AS root, g.resource_id AS group_id, m.name, m.inode, m.born_ms, m.first_seen_ms,
    m.seen_ms, m.gone_ms, m.top_mtime_ms, m.measured_ms, m.bytes_private, m.bytes_apparent, m.newest_ms, m.flags
  FROM temp_member m
  JOIN temp_root r ON r.root_no = m.root_no
  JOIN temp_group g ON g.group_no = m.group_no`;

export const ROOT_NO = "(SELECT root_no FROM temp_root WHERE path = ?)";

export const str = (value: unknown): string => String(value);
export const strOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
export const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

export function recordToParams(record: ResourceRecord): Array<string | number | null> {
  const location = record.location;
  if (location.type === "group" && record.root !== location.root) {
    throw new Error("resource store refuses a group row whose root is not its location's temp root");
  }
  return [
    record.resourceId,
    record.kind,
    record.tool,
    record.scope,
    record.repoId,
    record.repoLabel,
    location.type,
    location.type === "path" ? location.path : null,
    location.type === "process" || location.type === "port" ? location.pid : null,
    location.type === "process" || location.type === "port" ? location.startedAtMs : null,
    location.type === "port" ? location.port : null,
    record.root,
    record.device,
    record.inode,
    record.label,
    record.layer,
    record.ruleId,
    record.pattern,
    record.owner.sessionId,
    record.owner.agent,
    record.owner.attribution,
    record.owner.state,
    record.owner.command,
    record.bytes.apparent,
    record.bytes.private,
    record.bytes.basis,
    record.bytes.measuredAt,
    record.bytes.topMtimeMs,
    record.cloneGroup,
    record.firstSeenAt,
    record.bornAt,
    record.lastActivityAt,
    record.lastSeenAt,
    record.goneAt,
    record.classification.state,
    JSON.stringify(record.classification.reasons),
    record.classification.checkedAt,
    record.classification.fingerprint,
    record.fix,
    record.prevent,
    JSON.stringify(record.facts),
    location.type === "group" ? location.pattern : null,
    record.group?.members ?? null,
    record.group?.measuredMembers ?? null,
    record.group?.eligible ?? null,
    record.group?.eligibleBytes ?? null,
  ];
}

function rowToLocation(row: Row): ResourceLocation {
  switch (row.location_type) {
    case "path":
      return { type: "path", path: str(row.path) };
    case "group":
      return { type: "group", root: str(row.root), pattern: strOrNull(row.group_pattern) };
    case "process":
      return {
        type: "process",
        pid: Number(row.pid),
        startedAtMs: Number(row.process_started_at_ms),
      };
    default:
      return {
        type: "port",
        port: Number(row.port),
        pid: Number(row.pid),
        startedAtMs: Number(row.process_started_at_ms),
      };
  }
}

export function rowToRecord(row: Row): ResourceRecord {
  return {
    resourceId: str(row.resource_id),
    kind: str(row.kind) as ResourceKind,
    tool: str(row.tool),
    scope: str(row.scope) as ResourceScope,
    repoId: strOrNull(row.repo_id),
    repoLabel: strOrNull(row.repo_label),
    location: rowToLocation(row),
    root: strOrNull(row.root),
    device: numOrNull(row.device),
    inode: numOrNull(row.inode),
    label: str(row.label),
    layer: strOrNull(row.layer) as ResourceLayer | null,
    ruleId: strOrNull(row.rule_id),
    pattern: strOrNull(row.pattern),
    owner: {
      sessionId: strOrNull(row.owner_session_id),
      agent: strOrNull(row.owner_agent),
      attribution: str(row.attribution) as ResourceAttribution,
      state: str(row.owner_state) as ResourceOwnerState,
      command: strOrNull(row.owner_command),
    },
    bytes: {
      apparent: numOrNull(row.bytes_apparent),
      private: numOrNull(row.bytes_private),
      basis: strOrNull(row.bytes_basis) as ResourceBytesBasis | null,
      measuredAt: strOrNull(row.bytes_measured_at),
      topMtimeMs: numOrNull(row.bytes_top_mtime_ms),
    },
    cloneGroup: strOrNull(row.clone_group),
    group:
      row.group_members === null || row.group_members === undefined
        ? null
        : {
            members: Number(row.group_members),
            measuredMembers: Number(row.group_measured),
            eligible: numOrNull(row.group_eligible),
            eligibleBytes: numOrNull(row.group_eligible_bytes),
          },
    firstSeenAt: str(row.first_seen_at),
    bornAt: strOrNull(row.born_at),
    lastActivityAt: strOrNull(row.last_activity_at),
    lastSeenAt: str(row.last_seen_at),
    goneAt: strOrNull(row.gone_at),
    classification: {
      state: str(row.state) as ResourceState,
      reasons: JSON.parse(str(row.reasons_json)) as ResourceReason[],
      checkedAt: str(row.checked_at),
      fingerprint: str(row.fingerprint),
    },
    fix: strOrNull(row.fix) as ResourceFixAction | null,
    prevent: strOrNull(row.prevent) as ResourcePreventAction | null,
    facts: JSON.parse(str(row.facts_json)) as Record<string, unknown>,
  };
}

export function rowToLeak(row: Row): LeakRecord {
  const url = strOrNull(row.fix_pull_request_url);
  const startedAt = strOrNull(row.fix_started_at);
  return {
    leakId: str(row.leak_id),
    windowDays: Number(row.window_days),
    pattern: str(row.pattern),
    kind: str(row.kind) as ResourceKind,
    tool: str(row.tool),
    repoId: strOrNull(row.repo_id),
    repoLabel: strOrNull(row.repo_label),
    command: strOrNull(row.command),
    sessionIds: JSON.parse(str(row.session_ids_json)) as string[],
    confidence: str(row.confidence) as LeakConfidence,
    bornPerDay: Number(row.born_per_day),
    bytesPerDay: numOrNull(row.bytes_per_day),
    survivalRate: Number(row.survival_rate),
    firstSeenAt: str(row.first_seen_at),
    lastBornAt: str(row.last_born_at),
    status: str(row.status) as LeakStatus,
    fix: startedAt === null ? null : { pullRequestUrl: url, startedAt },
    fingerprint: str(row.fingerprint),
    computedAt: str(row.computed_at),
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Why a text a read will carry (a label, a leak pattern, a leak command)
 * would put a location in it, or null when it would not: an absolute path, a
 * `~/` path, or the home directory, also as an agent folder name spells it
 * (`-Users-name-...`). Builders write placeholders instead (`<home>/...`,
 * `$TMP/...`, `<repo>/...`).
 */
export function locationInText(text: string, home: string): string | null {
  if (/(^|[\s"'`=:,;(\[{])\/[^\s]/.test(text)) return "an absolute path";
  if (text.includes("~/")) return "a ~/ path";
  const trimmed = home.replace(/\/+$/, "");
  if (trimmed.length > 1) {
    if (new RegExp(`${escapeRegExp(trimmed)}(?=$|/)`).test(text)) return "the home directory";
    const dashed = trimmed.replace(/[/.]/g, "-");
    if (new RegExp(`${escapeRegExp(dashed)}(?=$|-)`).test(text)) return "the home directory";
  }
  return null;
}

export function refuseLocation(field: string, text: string | null, home: string): void {
  if (text === null) return;
  const why = locationInText(text, home);
  // The message names the rule, never the text: it may be recorded as the scanner's disabled reason.
  if (why !== null) throw new Error(`resource store refuses a ${field} holding ${why}: reads never carry a location`);
}

export function rowToMember(row: Row): TempMember {
  return {
    root: str(row.root),
    name: str(row.name),
    groupId: str(row.group_id),
    inode: Number(row.inode),
    bornMs: numOrNull(row.born_ms),
    firstSeenMs: Number(row.first_seen_ms),
    seenMs: Number(row.seen_ms),
    goneMs: numOrNull(row.gone_ms),
    topMtimeMs: Number(row.top_mtime_ms),
    measuredMs: numOrNull(row.measured_ms),
    privateBytes: numOrNull(row.bytes_private),
    apparentBytes: numOrNull(row.bytes_apparent),
    newestMs: numOrNull(row.newest_ms),
    flags: Number(row.flags),
  };
}
