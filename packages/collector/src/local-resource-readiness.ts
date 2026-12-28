/**
 * local-resource-readiness.ts -- Strictly read-only, content-free local
 * resource readiness reader and deterministic preflight/verify-run evaluators
 * (ADR 010 + ADR 011).
 *
 * SAFETY INVARIANTS:
 * - Never spawns OS commands (`df`, `ps`, `lsof`, `git`).
 * - Never imports `actions/*` or `capacity-observation.ts`.
 * - Never creates, upgrades, mutates, or renames `resources.sqlite` (uses
 *   `openResourceStoreReadOnly` exclusively).
 * - Never emits paths, PIDs, branches, SHAs, labels, patterns, or commands.
 * - Fails closed to honest-empty (`observed: false`) whenever `resources.sqlite`
 *   is absent, unreadable, corrupt, schema-mismatched, or stale (> 1h).
 */
import {
  FOOTPRINT_LAYERS,
  RESOURCE_KINDS,
  type DiskPressureBand,
  type PreflightBlockingReason,
  type PreflightCautionReason,
  type PreflightStatus,
  type PreflightVerdict,
  type PrivateDiskReadiness,
  type PrivateLeakReadiness,
  type PrivateLockReadiness,
  type PrivatePreflightCollisionItem,
  type PrivatePreflightQuotaItem,
  type PrivatePreflightReading,
  type PrivateResourceReadiness,
  type PrivateVerifyHandoffReadiness,
  type ResourceKind,
  type RunVerificationReceipt,
  type VerificationCheckKind,
  type VerifyAdvisoryReason,
  type VerifyBlockingReason,
  type VerifyHandoffVerdict,
} from "@seorak/types";
import { hasPassingCheck } from "./integrity/receipt.ts";
import {
  SAFE_MAX_AGE_MS,
  buildFootprint,
  type LocalFootprint,
} from "./resources/query.ts";
import {
  openResourceStoreReadOnly,
  type LeakRecord,
} from "./resources/store.ts";

/**
 * Maximum age of a completed `resources.sqlite` scan pass before readiness
 * fails closed as stale. Matches `SAFE_MAX_AGE_MS` / `CLASSIFY_FACTS_MAX_AGE_MS`.
 */
export const RESOURCE_READINESS_MAX_AGE_MS = SAFE_MAX_AGE_MS;

const GiB = 1024 ** 3;
/** Matches ADR 011 Decision 6 (`capacity.ts` `DEFAULT_CAPACITY_SETTINGS`). */
const DISK_LOW_MIN_BYTES = 20 * GiB;
const DISK_LOW_FRACTION = 0.05;
const DISK_CAUTION_MIN_BYTES = 40 * GiB;
const DISK_CAUTION_FRACTION = 0.10;

export interface LocalResourceReadinessInput {
  directory?: string;
  now: Date;
  /** Target repo id when scoped to a project or session; null for portfolio. */
  repoId: string | null;
  /** False when the integration credential is project-restricted (ADR 011). */
  includeMachineWide: boolean;
}

export type LocalResourceReadinessReader = (
  input: LocalResourceReadinessInput,
) => PrivateResourceReadiness;

function unobservedDisk(): PrivateDiskReadiness {
  return {
    observed: false,
    volumeFreeBytes: null,
    volumeTotalBytes: null,
    reclaimableSafeBytes: null,
    pressure: null,
  };
}

function unobservedLeaks(): PrivateLeakReadiness {
  return {
    openCount: null,
    repoOpenCount: null,
    bytesPerDay: null,
    kinds: [],
  };
}

function unobservedLocks(): PrivateLockReadiness {
  return {
    staleCount: null,
    repoStaleCount: null,
  };
}

/** Honest-empty local resource readiness snapshot (shared by absent/stale/worker paths). */
export function unobservedResourceReadiness(
  options: { observedAt?: string | null; stale?: boolean } = {},
): PrivateResourceReadiness {
  return {
    observed: false,
    observedAt: options.observedAt ?? null,
    stale: options.stale ?? false,
    disk: unobservedDisk(),
    leaks: unobservedLeaks(),
    locks: unobservedLocks(),
  };
}

