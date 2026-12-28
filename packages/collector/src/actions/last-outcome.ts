/**
 * How each row's last fix request ended, read from the recent audit for the
 * loopback plane to serve on the row (ADR 011 decision 7, `lastOutcome`).
 *
 * WHAT IS READ. One tail of the audit per answer, through the audit's read
 * side (audit-files.ts `readAuditTails`): the newest `AUDIT_ROTATE_BYTES`
 * across the current file and the files rotated in the last day, the budget
 * the footprint's own drains read (drained.ts). Never every line: rotated
 * files are kept forever, so a read of all of them would grow with no bound.
 *
 * WHAT IS SERVED. For each row, the last `request` line in read order (oldest
 * file first, then line order) whose time is inside the day; never the line
 * with the latest time, since a clock can move back. From it, only its time
 * and its codes: how it ended, why, and each reason an item was left, with no
 * count. No path, location, request ref or anything else a request named.
 *
 * NONE, NEVER A GUESS. A row has no outcome when no such line names it, and
 * when its last line holds a code the catalog does not list, another version,
 * a non-ISO or invalid `at`, or an `at` outside the day: an older line is
 * never served in its place, since that would misstate what happened last.
 * Nothing at all is served when the audit cannot say what happened last
 * (audit-files.ts `readAuditTails` with `strict: true`): the actions folder
 * is not a real folder owned by `uid` and not group- or other-writable, or
 * cannot be listed, or the current file or a file rotated within the day fails
 * the checks or read in that single pass, since the newest lines may be in it.
 * Never throws.
 *
 * Read-only. Its runtime imports are the audit's read side and
 * `@seorak/types`, so the daemons that serve the plane reach no module they
 * did not reach before (scripts/check-actions-boundary.mjs).
 */
import {
  RESOURCE_MEMBER_SKIP_REASONS,
  RESOURCE_REQUEST_OUTCOMES,
  RESOURCE_REQUEST_REASONS,
  type ResourceLastOutcome,
  type ResourceMemberSkipReason,
  type ResourceRequestOutcome,
  type ResourceRequestReason,
} from "@seorak/types";
// Types only, erased at runtime: this module never loads the audit's writer. The checks below pair each catalog with its union.
import type { MemberSkipReason, RequestOutcome, RequestReason } from "./audit.ts";
import { AUDIT_ROTATE_BYTES, readAuditTails } from "./audit-files.ts";

/** True only when `A` and `B` are the same set of codes. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** Names a check that `tsc` refuses unless it holds. */
type Holds<T extends true> = T;
/** The served catalogs (packages/types) and the audit's unions are the same codes: a code added to one side alone fails here. */
export type RequestOutcomesPaired = Holds<Same<ResourceRequestOutcome, RequestOutcome>>;
export type RequestReasonsPaired = Holds<Same<ResourceRequestReason, RequestReason>>;
export type MemberSkipReasonsPaired = Holds<Same<ResourceMemberSkipReason, MemberSkipReason>>;

/** How far back an outcome is served: the day the footprint's drains cover. */
export const LAST_OUTCOME_WINDOW_MS = 24 * 60 * 60_000;

/** UTC ISO-8601 instant only (matching drained.ts), so RFC 2822 comments cannot ride through `at`. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface ReadLastOutcomesOptions {
  /** Whose audit files may be read; the process's own by default. */
  uid?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const listed = <T extends string>(catalog: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (catalog as readonly string[]).includes(value);

/** A request line's codes, or null when one is not in the catalog. */
function outcomeOf(line: Record<string, unknown>, at: string): ResourceLastOutcome | null {
  const { outcome, reason, skipped } = line;
  if (!listed(RESOURCE_REQUEST_OUTCOMES, outcome)) return null;
  if (reason !== null && !listed(RESOURCE_REQUEST_REASONS, reason)) return null;
  if (!isRecord(skipped)) return null;
  for (const [code, count] of Object.entries(skipped)) {
    if (!listed(RESOURCE_MEMBER_SKIP_REASONS, code) || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return null;
  }
  const left = RESOURCE_MEMBER_SKIP_REASONS.filter((code) => (skipped[code] as number | undefined ?? 0) > 0);
  return { at, outcome, reason, left };
}

/** Each row's last outcome within the day before `now`, by local resource id; empty where the audit cannot say. */
export function readLastOutcomes(directory: string | undefined, now: Date, options: ReadLastOutcomesOptions = {}): Map<string, ResourceLastOutcome> {
  try {
    const nowMs = now.getTime();
    // A clock that is no instant bounds no day.
    if (!Number.isFinite(nowMs)) return new Map();
    const sinceMs = nowMs - LAST_OUTCOME_WINDOW_MS;
    const uid = options.uid ?? process.getuid?.() ?? -1;
    // One strict pass: if the folder or any in-window file fails checks or read, nothing is served, never an older line.
    const lines = readAuditTails(directory, uid, AUDIT_ROTATE_BYTES, sinceMs, { strict: true });
    if (lines === null) return new Map();
    /** The last request line's codes per row; null where that line is unreadable or outside the window. */
    const last = new Map<string, ResourceLastOutcome | null>();
    for (const text of lines) {
      let line: unknown;
      try {
        line = JSON.parse(text);
      } catch {
        continue;
      }
      if (!isRecord(line) || line.phase !== "request") continue;
      const { resourceId, at } = line;
      if (typeof resourceId !== "string" || resourceId === "") continue;
      if (line.v !== 1 || typeof at !== "string" || !ISO_INSTANT.test(at)) {
        last.set(resourceId, null);
        continue;
      }
      const atMs = Date.parse(at);
      // Reject calendar date rollovers (e.g. 2026-02-30) that V8 Date.parse silently shifts forward.
      if (!Number.isFinite(atMs) || !new Date(atMs).toISOString().startsWith(at.slice(0, 19)) || atMs < sinceMs) {
        last.set(resourceId, null);
        continue;
      }
      last.set(resourceId, outcomeOf(line, at));
    }
    const served = new Map<string, ResourceLastOutcome>();
    for (const [resourceId, outcome] of last) if (outcome !== null) served.set(resourceId, outcome);
    return served;
  } catch {
    return new Map();
  }
}
