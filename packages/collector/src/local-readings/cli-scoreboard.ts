/**
 * The scoreboard of the repository a command runs in, or of every repository, for
 * `seorak scoreboard` and the terminal's chat. The plane folds its own, and shares
 * the shape of the result. Apart from `scoreboard.ts` because it
 * reads that repository from git, which the private query never does.
 */
import type { PrivateRepoScoreboard, UsageCountedSince, WithUsageCounting } from "@seorak/types";
import { repoIdentityForReading } from "../git.ts";
import { withExistingHistory, withReadSnapshot } from "./history.ts";
import { foldScoreboard, readScoreboardRowsOn } from "./scoreboard.ts";
import { DAY_MS } from "./time.ts";

/** The shared scoreboard, with two of its counts repeated at the top level. */
export interface CliScoreboardResult extends PrivateRepoScoreboard {
  rangeDays: 7 | 30 | 90;
  scope: string;
  staleVerificationSessions: number;
  topReworkFilesCount: number;
  usageCountedSince?: UsageCountedSince[];
}

export function cliScoreboardResult(
  rangeDays: 7 | 30 | 90,
  scope: string,
  scoreboard: WithUsageCounting<PrivateRepoScoreboard>,
): CliScoreboardResult {
  return {
    rangeDays,
    scope,
    verificationKindsObserved: scoreboard.verificationKindsObserved,
    reworkHotspotCount: scoreboard.reworkHotspotCount,
    topReworkFilesCount: scoreboard.reworkHotspotCount,
    staleVerificationSessions: scoreboard.integrity.staleVerificationCount,
    integrity: scoreboard.integrity,
    byAgent: scoreboard.byAgent,
    byModel: scoreboard.byModel,
    ...(scoreboard.usageCountedSince !== undefined
      ? { usageCountedSince: scoreboard.usageCountedSince }
      : {}),
  };
}

export function buildCliScoreboard(options: {
  rangeDays?: 7 | 30 | 90;
  all?: boolean;
  cwd?: string;
  directory?: string;
  nowMs?: number;
} = {}): CliScoreboardResult {
  const rangeDays = options.rangeDays ?? 30;
  const nowMs = options.nowMs ?? Date.now();
  const since = new Date(nowMs - rangeDays * DAY_MS).toISOString();
  const until = new Date(nowMs).toISOString();
  const repo = options.all ? null : repoIdentityForReading(options.cwd ?? process.cwd());
  const scope = repo?.repoLabel ?? "portfolio";

  const answer = (scoreboard: WithUsageCounting<PrivateRepoScoreboard>): CliScoreboardResult =>
    cliScoreboardResult(rangeDays, scope, scoreboard);

  return withExistingHistory(
    options.directory,
    (database) => {
      const rows = withReadSnapshot(database, (snapshot) =>
        readScoreboardRowsOn(snapshot, { since, until, repoId: repo?.repoId ?? null }),
      );
      return answer(foldScoreboard(rows));
    },
    () =>
      answer({
        verificationKindsObserved: [],
        reworkHotspotCount: 0,
        integrity: {
          sessionsEvaluated: 0,
          cleanCount: 0,
          staleVerificationCount: 0,
          hygieneWarningCount: 0,
          unverifiedCount: 0,
          rescueCount: 0,
        },
        byAgent: [],
        byModel: [],
      }),
  );
}
