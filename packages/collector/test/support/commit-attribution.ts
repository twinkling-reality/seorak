/**
 * One commit-attribution tick for tests that look at the credit and not at the daemon.
 */
import {
  type CommitWatchState,
  type RepoAttribution,
  creditCommits,
  landedCommits,
} from "../../src/commit-watcher.ts";
import type { FileTouchLedger } from "../../src/ledger.ts";
import { loadRegistry } from "../../src/registry.ts";

/**
 * Credit what landed in every registered repo since `state`, against a ledger that was
 * folded before. The state that is returned is not saved, and `state` is left as it was.
 */
export async function sweepCommitAttribution(
  ledger: FileTouchLedger,
  nowMs: number,
  state: CommitWatchState,
): Promise<{ results: RepoAttribution[]; state: CommitWatchState }> {
  const results: RepoAttribution[] = [];
  const next: CommitWatchState = { version: 1, repos: { ...state.repos }, owed: [...state.owed] };
  for (const [repoId, entry] of Object.entries(loadRegistry())) {
    const landed = await landedCommits(repoId, entry, next.repos[repoId], nowMs);
    if (landed === null) continue;
    const credited = creditCommits(next, repoId, entry, landed, ledger, nowMs);
    if (credited !== null) results.push(credited);
  }
  return { results, state: next };
}
