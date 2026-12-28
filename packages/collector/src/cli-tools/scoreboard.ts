/**
 * `seorak scoreboard` - windowed repository/agent/model verification, rework,
 * rescue, survival, and cost scoreboard over local SQLite history.
 */
import { isOverviewRangeDays, partialCostText } from "@seorak/types";
import { noCostWord } from "../local-chat/helpers.ts";
import { buildCliScoreboard } from "../local-readings/cli-scoreboard.ts";
import { collectorDir } from "../paths.ts";
import { leftOutSentences } from "../usage-counting-words.ts";
import { SCOREBOARD_FLAGS, validateFlags } from "./shared.ts";

export function cmdScoreboard(
  extraPositionals: string[],
  flags: Record<string, string | boolean>,
): number {
  if (extraPositionals.length > 0) {
    console.error(`✘ unexpected scoreboard argument: ${extraPositionals[0]}`);
    return 1;
  }
  const flagError = validateFlags(flags, SCOREBOARD_FLAGS, "scoreboard");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  const rawDays = flags.days === undefined ? 30 : Number(flags.days);
  if (!isOverviewRangeDays(rawDays)) {
    console.error("✘ --days must be 7, 30, or 90");
    return 1;
  }
  const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const result = buildCliScoreboard({
    rangeDays: rawDays,
    all: flags.all === true,
    cwd,
    directory: collectorDir(),
  });
  if (flags.json === true) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }

  console.log(`seorak scoreboard (${result.scope}, ${result.rangeDays}d)`);
  if (result.verificationKindsObserved.length > 0) {
    const kinds = result.verificationKindsObserved
      .map((v) => `${v.kind} (${v.passed}/${v.runs})`)
      .join(", ");
    console.log(`  verification gates: ${kinds}`);
  } else {
    console.log("  verification gates: none observed");
  }
  console.log(
    `  rework hotspots: ${result.reworkHotspotCount}, rescues: ${result.integrity.rescueCount}`,
  );
  if (result.byAgent.length === 0) {
    console.log("  agents: no measured sessions in window");
  } else {
    for (const row of result.byAgent) {
      const ship =
        row.shipRate === null ? "n/a" : `${Math.round(row.shipRate * 100)}%`;
      const survival =
        row.survivalRate === null
          ? "n/a"
          : `${Math.round(row.survivalRate * 100)}%`;
      const clean =
        row.evaluatedRunCount === 0
          ? "n/a"
          : `${row.cleanRunCount}/${row.evaluatedRunCount}`;
      const why = partialCostText([{ partial: row.partial, models: result.byModel.filter(({ agent }) => agent === row.agent) }]);
      const cost =
        row.costUsd === null
          ? row.partial === undefined ? "n/a" : noCostWord(row.partial)
          : `$${row.costUsd.toFixed(2)}${why === null ? "" : ` (partial: ${why})`}`;
      console.log(
        `  ${row.agent}: ${row.sessions} sessions, ship ${ship}, survival ${survival}, clean ${clean}, rescues +${row.rescuesPerformed}/-${row.rescuesNeeded}, cost ${cost}`,
      );
    }
  }
  for (const sentence of leftOutSentences(result.usageCountedSince)) console.log(`  ${sentence}`);
  return 0;
}
