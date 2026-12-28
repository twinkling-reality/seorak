/**
 * local-dashboard.ts — the local REPORT and EXPORT contract (data-lifecycle.md).
 *
 * This module used to also serve a bespoke simplified HTML page on loopback.
 * That page was a second, worse product with its own honesty rules, and it is
 * gone: the primary dashboard now reads the real route contract from
 * `local-plane.ts`. What remains here is the part that was never a parallel UI —
 * the terminal report and the user-owned export.
 */
import { openSync, closeSync, fsyncSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  partialField,
  partialOf,
  type SessionEvent,
  type UsagePartial,
  type WithUsageCounting,
} from "@seorak/types";
import { readMachineHourEventsIn } from "./local-machine-store.ts";
import { withReadSnapshot } from "./local-readings/history.ts";
import { sessionUsageReader, sumOfSteps } from "./local-readings/session-usage.ts";
import {
  listLocalSessions,
  localHistoryCounts,
  openLocalHistory,
  type LocalHistoryCounts,
  type LocalSessionRow,
} from "./local-store.ts";
import { mapLocalSessionRow } from "./local-store/types.ts";
import { LeftOutUsage, countedSum, usageReading } from "./usage-counting.ts";
import { addPartial } from "./usage-partial.ts";

export interface LocalReport {
  generatedAt: string;
  completeness: "complete-local-history";
  counts: LocalHistoryCounts;
  totals: WithUsageCounting<{
    sessions: number;
    completedSessions: number;
    events: number;
    toolCalls: number;
    erroredToolCalls: number;
    prompts: number;
    /** Null when all the usage there is was left out. */
    tokens: number | null;
    /** The part that is known, when `partial` is set. */
    costUsd: number | null;
    partial?: UsagePartial;
  }>;
  recentSessions: LocalSessionRow[];
}

type UsedInHistory = Omit<LocalReport["totals"], "sessions" | "completedSessions" | "events">;

function usedInHistory(database: DatabaseSync): UsedInHistory {
  const usage = usageReading(database);
  const stepsOf = sessionUsageReader(database, usage);
  const leftOut = new LeftOutUsage();
  const work = { toolCalls: 0, erroredToolCalls: 0, prompts: 0 };
  let tokens = 0;
  let costUsd = 0;
  let partial: UsagePartial | undefined;
  const sessions = database.prepare("SELECT * FROM local_session").all() as Array<
    Record<string, unknown>
  >;
  for (const raw of sessions) {
    const row = mapLocalSessionRow(raw, usage);
    work.toolCalls += row.toolCallCount;
    work.erroredToolCalls += row.erroredToolCallCount;
    work.prompts += row.promptCount;
    if (row.usageCountedSince === undefined) {
      const used =
        row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
      tokens += used;
      costUsd += row.costUsd ?? 0;
      partial = addPartial(partial, row.partial);
      continue;
    }
    leftOut.noteSession(row);
    // A session can go on after its last miscounted usage. From there on it counts.
    const { since } = row.usageCountedSince[0]!;
    const steps = stepsOf(row.sessionId, since, END_OF_TIME);
    const counted = sumOfSteps(steps);
    tokens += counted.tokens;
    costUsd += counted.costUsd;
    partial = addPartial(addPartial(partial, row.partial), { unpricedTokens: counted.unpricedTokens });
  }
  // Sessions without a token or a price (Cursor's hooks report neither) measured no cost.
  const costMeasured = sessions.length === 0 || tokens > 0 || costUsd > 0;
  return {
    ...work,
    tokens: countedSum(tokens, leftOut.any),
    costUsd: costUsd > 0 || (costMeasured && !partialOf(partial).cost) ? countedSum(costUsd, leftOut.any) : null,
    ...partialField(partial),
    ...leftOut.field(),
  };
}

/** Every stored time sorts before it. */
const END_OF_TIME = "~";

export function buildLocalReport(directory?: string): LocalReport {
  const counts = localHistoryCounts(directory);
  const sessions = listLocalSessions({
    limit: 25,
    ...(directory === undefined ? {} : { directory }),
  });
  const database = openLocalHistory(directory);
  let used: UsedInHistory;
  try {
    used = withReadSnapshot(database, usedInHistory);
  } finally {
    database.close();
  }
  return {
    generatedAt: new Date().toISOString(),
    completeness: "complete-local-history",
    counts,
    totals: {
      sessions: counts.sessions,
      completedSessions: counts.completedSessions,
      events: counts.events,
      ...used,
    },
    recentSessions: sessions,
  };
}

interface LocalExport {
  schemaVersion: 1;
  exportedAt: string;
  completeness: "complete-local-history";
  report: LocalReport;
  events: SessionEvent[];
}

/** The machine hours that have no stored row: the running one, and any a stopped daemon left. */
function unstoredMachineHoursIn(database: DatabaseSync): SessionEvent[] {
  const isStored = database.prepare("SELECT 1 FROM local_event WHERE event_id = ?");
  return readMachineHourEventsIn(database, { untilIso: "9999-12-31T23:59:59.999Z" }).filter(
    (event) => isStored.get(event.eventId) === undefined,
  );
}

export function exportLocalHistory(
  outputPath: string,
  directory?: string,
): { path: string; events: number } {
  if (!isAbsolute(outputPath)) {
    throw new Error("local export path must be absolute");
  }
  const report = buildLocalReport(directory);
  const exportedAt = new Date().toISOString();
  const database = openLocalHistory(directory);
  let count = 0;
  try {
    // One snapshot, so an hour that ends meanwhile is in the file once and the counts agree with it.
    withReadSnapshot(database, () => {
      const unstored = unstoredMachineHoursIn(database);
      const stored = database.prepare("SELECT COUNT(*) AS events FROM local_event").get() as {
        events: number;
      };
      report.counts.events = stored.events + unstored.length;
      report.totals.events = report.counts.events;
      const header = [
        "{",
        `  "schemaVersion": 1,`,
        `  "exportedAt": ${JSON.stringify(exportedAt)},`,
        `  "completeness": "complete-local-history",`,
        `  "report": ${JSON.stringify(report, null, 2).replace(/\n/g, "\n  ")},`,
        `  "events": [`,
      ].join("\n");
      const fd = openSync(outputPath, "wx", 0o600);
      try {
        const statement = database.prepare(
          "SELECT payload_json FROM local_event ORDER BY local_seq",
        ) as unknown as {
          iterate(): Iterable<{ payload_json?: unknown }>;
        };
        let buffer = header;
        const FLUSH_BYTES = 256 * 1024;
        const write = (raw: string): void => {
          if (raw.length === 0) return;
          buffer += count === 0 ? `\n    ${raw}` : `,\n    ${raw}`;
          count += 1;
          if (buffer.length >= FLUSH_BYTES) {
            writeFileSync(fd, buffer, "utf8");
            buffer = "";
          }
        };
        for (const row of statement.iterate()) write(String(row.payload_json ?? ""));
        for (const event of unstored) write(JSON.stringify(event));
        buffer += count === 0 ? "]\n}\n" : "\n  ]\n}\n";
        writeFileSync(fd, buffer, "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    });
  } finally {
    database.close();
  }
  return { path: outputPath, events: count };
}
