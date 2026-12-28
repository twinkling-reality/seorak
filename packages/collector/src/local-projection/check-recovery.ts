/**
 * local-projection/check-recovery.ts - what it takes to get a failed check to pass again.
 *
 * A loop runs from the first failing run of a check to the next passing run of the
 * same kind, whatever other checks do in between.
 *
 * Mirrors `packages/worker/src/eventlog/checkRecovery.ts` rule for rule.
 */
import {
  VERIFICATION_CHECK_KINDS,
  priceModelUsage,
  type CheckRecoveryPerformance,
  type CheckRecoveryStat,
  type ToolCallEvent,
  type VerificationCheckKind,
} from "@seorak/types";
import { checkResult } from "../integrity/receipt.ts";
import { medianAboveFloor, sumOrNull } from "./performance-math.ts";

/** Single loops of one kind that a session keeps. */
const MAX_LOOPS_PER_KIND = 100;

/** Input, output, cache read, cache write. */
type LoopTokens = [
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  /** The part of the writes that is kept for one hour, when there is any. */
  cacheWrite1h?: number,
];

interface LoopSpend {
  models: Record<string, LoopTokens>;
  /** What a call in the loop cost is unknown: no model to price its tokens by, or usage
   *  that was left out. */
  unpriced?: true;
}

interface OpenLoop extends LoopSpend {
  /** What the session had worked and called when the check failed. */
  sinceMs: number;
  sinceCalls: number;
  edited: boolean;
}

interface ClosedLoop extends LoopSpend {
  ms: number;
  calls: number;
}

interface RecoveryOfKind {
  open?: OpenLoop;
  loops: ClosedLoop[];
  passedWithoutEdit: number;
  dropped: number;
}

export type SessionCheckRecovery = Partial<Record<VerificationCheckKind, RecoveryOfKind>>;

export interface CheckRecoveryState {
  agentWorkingMs: number;
  toolCallCount: number;
  /** Present from the first check on that said whether it passed. A stored state of a
   *  version that did not keep loops has none. */
  recovery?: SessionCheckRecovery;
}

function addSpend(spend: LoopSpend, event: ToolCallEvent): void {
  if (event.models !== undefined && event.models.length > 0) {
    for (const used of event.models) {
      // "constructor" is a member of every object and never the name of a priced model.
      if (!Object.hasOwn(spend.models, used.model) && used.model in spend.models) {
        spend.unpriced = true;
        continue;
      }
      const tokens = (spend.models[used.model] ??= [0, 0, 0, 0]);
      tokens[0] += used.inputTokens;
      tokens[1] += used.outputTokens;
      tokens[2] += used.cacheReadTokens;
      tokens[3] += used.cacheWriteTokens;
      if (used.cacheWrite1hTokens) tokens[4] = (tokens[4] ?? 0) + used.cacheWrite1hTokens;
    }
  } else if (
    event.costUsd > 0 ||
    event.inputTokens + event.outputTokens + event.cacheReadTokens + event.cacheWriteTokens > 0
  ) {
    spend.unpriced = true;
  }
}

/** Fold one call, after the time and the count of the session include it. */
export function foldCheckRecovery(
  state: CheckRecoveryState,
  event: ToolCallEvent,
  isEdit: boolean,
  usageLeftOut = false,
): void {
  for (const ofKind of Object.values(state.recovery ?? {})) {
    if (ofKind.open === undefined) continue;
    if (usageLeftOut) ofKind.open.unpriced = true;
    else addSpend(ofKind.open, event);
    if (isEdit) ofKind.open.edited = true;
  }

  const { verificationKind: kind } = event;
  const passed = checkResult(event);
  for (const other of event.alsoPassedKinds ?? []) closeLoop(state, other);
  if (kind === undefined || passed === null) return;
  const recovery = (state.recovery ??= {});

  if (!passed) {
    const ofKind = (recovery[kind] ??= { loops: [], passedWithoutEdit: 0, dropped: 0 });
    ofKind.open ??= {
      sinceMs: state.agentWorkingMs,
      sinceCalls: state.toolCallCount,
      edited: false,
      models: {},
    };
    return;
  }

  closeLoop(state, kind);
}