export function classifyDiskPressure(
  freeBytes: number,
  totalBytes: number,
): DiskPressureBand {
  const lowFloor = Math.max(DISK_LOW_MIN_BYTES, DISK_LOW_FRACTION * totalBytes);
  if (freeBytes < lowFloor) return "low";
  const cautionFloor = Math.max(
    DISK_CAUTION_MIN_BYTES,
    DISK_CAUTION_FRACTION * totalBytes,
  );
  if (freeBytes < cautionFloor) return "caution";
  return "ok";
}

function reclaimableSafeBytesOf(footprint: LocalFootprint): number | null {
  const parts = [
    ...footprint.projects.flatMap((project) =>
      FOOTPRINT_LAYERS.map((layer) => project.layers[layer].safeBytes),
    ),
    ...footprint.machine.layers.map((layer) => layer.totals.safeBytes),
  ];
  let sum = 0;
  let measured = false;
  let unmeasured = false;
  for (const value of parts) {
    if (value === null) {
      unmeasured = true;
    } else {
      sum += value;
      if (value > 0) measured = true;
    }
  }
  return unmeasured && !measured ? null : sum;
}

function readDiskPosture(
  store: NonNullable<ReturnType<typeof openResourceStoreReadOnly>>,
  now: Date,
): PrivateDiskReadiness {
  const rawVolume = store.readState("volume") as
    | { totalBytes?: unknown; freeBytes?: unknown }
    | null;
  if (
    typeof rawVolume?.totalBytes !== "number" ||
    !Number.isFinite(rawVolume.totalBytes) ||
    rawVolume.totalBytes <= 0 ||
    typeof rawVolume.freeBytes !== "number" ||
    !Number.isFinite(rawVolume.freeBytes) ||
    rawVolume.freeBytes < 0 ||
    rawVolume.freeBytes > rawVolume.totalBytes
  ) {
    return unobservedDisk();
  }
  const footprint = buildFootprint(store, { now });
  return {
    observed: true,
    volumeFreeBytes: rawVolume.freeBytes,
    volumeTotalBytes: rawVolume.totalBytes,
    reclaimableSafeBytes: reclaimableSafeBytesOf(footprint),
    pressure: classifyDiskPressure(rawVolume.freeBytes, rawVolume.totalBytes),
  };
}

function readLeakPosture(
  store: NonNullable<ReturnType<typeof openResourceStoreReadOnly>>,
  repoId: string | null,
  includeMachineWide: boolean,
): PrivateLeakReadiness {
  const seen7d = new Set<string>();
  const openById = new Map<string, LeakRecord>();
  // Prefer the fresher 7-day window whenever a leakId appears in both windows:
  // a 7-day "fixed" or "fix_pending" row must shadow a stale 30-day "open" row.
  for (const record of store.listLeakRecords(7)) {
    seen7d.add(record.leakId);
    if (record.status === "open") {
      openById.set(record.leakId, record);
    }
  }
  for (const record of store.listLeakRecords(30)) {
    if (record.status === "open" && !seen7d.has(record.leakId)) {
      openById.set(record.leakId, record);
    }
  }

  const visible: LeakRecord[] = [];
  for (const record of openById.values()) {
    if (!includeMachineWide) {
      if (repoId === null || record.repoId !== repoId) continue;
    }
    visible.push(record);
  }

  let repoOpenCount: number | null = repoId === null ? null : 0;
  let measuredCount = 0;
  let bytesPerDaySum = 0;
  const kindSet = new Set<ResourceKind>();

  for (const record of visible) {
    if (repoId !== null && record.repoId === repoId) {
      repoOpenCount = (repoOpenCount ?? 0) + 1;
    }
    if (
      typeof record.bytesPerDay === "number" &&
      Number.isFinite(record.bytesPerDay) &&
      record.bytesPerDay >= 0
    ) {
      measuredCount += 1;
      bytesPerDaySum += record.bytesPerDay;
    }
    kindSet.add(record.kind);
  }

  const bytesPerDay =
    visible.length === 0
      ? 0
      : measuredCount === 0
        ? null
        : Math.round(bytesPerDaySum);

  return {
    openCount: visible.length,
    repoOpenCount,
    bytesPerDay,
    kinds: RESOURCE_KINDS.filter((kind) => kindSet.has(kind)),
  };
}

