/**
 * The words every surface says for a footprint row's state, its reasons and
 * its fix (ADR 011 decisions 4, 8 and 9): the web's Footprint section and
 * `seorak reclaim plan` read these same tables, so a row reads alike on both.
 * Plain words in sentence case, no internal names, and nothing is called junk:
 * an item is reclaimable, needs your review, or is protected. Words only: no
 * scoring, evaluation or extraction lives here.
 */
import type { ResourceMemberSkipReason, ResourceRequestOutcome, ResourceRequestReason } from "./resource-outcomes.ts";
import type { ResourceAction, ResourceFixAction, ResourceFixVia, ResourceReason, ResourceRow, ResourceState } from "./resources.ts";

export const STATE_WORDS: Record<ResourceState, string> = {
  safe: "Reclaimable",
  needs_review: "Needs your review",
  protected: "Protected",
};

export const REASON_WORDS: Record<ResourceReason, string> = {
  // Why removing it loses nothing.
  restores_from_lockfile: "Restores from the lockfile",
  rebuilds_from_source: "Rebuilds from source",
  refetches_from_registry: "Downloads again when needed",
  superseded_version: "An older version nothing points at",
  unreferenced_temp: "Old temp files nothing has open",
  recreatable_worktree: "Clean, merged and pushed. The branch stays",
  // Why removing it could lose something.
  unmerged: "Has commits not merged",
  unpushed: "Has commits on no remote",
  dirty: "Has uncommitted changes",
  in_use: "In use right now",
  holds_credentials: "Holds credential files, which stay where they are",
  only_copy: "May be the only copy",
  broken: "Its state could not be read",
  not_reproducible: "Nothing to restore it from",
  stale_lock: "Holds a stale git lock",
  synced: "Synced by iCloud, so removing it removes it everywhere",
  owner_unknown: "No known owner",
  recently_active: "Changed recently",
  unverified: "A check could not run",
  // Why it is shown and never offered.
  source: "Source code and git history",
  seorak_store: "Seorak's own data",
  credential_home: "Credentials and keys",
  app_managed: "Its app manages it. Remove it there",
  needs_root: "Needs administrator rights",
  outside_roots: "Outside the folders Seorak reads",
  keep_list: "On your keep list",
};

/** The fix buttons, as ADR 011 decision 9 names them. */
export const FIX_LABELS: Record<ResourceFixAction, string> = {
  clean: "Clean Up",
  trash: "Move to Trash",
  stop: "Stop",
  remove_worktree: "Remove Worktree",
  clear_lock: "Clear Lock",
};

/**
 * What a fix carried out other than by removing the item does, said on its
 * button. A prune frees part of an item and nothing says how much, so it
 * never says freed: the new size shows at the next measure.
 */
export const FIX_VIA_EFFECT: Record<ResourceFixVia, string> = {
  tool_prune:
    "Runs the tool's own prune on this folder. It removes only what the tool no longer uses, and the tool fetches anything it needs again. The new size shows at the next measure, within a day.",
};

/**
 * A row's fix button: a clean the tool's own prune carries out names that
 * tool ("Prune with uv"); every other fix is named as the ADR names it.
 */
export function fixLabel(row: Pick<ResourceRow, "tool" | "fix" | "fixVia">): string | null {
  if (row.fix === null) return null;
  if (row.fix === "clean" && row.fixVia === "tool_prune") return `Prune with ${toolWords(row.tool)}`;
  return FIX_LABELS[row.fix];
}

/** What each action asks the runner to do, said in the web confirm dialog and `seorak reclaim`. */
export const ACTION_EFFECT: Record<ResourceAction, string> = {
  clean: "Removes it. It regenerates from what is still present.",
  trash:
    "Moves it to the Trash, so emptying the Trash stays your call. Files named like credentials stay where they are.",
  remove_worktree: "Removes the worktree with git. Its branch is kept.",
  stop: "Asks the process to quit, and ends it 10 seconds later if it is still running.",
  clear_lock: "Removes the stale lock file once no git process runs in that repository.",
  auto: "From now on, items like this are cleaned once their session ends. The rule can be withdrawn.",
  fix_at_source:
    "Starts a fix session in a fresh worktree of the repository. It opens a draft pull request, and nothing merges without you.",
  disable_supervisor: "Turns off what keeps restarting it. It can be turned back on.",
  config_change: "Applies the change once no open session is writing that file.",
};

/**
 * What the web confirm dialog and `seorak reclaim` say a needs-review action
 * could cost, before the reasons to check. Trash leaves emptying it to the
 * developer, a stop can lose work in progress, and a prevent action changes
 * handling rather than removing.
 */
export const CONFIRM_WORDS: Record<ResourceAction, string> = {
  clean: "Removing this could lose something.",
  trash: "This moves it to the Trash, where it stays until you empty it.",
  remove_worktree: "Removing this could lose something.",
  clear_lock: "Removing this could lose something.",
  stop: "Stopping this could lose work in progress.",
  auto: "This item needs your review before Seorak changes how items like it are handled.",
  fix_at_source: "This item needs your review before Seorak changes how items like it are handled.",
  disable_supervisor: "This item needs your review before Seorak changes how items like it are handled.",
  config_change: "This item needs your review before Seorak changes how items like it are handled.",
};

