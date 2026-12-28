/**
 * The check of a command whose end comes later, kept without the command.
 *
 * An agent's log has the command in one row and its exit code in another, and the daemon
 * can stop in between. What is held, and saved in the tail state, is what each end would
 * say: closed kinds and yes or no.
 */
import { isDeepStrictEqual } from "node:util";
import type { VerificationCheckKind } from "@seorak/types";
import { VERIFICATION_CHECK_KINDS } from "@seorak/types";
import { answersOf, meaningOf, type CheckResult, type Errexit, type LineEnd } from "./check-result.ts";

const ENDS = ["zero", "failed", "unknown", "not-started"] as const;

/** What each end of one command line says. Without an entry that end says nothing. */
export interface HeldCheck extends Partial<Record<(typeof ENDS)[number], CheckResult>> {
  /** The codes that do not mean what any other failure means, or null for no check. */
  codes?: Record<string, CheckResult | null>;
}

/** What each end would say about a check in the line, or undefined when none says a thing. */
export function holdCheck(commandLine: string, errexit?: Errexit): HeldCheck | undefined {
  const answers = answersOf(commandLine, errexit);
  if (answers === undefined) return undefined;
  const { answer, otherCodes } = answers;
  const held: HeldCheck = {};
  for (const end of ENDS) {
    const result = answer(end === "zero" ? 0 : end);
    if (result !== undefined) held[end] = result;
  }
  if (Object.keys(held).length === 0) return undefined;
  const codes: Record<string, CheckResult | null> = {};
  for (const code of otherCodes) {
    const other = answer(code);
    if (!isDeepStrictEqual(other, held.failed)) codes[code] = other ?? null;
  }
  return Object.keys(codes).length > 0 ? { ...held, codes } : held;
}

/** What `checkResult` says of the line that `held` was read from. */
export function heldCheckResult(held: HeldCheck | undefined, end: LineEnd): CheckResult | undefined {
  if (held === undefined) return undefined;
  const means = meaningOf(end);
  if (means !== "failed") return held[means];
  const code = String(end);
  return held.codes !== undefined && Object.hasOwn(held.codes, code)
    ? (held.codes[code] ?? undefined)
    : held.failed;
}

/** The held check in saved state. An older build saved only a kind, also for a line whose 0
 *  proves nothing (`npm test | tail`), so no pass is said for it. */
export function readHeldCheck(saved: unknown, kind: unknown): HeldCheck | undefined {
  if (saved === null || typeof saved !== "object") {
    if (saved !== undefined || !isCheckKind(kind)) return undefined;
    return { zero: { kind }, failed: { kind, passed: false }, unknown: { kind } };
  }
  const raw = saved as Record<string, unknown>;
  const held: HeldCheck = {};
  for (const end of ENDS) {
    const result = readResult(raw[end], end === "zero");
    if (result !== undefined) held[end] = result;
  }
  if (raw.codes !== null && typeof raw.codes === "object") {
    held.codes = Object.fromEntries(
      Object.entries(raw.codes)
        .filter(([code]) => /^\d{1,3}$/.test(code))
        .map(([code, result]) => [code, readResult(result, false) ?? null]),
    );
  }
  // Codes alone name no check that ran.
  return ENDS.some((end) => held[end] !== undefined) ? held : undefined;
}

/** Only an end with 0 can say that a check passed. */
function readResult(raw: unknown, mayPass: boolean): CheckResult | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const { kind, passed, alsoPassed, unresolved } = raw as Record<string, unknown>;
  const open = readOtherKinds(unresolved, kind);
  const unresolvedToo = open.length > 0 ? { unresolved: open } : {};
  if (!isCheckKind(kind)) return open.length > 0 ? unresolvedToo : undefined;
  const others = mayPass && passed !== false ? readOtherKinds(alsoPassed, kind) : [];
  return {
    kind,
    ...(passed === false || (passed === true && mayPass) ? { passed } : {}),
    ...(others.length > 0 ? { alsoPassed: others } : {}),
    ...unresolvedToo,
  };
}

/** The kinds in saved state that a call may name beside its own. */
export function readOtherKinds(saved: unknown, own: unknown): VerificationCheckKind[] {
  if (!Array.isArray(saved)) return [];
  return VERIFICATION_CHECK_KINDS.filter((kind) => kind !== own && saved.includes(kind));
}

export function isCheckKind(value: unknown): value is VerificationCheckKind {
  return (VERIFICATION_CHECK_KINDS as readonly unknown[]).includes(value);
}

/** What a stored call says of its end. */
export interface CallResultFields {
  errored?: boolean;
  verificationKind?: VerificationCheckKind;
  verificationPassed?: boolean;
  alsoPassedKinds?: VerificationCheckKind[];
  unresolvedKinds?: VerificationCheckKind[];
}

/**
 * The result of a check is the result of its call. A check whose result nobody can tell
 * carries neither flag: the receipt takes `errored: false` beside a kind as a pass.
 */
export function callResultFields(
  check: CheckResult | undefined,
  errored: boolean | undefined,
): CallResultFields {
  const unresolved = check?.unresolved !== undefined ? { unresolvedKinds: check.unresolved } : {};
  if (check?.kind === undefined) return { ...(errored === undefined ? {} : { errored }), ...unresolved };
  return {
    verificationKind: check.kind,
    ...(check.passed !== undefined
      ? { errored: !check.passed, verificationPassed: check.passed }
      : {}),
    ...(check.alsoPassed !== undefined ? { alsoPassedKinds: check.alsoPassed } : {}),
    ...unresolved,
  };
}