function readLockPosture(
  store: NonNullable<ReturnType<typeof openResourceStoreReadOnly>>,
  repoId: string | null,
  includeMachineWide: boolean,
): PrivateLockReadiness {
  if (!includeMachineWide && repoId === null) {
    return { staleCount: 0, repoStaleCount: null };
  }

  const rows = (
    includeMachineWide
      ? store.db
          .prepare(
            `SELECT repo_id, COUNT(*) AS count
               FROM resource
              WHERE gone_at IS NULL
                AND EXISTS (
                  SELECT 1 FROM json_each(reasons_json) WHERE value = 'stale_lock'
                )
              GROUP BY repo_id`,
          )
          .all()
      : store.db
          .prepare(
            `SELECT repo_id, COUNT(*) AS count
               FROM resource
              WHERE gone_at IS NULL
                AND repo_id = ?
                AND EXISTS (
                  SELECT 1 FROM json_each(reasons_json) WHERE value = 'stale_lock'
                )
              GROUP BY repo_id`,
          )
          .all(repoId)
  ) as Array<{ repo_id?: unknown; count?: unknown }>;

  let staleCount = 0;
  let repoStaleCount: number | null = repoId === null ? null : 0;

  for (const row of rows) {
    const count = Number(row.count ?? 0);
    if (!Number.isFinite(count) || count <= 0) continue;
    staleCount += count;
    if (repoId !== null && typeof row.repo_id === "string" && row.repo_id === repoId) {
      repoStaleCount = (repoStaleCount ?? 0) + count;
    }
  }

  return { staleCount, repoStaleCount };
}

const STRICT_ISO_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

function parseStrictIsoUtc(value: unknown): { ms: number; iso: string } | null {
  if (typeof value !== "string") return null;
  const match = STRICT_ISO_UTC_RE.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const parsed = new Date(ms);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day ||
    parsed.getUTCHours() !== hour ||
    parsed.getUTCMinutes() !== minute ||
    parsed.getUTCSeconds() !== second
  ) {
    return null;
  }
  return { ms, iso: parsed.toISOString() };
}

/**
 * Read bounded, content-free readiness facts from local `resources.sqlite`
 * strictly read-only. Returns honest-empty whenever the store is absent,
 * unreadable, corrupt, has no completed pass, or is older than 1 hour.
 */
export function readLocalResourceReadiness(
  input: LocalResourceReadinessInput,
): PrivateResourceReadiness {
  const store = openResourceStoreReadOnly(input.directory);
  if (store === null) return unobservedResourceReadiness();

  try {
    const rawPass = store.readState("pass") as { completedAt?: unknown } | null;
    const parsedPass = parseStrictIsoUtc(rawPass?.completedAt);
    if (parsedPass === null) return unobservedResourceReadiness();

    const ageMs = input.now.getTime() - parsedPass.ms;
    if (
      !Number.isFinite(ageMs) ||
      ageMs < 0 ||
      ageMs >= RESOURCE_READINESS_MAX_AGE_MS
    ) {
      return unobservedResourceReadiness({
        observedAt: parsedPass.iso,
        stale: true,
      });
    }

    const disk = input.includeMachineWide
      ? readDiskPosture(store, input.now)
      : unobservedDisk();
    const leaks = readLeakPosture(store, input.repoId, input.includeMachineWide);
    const locks = readLockPosture(store, input.repoId, input.includeMachineWide);

    return {
      observed: true,
      observedAt: parsedPass.iso,
      stale: false,
      disk,
      leaks,
      locks,
    };
  } catch {
    return unobservedResourceReadiness();
  } finally {
    try {
      store.close();
    } catch {
      // Ignore close failures on read-only handle.
    }
  }
}