/** A check of this kind passed: the loop that waits for it, if any, ends here. */
function closeLoop(state: CheckRecoveryState, kind: VerificationCheckKind): void {
  const ofKind = state.recovery?.[kind];
  if (ofKind?.open === undefined) return;
  const { sinceMs, sinceCalls, edited, ...spend } = ofKind.open;
  delete ofKind.open;
  if (!edited) ofKind.passedWithoutEdit += 1;
  if (ofKind.loops.length < MAX_LOOPS_PER_KIND) {
    ofKind.loops.push({
      ms: state.agentWorkingMs - sinceMs,
      calls: state.toolCallCount - sinceCalls,
      ...spend,
    });
  } else {
    ofKind.dropped += 1;
  }
}

/** Null unless every token of the loop has a price. */
function loopCost(loop: LoopSpend): number | null {
  if (loop.unpriced === true) return null;
  const costs: number[] = [];
  for (const [model, tokens] of Object.entries(loop.models)) {
    const [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheWrite1hTokens = 0] = tokens;
    const cost = priceModelUsage(model, {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheWrite1hTokens,
    });
    if (!cost.priced) return null;
    costs.push(cost.costUsd);
  }
  return sumOrNull(costs);
}

interface RecoveryAcc {
  ms: number[];
  calls: number[];
  costs: number[];
  passedWithoutEdit: number;
  unresolved: number;
  dropped: number;
}

const newAcc = (): RecoveryAcc => ({
  ms: [],
  calls: [],
  costs: [],
  passedWithoutEdit: 0,
  unresolved: 0,
  dropped: 0,
});

function finalize(acc: RecoveryAcc): CheckRecoveryStat {
  return {
    loops: acc.ms.length + acc.dropped,
    passedWithoutEdit: acc.passedWithoutEdit,
    unresolved: acc.unresolved,
    medianActiveMsToGreen: medianAboveFloor(acc.ms),
    medianCallsToGreen: medianAboveFloor(acc.calls),
    pricedLoops: acc.costs.length,
    medianCostUsd: medianAboveFloor(acc.costs),
    droppedCount: acc.dropped,
  };
}

export interface CheckRecoverySessionInput {
  recovery: SessionCheckRecovery | undefined;
  /** The agent reports what each call cost. */
  pricesCalls: boolean;
}

/** Reduce the sessions of a window whose agents report passes and failures. */
export function buildCheckRecovery(
  sessions: readonly CheckRecoverySessionInput[],
): CheckRecoveryPerformance | null {
  const overall = newAcc();
  const byKind = new Map<VerificationCheckKind, RecoveryAcc>();
  let sessionsObserved = 0;

  for (const { recovery, pricesCalls } of sessions) {
    if (recovery === undefined) continue;
    sessionsObserved += 1;
    for (const kind of VERIFICATION_CHECK_KINDS) {
      const ofKind = recovery[kind];
      if (ofKind === undefined) continue;
      let kindAcc = byKind.get(kind);
      if (kindAcc === undefined) byKind.set(kind, (kindAcc = newAcc()));
      const costs = pricesCalls
        ? ofKind.loops.map(loopCost).filter((cost) => cost !== null)
        : [];
      for (const acc of [overall, kindAcc]) {
        for (const loop of ofKind.loops) {
          acc.ms.push(loop.ms);
          acc.calls.push(loop.calls);
        }
        acc.costs.push(...costs);
        acc.passedWithoutEdit += ofKind.passedWithoutEdit;
        acc.dropped += ofKind.dropped;
        if (ofKind.open !== undefined) acc.unresolved += 1;
      }
    }
  }

  if (sessionsObserved === 0) return null;
  return {
    ...finalize(overall),
    sessionsObserved,
    byKind: VERIFICATION_CHECK_KINDS.flatMap((kind) => {
      const acc = byKind.get(kind);
      return acc === undefined
        ? []
        : [{ kind, ...finalize(acc), costUsd: sumOrNull(acc.costs) }];
    }),
  };
}
