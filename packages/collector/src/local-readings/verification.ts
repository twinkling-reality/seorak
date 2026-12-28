/**
 * The run verification receipt a session earns from its own `tool.call` events
 * (ADR 010), and the one shape a stored receipt is answered in.
 */
import {
  VERIFICATION_CHECK_KINDS,
  type RunVerificationReceipt,
  type RunVerificationStatus,
  type SessionHygieneFacts,
  type ToolCallEvent,
  type VerificationCheckKind,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import {
  checkResult,
  computeRunVerificationReceipt,
  isEvidence,
  hasPassingCheck,
} from "../integrity/receipt.ts";
import { isNewerByAtAndId } from "./row-order.ts";

export function normalizeVerifiedKinds(
  kinds: readonly VerificationCheckKind[],
): VerificationCheckKind[] {
  const present = new Set(kinds);
  return VERIFICATION_CHECK_KINDS.filter((kind) => present.has(kind));
}

function normalizeStoredReceipt(receipt: RunVerificationReceipt): RunVerificationReceipt {
  return {
    status: receipt.status,
    editCalls: receipt.editCalls,
    verifiedKinds: normalizeVerifiedKinds(receipt.verifiedKinds),
    verificationRunsTotal: receipt.verificationRunsTotal,
    verificationRunsPassed: receipt.verificationRunsPassed,
    lastVerificationPassed: receipt.lastVerificationPassed,
    unverifiedEditsAfterCheck: receipt.unverifiedEditsAfterCheck,
    hygiene: {
      diffInspected: receipt.hygiene.diffInspected,
      testFilesDeleted: receipt.hygiene.testFilesDeleted,
      testCasesDeleted: receipt.hygiene.testCasesDeleted,
      skipsAdded: receipt.hygiene.skipsAdded,
      suppressionsAdded: receipt.hygiene.suppressionsAdded,
      editThrashFiles: receipt.hygiene.editThrashFiles,
      assertionsWeakened: receipt.hygiene.assertionsWeakened ?? 0,
      gateFilesModified: receipt.hygiene.gateFilesModified ?? 0,
      emptyCatchesAdded: receipt.hygiene.emptyCatchesAdded ?? 0,
    },
  };
}

/** One session's `session.integrity` and `tool.call` rows, oldest first. */
export type RunVerificationRow = { kind: string; at: string; seq: number; payload_json: string };

/**
 * What those rows say about the run: its edits and checks in order, and the newest
 * stored receipt, or null when none was stored or a later call outdated it. A pass in
 * any stored receipt is on record, also when the calls that remain do not show it.
 */
export function foldRunVerificationRows(rows: Iterable<RunVerificationRow>): {
  toolCalls: ToolCallEvent[];
  currentReceipt: RunVerificationReceipt | null;
  failedSince: VerificationCheckKind[];
  passInReceipt: boolean;
} {
  const toolCalls: ToolCallEvent[] = [];
  const checks: Array<{ seq: number; call: ToolCallEvent }> = [];
  let latestIntegrity: {
    at: string;
    seq: number;
    eventId: string;
    receipt: RunVerificationReceipt;
  } | null = null;
  let toolCallAfterIntegrity = false;
  let passInReceipt = false;

  for (const raw of rows) {
    try {
      const payload = JSON.parse(raw.payload_json);
      // With no receipt yet to outdate, a call that is neither says nothing, and
      // validating those is a third of the cost of a long run.
      if (raw.kind === "tool.call" && latestIntegrity === null && !isEvidence(payload)) {
        continue;
      }
      const parsed = parseSessionEvent(payload);
      if (!parsed || parsed.kind !== raw.kind) continue;
      if (parsed.kind === "session.integrity") {
        passInReceipt ||= hasPassingCheck(parsed.receipt);
        if (
          latestIntegrity === null ||
          isNewerByAtAndId(
            { at: raw.at, eventId: parsed.eventId },
            { at: latestIntegrity.at, eventId: latestIntegrity.eventId },
          )
        ) {
          latestIntegrity = {
            at: raw.at,
            seq: raw.seq,
            eventId: parsed.eventId,
            receipt: normalizeStoredReceipt(parsed.receipt),
          };
          toolCallAfterIntegrity = false;
        }
      } else if (parsed.kind === "tool.call") {
        if (isEvidence(parsed)) toolCalls.push(parsed);
        if (parsed.verificationKind !== undefined) checks.push({ seq: raw.seq, call: parsed });
        if (latestIntegrity !== null) {
          toolCallAfterIntegrity = true;
        }
      }
    } catch {
      // Corrupt row skipped.
    }
  }

  return {
    toolCalls,
    currentReceipt:
      latestIntegrity !== null && !toolCallAfterIntegrity
        ? latestIntegrity.receipt
        : null,
    failedSince: latestIntegrity === null ? [] : kindsFailedSince(latestIntegrity.seq, checks),
    passInReceipt,
  };
}

/**
 * The kinds whose failure was stored after a receipt, with no pass of the kind behind it.
 * A tailer stores a receipt also while a check still runs, and counts it without a result.
 * No time tells that: the duration of a call can be missing, or leave out what it waited.
 */
export function kindsFailedSince(
  receiptSeq: number,
  calls: Iterable<{ seq: number; call: ToolCallEvent }>,
): VerificationCheckKind[] {
  const last = new Map<VerificationCheckKind, { seq: number; passed: boolean }>();
  for (const { seq, call } of calls) {
    const passed = checkResult(call);
    const results = (call.alsoPassedKinds ?? []).map((kind) => ({ kind, passed: true }));
    if (passed !== null) results.push({ kind: call.verificationKind!, passed });
    for (const result of results) {
      if (seq < (last.get(result.kind)?.seq ?? seq)) continue;
      last.set(result.kind, { seq, passed: result.passed });
    }
  }
  return VERIFICATION_CHECK_KINDS.filter((kind) => {
    const check = last.get(kind);
    return check !== undefined && !check.passed && check.seq > receiptSeq;
  });
}

/**
 * A stored receipt, counted again when the run has an edit or a check that it does not
 * hold: one stored late, with an earlier time, or while the receipt was being built, or
 * past the 10,000 events a hook's receipt once covered. The counts tell, not the order of
 * the rows, because clocks step back and imports and uploads store rows in their own order.
 * They do not tell of a check that still ran and failed later. For that one alone the order
 * counts (`kindsFailedSince`), and only where the times of the calls leave it open as well.
 *
 * A receipt can also rest on what no call here shows: a harness that sends no failed checks,
 * or a credential limited to dates. So the calls can make its answer worse, never better.
 * What only the diff could show is kept. The hosted worker keeps its own copy, held to this
 * one by `private-query-parity:test`.
 */
export function completeStoredReceipt(
  receipt: RunVerificationReceipt,
  calls: readonly ToolCallEvent[],
  agent: string,
  failedSince: readonly VerificationCheckKind[] = [],
): RunVerificationReceipt {
  const counted =
    agent === "codex" ? calls.filter((call) => !maybeRefusedPatch(call)) : calls;
  const recounted = deriveRunVerificationReceiptFromToolCalls(counted, agent, receipt.hygiene);
  const extra = [
    recounted.editCalls - receipt.editCalls,
    recounted.verificationRunsPassed - receipt.verificationRunsPassed,
    // Failed, or with an unknown outcome.
    recounted.verificationRunsTotal -
      recounted.verificationRunsPassed -
      (receipt.verificationRunsTotal - receipt.verificationRunsPassed),
  ];
  const stillOpen = failedSince.filter((kind) => !recounted.verifiedKinds.includes(kind));
  if (stillOpen.length === 0 && !extra.some((count) => count > 0)) return receipt;
  const worse = TROUBLE[recounted.status] - TROUBLE[receipt.status];
  const holdsAll = extra.every((count) => count >= 0);
  if (worse > 0 || (worse === 0 && holdsAll)) return recounted;
  if (stillOpen.length === 0) return receipt;
  // Blocked already, by an edit that the calls do not show. The failure is one more reason.
  return {
    ...receipt,
    lastVerificationPassed: false,
    verifiedKinds: receipt.verifiedKinds.filter((kind) => !stillOpen.includes(kind)),
  };
}

const TROUBLE: Record<RunVerificationStatus, number> = {
  clean: 0,
  hygiene_warning: 1,
  stale_verification: 2,
  unverified: 3,
};

/** Codex stores a patch that changed nothing without an error mark, and without a file or lines. */
function maybeRefusedPatch(call: ToolCallEvent): boolean {
  return (
    call.toolName === "ApplyPatch" && call.fileId === undefined && call.linesAdded === undefined
  );
}

/**
 * The receipt of a run that stored none, or none since its last call, by the rule that
 * will store one when it ends. `calls` come in the order they were stored.
 */
export function deriveRunVerificationReceiptFromToolCalls(
  calls: readonly ToolCallEvent[],
  agent: string,
  diffHygiene?: Omit<SessionHygieneFacts, "editThrashFiles"> & { editThrashFiles?: number },
): RunVerificationReceipt {
  return computeRunVerificationReceipt(
    calls,
    diffHygiene === undefined ? undefined : { editThrashFiles: 0, ...diffHygiene },
    { preserveSameTimestampOrder: true, agent },
  );
}
