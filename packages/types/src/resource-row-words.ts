/**
 * How every surface says a footprint row's size and its temp group's counts:
 * the web's Footprint list and `seorak reclaim plan` read these same
 * functions, so a partly measured group reads "at least" on both, with the
 * same group line under it. Words over a served row only: no scoring,
 * evaluation or extraction lives here.
 */
import {
  RESOURCE_MEMBER_SKIP_REASONS,
  RESOURCE_REQUEST_OUTCOMES,
  RESOURCE_REQUEST_REASONS,
  type ResourceMemberSkipReason,
  type ResourceRequestOutcome,
  type ResourceRequestReason,
} from "./resource-outcomes.ts";
import { GIT_RUNNING_CENSUS, MEMBER_SKIP_WORDS, REQUEST_OUTCOME_WORDS, REQUEST_REASON_WORDS } from "./resource-words.ts";
import {
  isResourceNeedsReviewReason,
  type ResourceFixAction,
  type ResourceLastOutcome,
  type ResourceNeedsReviewReason,
  type ResourcePreventAction,
  type ResourceRow,
} from "./resources.ts";
import { formatBytes } from "./size-format.ts";

/**
 * A temp group's counts. How many members were eligible when the row was last
 * checked, and the bytes those hold, come as a pair: both numbers, or both null
 * where the plane could not establish them.
 */
export type GroupCounts = {
  members: number;
  measuredMembers: number;
} & ({ eligible: number; eligibleBytes: number } | { eligible: null; eligibleBytes: null });

/** The keys a group carries, sorted. */
const GROUP_KEYS = ["eligible", "eligibleBytes", "measuredMembers", "members"];

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * A temp group (decision 4) as a surface can read it: its counts; null for a
 * row that is no group; `unreadable` for any other shape, a field this reader
 * does not know included, so a newer plane's group is listed and never acted on.
 *
 * Exactly the four keys. The counts are whole and `measuredMembers <= members`.
 * The eligible count and its bytes are both null, or both whole with
 * `eligible <= measuredMembers`, and no bytes when no member is eligible.
 */
export function readGroup(row: ResourceRow): GroupCounts | null | "unreadable" {
  const group: unknown = row.group;
  if (group === null) return null;
  if (typeof group !== "object" || group === undefined || Array.isArray(group)) return "unreadable";
  const keys = Object.keys(group).sort();
  if (keys.length !== GROUP_KEYS.length || keys.some((key, i) => key !== GROUP_KEYS[i])) return "unreadable";
  const { members, measuredMembers, eligible, eligibleBytes } = group as Record<string, unknown>;
  if (!isCount(members) || !isCount(measuredMembers) || measuredMembers > members) return "unreadable";
  if (eligible === null && eligibleBytes === null) {
    return { members, measuredMembers, eligible: null, eligibleBytes: null };
  }
  if (!isCount(eligible) || !isCount(eligibleBytes) || eligible > measuredMembers) return "unreadable";
  if (eligible === 0 && eligibleBytes !== 0) return "unreadable";
  return { members, measuredMembers, eligible, eligibleBytes };
}

/** A count in the runtime's own locale: the web's browser, where no surface passes its own formatter. */
const localeCount = (count: number): string => count.toLocaleString();

function plural(n: number, one: string, many: string, count: (n: number) => string): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

/**
 * A temp group's size is a floor over its measured entries, so it reads "at
 * least" while any entry is unmeasured, or while the counts cannot be read.
 */
export function rowSize(row: ResourceRow): string {
  if (row.bytes.private === null) return "not measured";
  const size = formatBytes(row.bytes.private);
  const group = readGroup(row);
  const partial = group === "unreadable" || (group !== null && group.measuredMembers < group.members);
  return partial ? `at least ${size}` : size;
}

/**
 * "31,511 entries, 15,577 measured, 12,040 reclaimable (16.1 GB)", each count
 * said by `count`: the CLI passes en-US, as every count it prints, and the web
 * passes none, so its counts follow the browser's locale as its others do. An
 * options object, so `rows.map(groupLine)` hands it an index it ignores. The
 * reclaimable count and its bytes are the plane's, as of the row's last check,
 * and never how many a fix will act on: the runner checks each member again.
 * Where the plane could not establish the count, the line says nothing about
 * it, never a zero.
 */
export function groupLine(row: ResourceRow, { count = localeCount }: { count?: (n: number) => string } = {}): string | null {
  const group = readGroup(row);
  if (group === null) return null;
  if (group === "unreadable") return "Entry counts not readable here";
  const counts = `${plural(group.members, "entry", "entries", count)}, ${count(group.measuredMembers)} measured`;
  if (group.eligible === null) return counts;
  if (group.eligible === 0) return `${counts}, none reclaimable`;
  return `${counts}, ${count(group.eligible)} reclaimable (${formatBytes(group.eligibleBytes)})`;
}

