import { isOverviewRangeDays, partialField, partialOf } from "@seorak/types";
import { buildCliFleet, formatWaitDuration } from "../cli-tools/fleet.ts";
import { currentCollectorInvocation } from "../invocation.ts";
import {
  atLeast,
  costIsPartial,
  noCostPhrase,
  noCostWord,
  partialNote,
  partialSumNote,
} from "../local-chat/helpers.ts";
import {
  landingText,
  recoveryText,
  waitsText,
} from "../local-chat/run-performance-text.ts";
import { buildLocalReport, exportLocalHistory } from "../local-dashboard.ts";
import { buildLocalOverview } from "../local-projection.ts";
import { periodPerformance } from "../local-projection/period-performance.ts";
import { buildCliPreflight } from "../local-readings/cli-preflight.ts";
import {
  LOCAL_OWNER_RESOURCE_READER,
  queryLocalCapacity,
} from "../local-resource-queries.ts";
import {
  listLocalSessionPage,
  localHistoryFrom,
  replayLocalSession,
  type LocalSessionRow,
} from "../local-store.ts";
import { collectorVersion } from "../package-layout.ts";
import { collectorDir } from "../paths.ts";
import { leftOutSentences } from "../usage-counting-words.ts";
import {
  type CommandFlagSpec,
  localPlanePort,
  resolveDashboardLink,
  SESSION_FLAGS,
  unreadArgument,
  validateCommandFlags,
} from "./args.ts";

/** How many words each action reads after its name, and its flags. */
const LOCAL_READS: Record<
  "report" | "sessions" | "replay" | "history-reach" | "export" | "dashboard",
  CommandFlagSpec & { words: number }
> = {
  report: { words: 0, boolean: new Set(["json"]) },
  sessions: { words: 0 },
  replay: { words: 1 },
  "history-reach": { words: 0, boolean: new Set(["json"]) },
  export: { words: 0, value: new Set(["output"]) },
  dashboard: { words: 0, value: new Set(["port"]) },
};

