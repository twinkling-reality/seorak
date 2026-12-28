import { formatBytes, type StatCitation } from "@seorak/types";
import { cite, fmtPct, plural, summarizeFootprintTotals } from "../helpers.ts";
import { rowsOfNamedProject } from "../names.ts";
import { windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { LocalOpsIntentContext } from "./types.ts";

/** Footprint, disk, leaks, capacity, and the machine's memory and load. */
export async function answerFootprint(ctx: LocalOpsIntentContext): Promise<GroundedDraft | null> {
  const { q, question, windowDays, overviewDays, loaders } = ctx;
  const { sources } = loaders;
  if (
    !/\b(footprint|reclaim|disk|storage|leak|leaks|orphan|worktrees?|docker|cache size|memory|ram|swap|capacity|cpu|machine load|saturation)\b/i.test(
      q,
    )
  ) {
    return null;
  }

  const wantsLeaks = /\b(leak|leaks|growing|bloat|orphan)\b/i.test(q);
  const wantsMachineOnly =
    /\b(cpu|machine load|saturation|heavy command)\b/i.test(q) &&
    !/\b(footprint|reclaim|disk|storage|memory|ram|swap|capacity)\b/i.test(q);
  if (wantsMachineOnly) {
    const overview = await loaders.getOverview();
    const m = overview.machine;
    const primary = m.machines[0] ?? null;
    const satPct =
      primary && primary.saturation.observedSeconds > 0
        ? primary.saturation.saturatedSeconds / primary.saturation.observedSeconds
        : null;
    const topCmd = [...m.heavyCommands].sort((a, b) => b.peakCores - a.peakCores)[0] ?? null;
    const parts = [
      m.machines.length === 0
        ? `No machine load observations recorded over ${windowLabel(overviewDays)}.`
        : `Observed ${plural(m.machines.length, "machine")} over ${windowLabel(overviewDays)}${primary?.hardware.chip ? ` (${primary.hardware.chip}, ${primary.hardware.cpuCores} cores)` : ""}.`,
    ];
    if (satPct !== null) {
      parts.push(`Machine load was past cores ${fmtPct(satPct)} of observed time.`);
    }
    if (topCmd) {
      parts.push(
        `Heaviest recorded command: ${topCmd.command} (peak ${topCmd.peakCores.toFixed(1)} cores${topCmd.project ? ` in ${topCmd.project}` : ""}).`,
      );
    }
    return {
      content: parts.join(" "),
      citations: [
        cite("machine-load", satPct !== null ? `${fmtPct(satPct)} saturated` : null, {
          windowDays: overviewDays,
          route: "overview",
          section: "activity:machine",
        }),
      ],
      suggestedFollowUps: [
        "What is my current memory and capacity verdict?",
        "How much disk space can I reclaim?",
      ],
      groundedSources: [...sources],
      facts: {
        kind: "machine",
        machines: m.machines.length,
        saturatedShare: satPct,
        topCommand: topCmd?.command ?? null,
      },
    };
  }

  const [footprint, cap, leaks, resources] = await Promise.all([
    loaders.queryFootprint(),
    loaders.queryCapacity(),
    wantsLeaks ? loaders.queryLeaks(windowDays >= 30 ? 30 : 7) : Promise.resolve(null),
    /\b(resource|worktree|docker|item|list)\b/i.test(q)
      ? loaders.queryResources()
      : Promise.resolve(null),
  ]);
  const { project, note } = rowsOfNamedProject(ctx, [], loaders.projectNames);
  const parts: string[] =
    project !== null ? [`This covers the whole machine, not only ${project}.`] : [];
  const citations: StatCitation[] = [];

  if (!footprint || footprint.observedAt === null) {
    parts.push(
      "Footprint has not been scanned yet. Enable the resource scanner with `SEORAK_RESOURCES=1` to measure reclaimable caches, worktrees, and artifacts.",
    );
    citations.push(cite("footprint", null, { label: "Reclaimable", route: "footprint" }));
  } else {
    const totals = summarizeFootprintTotals(footprint);
    const safeText = totals.safeMeasured ? formatBytes(totals.safeBytes) : null;
    parts.push(
      `Footprint tracks ${plural(totals.totalItems, "resource")} across ${plural(footprint.projects.length, "project")}${safeText ? `, with ${safeText} marked safe to reclaim` : ""}.`,
    );
    citations.push(cite("footprint", safeText, { label: "Reclaimable", route: "footprint" }));
    const skipped = await loaders.querySkippedRepositories();
    if (skipped !== null) parts.push(skipped);
  }

  if (cap) {
    const availGiB =
      cap.memory.availableBytes !== null
        ? `${(cap.memory.availableBytes / 1024 ** 3).toFixed(1)} GiB free`
        : null;
    parts.push(
      `Capacity verdict is ${cap.verdict}${cap.binding ? ` (bound by ${cap.binding})` : ""}${availGiB ? `, with ${availGiB}` : ""}.`,
    );
    citations.push(
      cite("machine-load", availGiB ?? cap.verdict, { label: "Capacity", route: "footprint" }),
    );
  } else {
    parts.push("Machine capacity has not been measured yet.");
    citations.push(cite("machine-load", null, { label: "Capacity", route: "footprint" }));
  }

  if (leaks && leaks.length > 0) {
    parts.push(
      `${plural(leaks.length, "leak finding")} detected over the last ${windowDays >= 30 ? 30 : 7} days.`,
    );
  } else if (wantsLeaks && leaks === null) {
    parts.push("Leaks have not been measured yet.");
  } else if (wantsLeaks) {
    parts.push("No recurring leak findings detected in the selected window.");
  }
  if (resources && resources.length > 0) {
    parts.push(`Top tracked resource: ${resources[0]!.kind} (${resources[0]!.state}).`);
  }

  return {
    content: parts.join(" ") + note,
    citations,
    suggestedFollowUps: [
      "Am I ready to start another session?",
      "How heavy was my machine load this week?",
    ],
    groundedSources: [...sources],
    facts: {
      kind: "footprint",
      observed: Boolean(footprint?.observedAt),
      capacityVerdict: cap?.verdict ?? null,
    },
  };
}