/** The keys a served outcome carries, sorted. */
const OUTCOME_KEYS = ["at", "left", "outcome", "reason"];
/** UTC ISO-8601 instant only, matching the collector's audit readers so RFC 2822 comments cannot ride through `at`. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const isOutcome = (value: unknown): value is ResourceRequestOutcome =>
  typeof value === "string" && (RESOURCE_REQUEST_OUTCOMES as readonly string[]).includes(value);
const isReason = (value: unknown): value is ResourceRequestReason =>
  typeof value === "string" && (RESOURCE_REQUEST_REASONS as readonly string[]).includes(value);
const isSkip = (value: unknown): value is ResourceMemberSkipReason =>
  typeof value === "string" && (RESOURCE_MEMBER_SKIP_REASONS as readonly string[]).includes(value);

/**
 * How a row's last fix request ended, as a surface can read it: its codes;
 * null when none is recorded, or when the plane is too old to serve the
 * field; `unreadable` for any other shape, a code this version does not list
 * included, so a newer plane's outcome is said as unknown and never guessed.
 *
 * Exactly the four keys. `at` is a UTC ISO-8601 instant, `outcome` a listed
 * code, `reason` null or a listed code, and `left` dense listed codes, each
 * once.
 */
export function readLastOutcome(row: { readonly lastOutcome?: unknown }): ResourceLastOutcome | null | "unreadable" {
  const served = row.lastOutcome;
  if (served === null || served === undefined) return null;
  if (typeof served !== "object" || Array.isArray(served)) return "unreadable";
  const keys = Object.keys(served).sort();
  if (keys.length !== OUTCOME_KEYS.length || keys.some((key, i) => key !== OUTCOME_KEYS[i])) return "unreadable";
  const { at, outcome, reason, left } = served as Record<string, unknown>;
  if (typeof at !== "string" || !ISO_INSTANT.test(at) || !Number.isFinite(Date.parse(at))) return "unreadable";
  if (!isOutcome(outcome) || (reason !== null && !isReason(reason))) return "unreadable";
  if (!Array.isArray(left)) return "unreadable";
  const skips: ResourceMemberSkipReason[] = [];
  for (let i = 0; i < left.length; i += 1) {
    const code = left[i];
    if (!isSkip(code)) return "unreadable";
    skips.push(code);
  }
  if (new Set(skips).size !== skips.length) return "unreadable";
  return { at, outcome, reason, left: skips };
}

/** Said for a served outcome this version cannot read. */
export const UNREADABLE_OUTCOME_WORDS = "An outcome this version of Seorak has no words for.";

/**
 * A row's last outcome as one line of sentences, the same on every surface:
 * how the request ended, why, and why each item was left as it was; where a
 * git process kept a lock in place, what to do follows. Null when none is
 * recorded. Each surface says the outcome's time beside it, with its own
 * formatter.
 */
export function lastOutcomeWords(row: { readonly lastOutcome?: unknown }): string | null {
  const last = readLastOutcome(row);
  if (last === null) return null;
  if (last === "unreadable") return UNREADABLE_OUTCOME_WORDS;
  const phrases: string[] = [REQUEST_OUTCOME_WORDS[last.outcome]];
  if (last.reason !== null) phrases.push(REQUEST_REASON_WORDS[last.reason]);
  for (const skip of last.left) phrases.push(MEMBER_SKIP_WORDS[skip]);
  const line = phrases.map((phrase) => `${phrase}.`).join(" ");
  return last.left.includes("git_running") ? `${line} ${GIT_RUNNING_CENSUS}` : line;
}

/**
 * What actions a served row offers across every surface (web `rowButtons` /
 * `rowRequest` and `seorak reclaim`): its fix and prevent actions, the
 * needs-review reasons a request must acknowledge in row order, and whether
 * acting on the row is disabled (protected, an unreadable group, pending, or
 * needs review with no review reason to acknowledge).
 */
export interface RowOffer {
  fix: ResourceFixAction | null;
  prevent: ResourcePreventAction | null;
  reviewReasons: ResourceNeedsReviewReason[];
  disabled: boolean;
}

/**
 * Shared pure offer rule over a served row (ADR 011, U7d Q9). Protected rows,
 * groups whose counts this version cannot read, and needs-review rows carrying
 * no needs-review reason offer nothing and are disabled. A pending row keeps
 * its served actions so buttons render disabled while queued.
 */
export function rowOffer(row: ResourceRow): RowOffer {
  if (row.state === "protected" || readGroup(row) === "unreadable") {
    return { fix: null, prevent: null, reviewReasons: [], disabled: true };
  }
  const reviewReasons = row.state === "needs_review" ? row.reasons.filter(isResourceNeedsReviewReason) : [];
  if (row.state === "needs_review" && reviewReasons.length === 0) {
    return { fix: null, prevent: null, reviewReasons: [], disabled: true };
  }
  return { fix: row.fix, prevent: row.prevent, reviewReasons, disabled: row.pending !== null };
}