export async function cmdLocalAction(
  action: keyof typeof LOCAL_READS,
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const reads = LOCAL_READS[action];
  const unread = unreadArgument(`local ${action}`, positionals.slice(1), reads.words, flags, reads);
  if (unread !== null) {
    console.error(`✘ ${unread}`);
    return 1;
  }
  if (action === "report") {
    const report = buildLocalReport();
    if (flags.json === true) {
      console.log(JSON.stringify(report));
      return 0;
    }
    console.log("Seorak local history\n");
    console.log("Complete history on this machine. No hosted account required.");
    console.log(`sessions: ${report.totals.sessions}`);
    console.log(`events: ${report.totals.events}`);
    console.log(`tool calls: ${report.totals.toolCalls}`);
    console.log(`prompts: ${report.totals.prompts}`);
    const { tokens, costUsd, partial } = report.totals;
    const noTokens = tokens === null || (tokens === 0 && partialOf(partial).tokens);
    console.log(`tokens: ${noTokens ? "not measured" : `${atLeast(partial)}${tokens}`}`);
    console.log(
      `estimated cost: ${costUsd === null ? noCostWord(partial) : `$${costUsd.toFixed(2)}${partialSumNote(partial)}`}`,
    );
    for (const sentence of leftOutSentences(report.totals.usageCountedSince)) console.log(sentence);
    return 0;
  }
  if (action === "sessions") {
    const sessions: LocalSessionRow[] = [];
    let cursor: string | null = null;
    do {
      const page = listLocalSessionPage({ limit: 500, cursor });
      sessions.push(...page.sessions);
      cursor = page.nextCursor;
    } while (cursor !== null);
    console.log(JSON.stringify({ sessions }));
    return 0;
  }
  if (action === "replay") {
    if (!positionals[1]) {
      console.error("usage: seorak local replay <session-id>");
      return 1;
    }
    const events = replayLocalSession(positionals[1]);
    if (events.length === 0) {
      console.error("✘ local session not found");
      return 1;
    }
    console.log(
      JSON.stringify({
        sessionId: positionals[1],
        completeness: "complete-local-history",
        events,
      }),
    );
    return 0;
  }
  if (action === "history-reach") {
    const earliest = localHistoryFrom(collectorDir());
    if (flags.json === true) {
      console.log(JSON.stringify({ localHistoryFrom: earliest }, null, 2));
      return 0;
    }
    console.log(
      earliest === null
        ? "local history reach: no local events recorded yet"
        : `local history reach: ${earliest}`,
    );
    return 0;
  }
  if (action === "export") {
    const output = flags.output;
    if (typeof output !== "string") {
      console.error("usage: seorak local export --output /absolute/path.json");
      return 1;
    }
    try {
      const result = exportLocalHistory(output);
      console.log(`✓ exported ${result.events} local event(s) to ${result.path}`);
      return 0;
    } catch (error) {
      console.error(`✘ local export failed: ${(error as Error).message}`);
      return 1;
    }
  }
  const rawPort = flags.port;
  const port =
    typeof rawPort === "string" ? Number(rawPort) : localPlanePort();
  // The server and the MCP runtime behind it, which no other local command needs.
  const { dashboardBundleRefusal, resolveDashboardBundle, startLocalPlane } = await import(
    "../local-plane.ts"
  );
  const bundle = resolveDashboardBundle();
  const refusal = dashboardBundleRefusal(bundle);
  if (refusal !== null) {
    console.error(`✘ ${refusal}`);
  } else if (bundle.state === "absent") {
    console.log("Seorak local data plane (no dashboard bundle installed with this collector).");
  }
  try {
    const plane = await startLocalPlane({ port });
    console.log(
      plane.dashboardUrl === null
        ? `Seorak local data plane: ${plane.url}`
        : `Seorak dashboard: ${plane.dashboardUrl}`,
    );
    console.log("Press Ctrl+C to stop.");
    await new Promise<void>((resolve, reject) => {
      let closing = false;
      const stop = () => {
        // The other signal can arrive while the plane is still closing, and a
        // plane that is closed twice reports the second close as a failure.
        if (closing) return;
        closing = true;
        plane.close().then(resolve, reject);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      console.log(`Seorak dashboard: http://127.0.0.1:${port}/dashboard`);
      console.log("The collector daemon is already serving it.");
      return 0;
    }
    console.error(`✘ local plane failed: ${(error as Error).message}`);
    return 1;
  }
}

export async function cmdSession(flags: Record<string, string | boolean>): Promise<number> {
  const flagError = validateCommandFlags(flags, SESSION_FLAGS, "summary");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  let requestedDays: 7 | 30 | 90 | null = null;
  if (typeof flags.days === "string") {
    const parsedDays = Number.parseInt(flags.days, 10);
    if (!isOverviewRangeDays(parsedDays)) {
      console.error("✘ --days must be 7, 30, or 90");
      return 1;
    }
    requestedDays = parsedDays;
  }

  const directory = collectorDir();
  const version = collectorVersion();
  const dashboard = resolveDashboardLink(flags);
  const fleet = buildCliFleet({ directory });
  const preflight = buildCliPreflight({ directory });
  const report = buildLocalReport(directory);
  const windowOverview =
    requestedDays !== null ? buildLocalOverview({ directory, rangeDays: requestedDays }) : null;
  const costPartial = windowOverview !== null && costIsPartial(windowOverview);
  const capacityDto = queryLocalCapacity(LOCAL_OWNER_RESOURCE_READER, { sessions: 1 }, { directory });
  const capacity = capacityDto.reading;

  if (flags.json === true) {
    console.log(
      JSON.stringify(
        {
          version,
          dashboardUrl: dashboard,
          ...(requestedDays !== null && windowOverview !== null
            ? {
                window: {
                  rangeDays: requestedDays,
                  sessions: windowOverview.usage.totals.sessions,
                  costUsd: windowOverview.usage.cost.totalUsd,
                  ...(costPartial ? { costPartial } : {}),
                  ...partialField(windowOverview.usage.partial),
                  shipRate: windowOverview.outcomes.shipRate,
                  performance: periodPerformance(windowOverview.performance),
                  ...(windowOverview.usageCountedSince !== undefined
                    ? { usageCountedSince: windowOverview.usageCountedSince }
                    : {}),
                },
              }
            : {}),
          fleet,
          preflight,
          capacity,
          totals: report.totals,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  console.log(`seorak v${version}`);
  if (requestedDays !== null && windowOverview !== null) {
    const costStr =
      windowOverview.usage.cost.totalUsd !== null
        ? `$${windowOverview.usage.cost.totalUsd.toFixed(2)} est.${partialNote(windowOverview)}`
        : noCostPhrase(windowOverview.usage.partial);
    const shipStr =
      windowOverview.outcomes.shipRate !== null
        ? `, ${Math.round(windowOverview.outcomes.shipRate * 100)}% ship`
        : "";
    console.log(
      `  last ${requestedDays}d: ${windowOverview.usage.totals.sessions} sessions, ${costStr}${shipStr}`,
    );
    for (const sentence of leftOutSentences(windowOverview.usageCountedSince)) {
      console.log(`    ${sentence}`);
    }
    const performance = periodPerformance(windowOverview.performance);
    for (const text of [landingText(performance), waitsText(performance), recoveryText(performance)]) {
      if (text !== null) console.log(`  ${text}`);
    }
  }
  if (fleet.activeSessions.length === 0) {
    console.log("  live: no active sessions");
  } else {
    const waitingText =
      fleet.awaitingInputCount > 0
        ? ` ${fleet.awaitingInputCount} waiting on you,`
        : "";
    console.log(
      `  live: ${fleet.activeCount} active (${fleet.subagentCount} subagents),${waitingText} ${fleet.collisions.length} file collisions`,
    );
    for (const s of fleet.activeSessions.slice(0, 6)) {
      const waitNote =
        s.awaitingInput && s.waitingSeconds !== null
          ? ` [waiting on you for ${formatWaitDuration(s.waitingSeconds)}]`
          : s.awaitingInput
            ? " [waiting on you]"
            : "";
      console.log(
        `    ${s.agent} [${s.status}] in ${s.repoLabel} (${s.toolCallCount} calls)${waitNote}`,
      );
    }
    if (fleet.activeSessions.length > 6) {
      console.log(`    ... and ${fleet.activeSessions.length - 6} more (run \`${currentCollectorInvocation()} fleet\`)`);
    }
  }

  const capText =
    capacity === null
      ? ""
      : capacity.allowedNow !== null
        ? ` | capacity: ${capacity.verdict} (room for ${capacity.allowedNow})`
        : ` | capacity: ${capacity.verdict}`;
  console.log(`  preflight: ${preflight.status} [${preflight.verdict}]${capText}`);

  if (report.totals.sessions > 0) {
    const costText =
      report.totals.costUsd === null
        ? noCostPhrase(report.totals.partial)
        : `$${report.totals.costUsd.toFixed(2)} estimated${partialSumNote(report.totals.partial)}`;
    console.log(
      `  history: ${report.totals.sessions} sessions, ${report.totals.toolCalls} tool calls, ${costText}`,
    );
    for (const sentence of leftOutSentences(report.totals.usageCountedSince)) {
      console.log(`    ${sentence}`);
    }
  } else {
    console.log(`  history: no local sessions recorded yet (run \`${currentCollectorInvocation()} setup\`)`);
  }
  console.log(`  dashboard: ${dashboard}`);
  console.log(
    `  commands: ${currentCollectorInvocation()} fleet [--watch] | preflight | verify | status | open`,
  );
  return 0;
}