export interface PreflightReadinessEvaluationInput {
  machine: PrivatePreflightReading["machine"];
  collisions: readonly Pick<PrivatePreflightCollisionItem, "sameRootTree">[];
  activeSessionCount: number;
  quotaHeadroom: readonly Pick<
    PrivatePreflightQuotaItem,
    "remainingUpperBoundPercent"
  >[];
  recentVerification: PrivatePreflightReading["recentVerification"];
  /** A recent run has edits that its strongest check did not see, whatever its status. */
  recentUncheckedEdits: boolean;
  /** A recent run reports diff hygiene or thrash, whatever its status. */
  recentHygieneWarning: boolean;
  resources: PrivateResourceReadiness;
}

export interface PreflightReadinessEvaluation {
  status: PreflightStatus;
  verdict: PreflightVerdict;
  blockingReasons: PreflightBlockingReason[];
  cautionReasons: PreflightCautionReason[];
}

/**
 * Deterministically derive preflight status, actionable proceed/caution/hold
 * verdict, and canonical content-free reasons. Mirrored identically in
 * `packages/worker/src/private-queries/shared.ts`.
 */
export function evaluatePreflightReadiness(
  input: PreflightReadinessEvaluationInput,
): PreflightReadinessEvaluation {
  const blockingReasons: PreflightBlockingReason[] = [];
  if (input.machine.saturated === true) {
    blockingReasons.push("machine_saturated");
  }
  if (input.collisions.some((item) => !item.sameRootTree)) {
    blockingReasons.push("independent_file_collision");
  }
  if (input.quotaHeadroom.some((item) => item.remainingUpperBoundPercent <= 5)) {
    blockingReasons.push("quota_exhausted");
  }
  if (
    input.resources.observed &&
    input.resources.disk.observed &&
    input.resources.disk.pressure === "low"
  ) {
    blockingReasons.push("disk_low");
  }
  if (
    input.resources.observed &&
    input.resources.locks.repoStaleCount !== null &&
    input.resources.locks.repoStaleCount > 0
  ) {
    blockingReasons.push("repo_stale_git_lock");
  }

  const cautionReasons: PreflightCautionReason[] = [];
  if (input.collisions.some((item) => item.sameRootTree)) {
    cautionReasons.push("same_tree_file_collision");
  }
  if (input.activeSessionCount >= 2) {
    cautionReasons.push("concurrent_active_sessions");
  }
  if (
    input.quotaHeadroom.some(
      (item) =>
        item.remainingUpperBoundPercent > 5 &&
        item.remainingUpperBoundPercent <= 20,
    )
  ) {
    cautionReasons.push("quota_low");
  }
  if (input.recentUncheckedEdits) {
    cautionReasons.push("recent_stale_verification");
  }
  if (input.recentHygieneWarning) {
    cautionReasons.push("recent_hygiene_warning");
  }
  if (
    input.resources.observed &&
    input.resources.disk.observed &&
    input.resources.disk.pressure === "caution"
  ) {
    cautionReasons.push("disk_caution");
  }
  if (
    input.resources.observed &&
    input.resources.leaks.openCount !== null &&
    input.resources.leaks.openCount > 0
  ) {
    cautionReasons.push("open_resource_leaks");
  }
  if (
    input.resources.observed &&
    input.resources.locks.staleCount !== null &&
    input.resources.locks.staleCount > 0 &&
    (input.resources.locks.repoStaleCount === null ||
      input.resources.locks.staleCount > input.resources.locks.repoStaleCount)
  ) {
    cautionReasons.push("stale_git_lock");
  }

  if (blockingReasons.length > 0) {
    return {
      status: "congested",
      verdict: "hold",
      blockingReasons,
      cautionReasons,
    };
  }
  if (cautionReasons.length > 0) {
    return {
      status: "caution",
      verdict: "caution",
      blockingReasons,
      cautionReasons,
    };
  }
  return {
    status: "clear",
    verdict: "proceed",
    blockingReasons,
    cautionReasons,
  };
}