const TOOL_WORDS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
  "gemini-cli": "Gemini CLI",
  opencode: "OpenCode",
  pnpm: "pnpm",
  npm: "npm",
  cargo: "cargo",
  uv: "uv",
  xcode: "Xcode",
  playwright: "Playwright",
  chrome: "Chrome",
  seorak: "Seorak",
  "test-harness": "test harness",
  unknown: "unknown tool",
};

/** A tool's name; one with no words, a name every object inherits included, is said as it is. */
export function toolWords(tool: string): string {
  return Object.hasOwn(TOOL_WORDS, tool) ? TOOL_WORDS[tool]! : tool;
}

// ---------------------------------------------------------------------------
// How a fix request ended (resource-outcomes.ts)
// ---------------------------------------------------------------------------
// The words `seorak reclaim` says for a request's outcome, its reason and why
// an item was left, which the web says too for a row's last outcome. Phrases
// with no closing period: each surface puts them together into sentences
// (resource-row-words.ts `lastOutcomeWords`). Each table is held whole by
// `satisfies`, so a new code without words fails the type check.

/** How a request ended, as a run reports it. `in_flight` is a dry run's only, and never served. */
export const REQUEST_OUTCOME_WORDS = {
  done: "Done",
  skipped: "Skipped",
  expired: "Expired",
  invalid: "Refused",
  bounded: "Stopped at a run bound, and what it did not reach is left as it was",
  abandoned: "Closed out without acting on it: an earlier run took it and stopped before finishing",
  failed: "Failed",
  in_flight: "A run in progress holds this request. A run started now would be refused",
} as const satisfies Record<ResourceRequestOutcome | "in_flight", string>;

/** Why a request ended the way it did. */
export const REQUEST_REASON_WORDS = {
  not_offered: "Seorak does not offer this fix for it",
  not_built: "This fix cannot run here yet",
  ledger_unavailable: "The footprint's ledger could not be read",
  gone: "It is no longer in the footprint",
  stale_fingerprint: "It changed since the fix was asked for. Ask again from the footprint as it is now",
  protected: "It is protected now",
  state_changed: "Its state changed since the fix was asked for",
  unacknowledged: "It needs your review, and the request did not confirm every reason",
  owner_live: "A live session owns it",
  expired: "Its time ran out before a run took it",
  invalid: "It is not a request a run can take",
  item_limit: "The run reached its item bound",
  time_limit: "The run reached its time bound",
  audit_unavailable: "The audit could not be written, so the run stopped before the next item",
  lock_lost: "Another run took the lock, so this run stopped",
  trash_unavailable: "The trash tool is not one Seorak may trust",
  error: "An error stopped it",
} as const satisfies Record<ResourceRequestReason, string>;

/** Why an item was left as it was. */
export const MEMBER_SKIP_WORDS = {
  name_changed: "Its name changed since the scan",
  path_changed: "It is not where the scan found it",
  outside_roots: "It is outside the folders a run may act in",
  gone: "It is no longer there",
  symlink: "It is a link, which a run never follows",
  not_owned: "Another user owns it",
  writable_by_others: "Other users may write in it",
  replaced: "Something else took its place after it was checked",
  mount_point: "It is a mount point",
  protected: "It is protected",
  in_use_unknown: "Whether it is in use could not be told",
  in_use: "In use right now",
  walk_incomplete: "Not every entry in it could be read",
  too_large: "It holds more entries than one removal is sure to finish, so it is left whole",
  checkout_inside: "A git checkout is inside it",
  holds_credentials: "It holds credential files",
  recently_active: "It changed recently",
  byte_limit: "Removing it would pass the run's byte bound",
  set_aside_failed: "It could not be set aside for removal",
  owner_live: "A live session owns it or worked in it",
  tracked_inside: "Git tracks a file inside it",
  not_reproducible: "Nothing proves it comes back once removed",
  dirty: "Git does not ignore this build folder",
  unverified: "Git, or the check beside it, could not answer",
  trash_failed: "The Trash did not take it, so it stays where the run staged it",
  git_running: "A git process was running, so the lock was left in place",
  lock_changed: "What was set aside was not the lock checked, so it was put back or left aside",
  flagged: "A flag or an access rule on it or its folder can stop the removal",
  hard_linked: "It has another name elsewhere, so removing this one would free nothing",
  not_regular: "It is not a regular file where one was expected",
  git_changed: "Git reads the worktree otherwise than when the fix was asked for",
  unpaired: "Git does not show it as a linked worktree of a registered repository",
  worktree_locked: "Git keeps this worktree locked",
  detached: "Its detached HEAD reaches a commit on no remote",
  worktree_refs: "It holds refs only this worktree has, whose commits may be nowhere else",
  reflog_only: "Its history names a commit nothing else keeps, which removing it could lose",
  ignored_entry: "It holds something git ignores that is not a dependency or build folder",
  unguarded: "Its repository could make git run a filter, so git was not asked",
  git_refused: "Git refused the removal before deleting anything",
  tool_unavailable: "No copy of the tool that Seorak trusts was found",
  prune_failed: "The tool's own prune did not finish cleanly",
  prune_timeout: "The tool's own prune ran past its time and was stopped. What it removed stays removed",
} as const satisfies Record<ResourceMemberSkipReason, string>;

/** What to do when a git process kept a lock in place: said after a run, and under a row whose last request met one. */
export const GIT_RUNNING_CENSUS = "Git runs often while an agent runs its tests; run this again when none is.";

/** Once, after a run in which a git process kept any lock in place. */
export const GIT_RUNNING_COPY = `A git process was running, so the locks were left in place. ${GIT_RUNNING_CENSUS}`;
