/**
 * How a fix request for a footprint row last ended, as the loopback plane
 * serves it on the row (ADR 011, decision 7): closed catalogs of the codes the
 * action runner's audit records, so every surface can say them plainly from
 * the same words (resource-words.ts). Codes only: no path, no count, nothing
 * a request named. A public wire catalog, publish-safe.
 *
 * Each list holds its code union's members in the audit's own order. The
 * collector pairs each list with the audit's union at compile time
 * (`actions/last-outcome.ts`), so a code added to either side alone fails its
 * type check. A code a newer plane serves that this version does not list is
 * read as unreadable (resource-row-words.ts `readLastOutcome`), never guessed.
 */

/** How a request ended. */
export const RESOURCE_REQUEST_OUTCOMES = ["done", "skipped", "expired", "invalid", "bounded", "abandoned", "failed"] as const;
export type ResourceRequestOutcome = (typeof RESOURCE_REQUEST_OUTCOMES)[number];

/** Why a request ended the way it did. */
export const RESOURCE_REQUEST_REASONS = [
  "not_offered",
  "not_built",
  "ledger_unavailable",
  "gone",
  "stale_fingerprint",
  "protected",
  "state_changed",
  "unacknowledged",
  "owner_live",
  "expired",
  "invalid",
  "item_limit",
  "time_limit",
  "audit_unavailable",
  "lock_lost",
  "trash_unavailable",
  "error",
] as const;
export type ResourceRequestReason = (typeof RESOURCE_REQUEST_REASONS)[number];

/** Why an item of a request was left as it was. */
export const RESOURCE_MEMBER_SKIP_REASONS = [
  "name_changed",
  "path_changed",
  "outside_roots",
  "gone",
  "symlink",
  "not_owned",
  "writable_by_others",
  "replaced",
  "mount_point",
  "protected",
  "in_use_unknown",
  "in_use",
  "walk_incomplete",
  "too_large",
  "checkout_inside",
  "holds_credentials",
  "recently_active",
  "byte_limit",
  "set_aside_failed",
  "owner_live",
  "tracked_inside",
  "not_reproducible",
  "dirty",
  "unverified",
  "trash_failed",
  "git_running",
  "lock_changed",
  "flagged",
  "hard_linked",
  "not_regular",
  "git_changed",
  "unpaired",
  "worktree_locked",
  "detached",
  "worktree_refs",
  "reflog_only",
  "ignored_entry",
  "unguarded",
  "git_refused",
  "tool_unavailable",
  "prune_failed",
  "prune_timeout",
] as const;
export type ResourceMemberSkipReason = (typeof RESOURCE_MEMBER_SKIP_REASONS)[number];