/**
 * Deterministically derive handoff readiness (`ready` | `caution` | `blocked`)
 * and canonical content-free blocking/advisory reasons from a session's
 * `RunVerificationReceipt` plus read-only local resource readiness. Mirrored
 * identically in `packages/worker/src/private-queries/shared.ts`.
 */
export function evaluateVerifyHandoffReadiness(
  receipt: RunVerificationReceipt,
  resources: PrivateResourceReadiness,
  unknownChecks: readonly VerificationCheckKind[] = [],
): PrivateVerifyHandoffReadiness {
  const blockingReasons: VerifyBlockingReason[] = [];
  if (receipt.editCalls > 0 && !hasPassingCheck(receipt)) {
    blockingReasons.push("unverified_edits");
  }
  if (receipt.lastVerificationPassed === false) {
    blockingReasons.push("last_verification_failed");
  }
  if (receipt.unverifiedEditsAfterCheck > 0) {
    blockingReasons.push("stale_verification_after_edit");
  }
  if (receipt.hygiene.testFilesDeleted > 0) {
    blockingReasons.push("test_files_deleted");
  }
  if (receipt.hygiene.testCasesDeleted > 0) {
    blockingReasons.push("test_cases_deleted");
  }
  if (receipt.hygiene.skipsAdded > 0) {
    blockingReasons.push("skips_added");
  }
  if (receipt.hygiene.suppressionsAdded > 0) {
    blockingReasons.push("suppressions_added");
  }
  if (receipt.hygiene.assertionsWeakened > 0) {
    blockingReasons.push("assertions_weakened");
  }
  if (receipt.hygiene.gateFilesModified > 0) {
    blockingReasons.push("gate_files_modified");
  }
  if (receipt.hygiene.emptyCatchesAdded > 0) {
    blockingReasons.push("empty_catches_added");
  }
  if (
    resources.observed &&
    resources.locks.repoStaleCount !== null &&
    resources.locks.repoStaleCount > 0
  ) {
    blockingReasons.push("repo_stale_git_lock");
  }
  if (
    resources.observed &&
    resources.disk.observed &&
    resources.disk.pressure === "low"
  ) {
    blockingReasons.push("disk_low");
  }

  const advisoryReasons: VerifyAdvisoryReason[] = [];
  if (unknownChecks.length > 0) {
    advisoryReasons.push("check_result_unknown");
  }
  if (receipt.hygiene.editThrashFiles > 0) {
    advisoryReasons.push("edit_thrash");
  }
  if (receipt.editCalls > 0 && !receipt.hygiene.diffInspected) {
    advisoryReasons.push("diff_not_inspected");
  }
  if (
    resources.observed &&
    resources.disk.observed &&
    resources.disk.pressure === "caution"
  ) {
    advisoryReasons.push("disk_caution");
  }
  if (
    resources.observed &&
    resources.leaks.openCount !== null &&
    resources.leaks.openCount > 0
  ) {
    advisoryReasons.push("open_resource_leaks");
  }
  if (
    resources.observed &&
    resources.locks.staleCount !== null &&
    resources.locks.staleCount > 0 &&
    (resources.locks.repoStaleCount === null ||
      resources.locks.staleCount > resources.locks.repoStaleCount)
  ) {
    advisoryReasons.push("stale_git_lock");
  }

  const verdict: VerifyHandoffVerdict =
    blockingReasons.length > 0
      ? "blocked"
      : advisoryReasons.length > 0
        ? "caution"
        : "ready";

  return {
    verdict,
    blockingReasons,
    advisoryReasons,
  };
}
