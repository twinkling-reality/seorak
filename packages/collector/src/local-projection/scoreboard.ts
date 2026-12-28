/**
 * The scoreboard of one window for a read's reach, and the sessions it was
 * observed in.
 *
 * Like the period fold it runs on the projection thread for a request that was
 * admitted earlier, on another one, so whether this history may be read at all is
 * asked again here, inside the snapshot that the rows come from.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  assertLocalIntegrationPersonalAuthority,
  localIntegrationObservedWindowIn,
} from "../local-integration-store.ts";
import type {
  LocalScoreboardFold,
  LocalScoreboardFoldOptions,
} from "../local-projection.ts";
import { withReadSnapshot } from "../local-readings/history.ts";
import { foldScoreboard, readScoreboardRowsOn } from "../local-readings/scoreboard.ts";
import { DAY_MS } from "../local-readings/time.ts";
import { runsInsideOn } from "../local-store/run-dates.ts";

export function buildLocalScoreboardFoldOn(
  database: DatabaseSync,
  { rangeDays, nowMs, boundary }: LocalScoreboardFoldOptions,
): LocalScoreboardFold {
  const { observed, rows } = withReadSnapshot(database, (snapshot) => {
    assertLocalIntegrationPersonalAuthority(snapshot);
    const dates = { since: boundary.confidentialSince, until: boundary.confidentialUntil };
    return {
      observed: localIntegrationObservedWindowIn(snapshot, boundary, nowMs),
      rows: readScoreboardRowsOn(snapshot, {
        since: new Date(nowMs - rangeDays * DAY_MS).toISOString(),
        until: new Date(nowMs).toISOString(),
        repoId: boundary.repoId,
        runs: runsInsideOn(snapshot, dates, new Date(nowMs).toISOString()),
      }),
    };
  });
  return { scoreboard: foldScoreboard(rows), observed };
}
