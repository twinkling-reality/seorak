import {
  ACCOUNT_SCOPED_SIGNAL_IDS,
  SIGNAL_CATALOG,
  type Intervention,
  type InterventionThresholds,
  type NotificationSettings,
  type SignalMeta,
  type SignalThresholdMeta,
  type StatCitation,
} from "@seorak/types";
import { resolveLocalSignalConfig } from "../../local-intervention.ts";
import { shortLocalTime } from "../../usage-counting-words.ts";
import { cite, plural } from "../helpers.ts";
import { detectAgentMentions, rowsOfNamedProject } from "../names.ts";
import type { GroundedDraft } from "../types.ts";
import type { LocalOpsIntentContext } from "./types.ts";

function thresholdValue({ key, unit }: SignalThresholdMeta, thresholds: InterventionThresholds) {
  const value = thresholds[key];
  if (unit.startsWith("$")) {
    return `$${Number.isInteger(value) ? value : value.toFixed(2)}${unit.slice(1)}`;
  }
  return unit === "%" || unit.startsWith("k ") || unit.startsWith("x ")
    ? `${value}${unit}`
    : `${value} ${value === 1 ? unit.replace(/s$/, "") : unit}`;
}

function describeWatch(meta: SignalMeta, thresholds: InterventionThresholds): string {
  const [first, ...others] = meta.thresholds;
  if (others.length === 0) return `${meta.label} at ${thresholdValue(first!, thresholds)}`;
  const values = meta.thresholds.map(
    (threshold) =>
      `${threshold.label.replace(/ \(.*\)$/, "").toLowerCase()} ${thresholdValue(threshold, thresholds)}`,
  );
  return `${meta.label} (${values.join(", ")})`;
}

/**
 * Every threshold as the owner set it, which the overview does not know: it
 * carries the defaults. A project can override or mute the watches that are not
 * about the whole machine or account.
 */
function describeThresholds(settings: NotificationSettings, repoId: string): string {
  const on: string[] = [];
  const off: string[] = [];
  for (const meta of Object.values(SIGNAL_CATALOG)) {
    if (meta.thresholds.length === 0) continue;
    const scope = ACCOUNT_SCOPED_SIGNAL_IDS.includes(meta.id) ? "" : repoId;
    const { enabled, thresholds } = resolveLocalSignalConfig(settings, scope, meta.id);
    (enabled ? on : off).push(describeWatch(meta, thresholds));
  }
  const where = settings.perProject[repoId] !== undefined ? " for this project" : "";
  return [
    on.length > 0
      ? `Watch thresholds that are on${where}: ${on.join(", ")}.`
      : `No watch with a threshold is on${where}.`,
    ...(off.length > 0 ? [`Off: ${off.join(", ")}.`] : []),
  ].join(" ");
}

/** Watch fires, and the thresholds they fire on. */
export async function answerInterventions(ctx: LocalOpsIntentContext): Promise<GroundedDraft | null> {
  const { request, question, q, loaders } = ctx;
  const { sources } = loaders;
  // How much of a budget is used is a question about spend.
  if (/\b(?:budget|cap|limit)\b/i.test(q) && /\b(?:used?|left|spen[dt]|how much of|am i over)\b/i.test(q)) return null;
  if (!/\b(notif\w*|alert|alerts|interven\w*|nudges?|pings?|watch|watches|threshold|thresholds|(?:cost|spend|daily) (?:cap|limit)|(?:daily|token) budget)\b/i.test(q)) {
    return null;
  }

  const wantsThresholds = /\b(thresholds?|watches|limits?|budgets?|caps?)\b/i.test(q);
  const {
    rows: ofProject,
    project,
    repoIds,
    note,
  } = rowsOfNamedProject(ctx, await loaders.getInterventions(), loaders.projectNames);
  // "Cost spike alerts" are one kind, unless the question is about its threshold.
  const asked = wantsThresholds
    ? undefined
    : Object.values(SIGNAL_CATALOG).find(({ label }) => q.includes(label.toLowerCase()))?.label;
  const ofKind = (rows: readonly Intervention[]): readonly Intervention[] =>
    asked === undefined ? rows : rows.filter(({ signalLabel }) => signalLabel === asked);
  const interventions = ofKind(ofProject);
  const leftOut = ofKind(
    rowsOfNamedProject(ctx, await loaders.getMiscountedInterventions(), loaders.projectNames).rows,
  ).length;
  const inProject = project !== null ? ` in ${project}` : "";
  const kind = asked !== undefined ? `${asked} ` : "";
  const everyAgent =
    detectAgentMentions(question, loaders.projectNames).length > 0
      ? " An alert does not name its agent here, so this covers every agent."
      : "";
  const settings = wantsThresholds ? await loaders.getWatchSettings() : null;
  const thresholds =
    settings !== null ? describeThresholds(settings, repoIds[0] ?? request.context?.repoId ?? "") : null;
  const citations: StatCitation[] = [
    cite("interventions", plural(interventions.length, "fire"), {
      label: "Alerts (24h)",
      route: "settings",
      section: "alerts",
    }),
  ];
  const parts: string[] = thresholds !== null ? [thresholds] : [];
  if (interventions.length === 0) {
    const none = leftOut > 0 ? "lists no" : "has not recorded any";
    parts.push(`Seorak ${none} ${kind}watch fires${inProject} in the last 24 hours.`);
  } else {
    const sorted = [...interventions].sort(
      (a, b) => Date.parse(b.triggeredAt) - Date.parse(a.triggeredAt),
    );
    const latest = sorted[0]!;
    // A text that says "today" was written on its own day, which can be over.
    const saysWhen = /\btoday\b/i.test(latest.body);
    const when = saysWhen ? `, ${shortLocalTime(latest.triggeredAt, ctx.days.timeZone ?? "UTC")} ${ctx.days.shownZone}` : "";
    const heldCount = sorted.filter((i) => i.held).length;
    parts.push(
      `${plural(sorted.length, `${kind}watch fire`)}${inProject} in the last 24 hours${heldCount > 0 ? ` (${heldCount} held by quiet hours)` : ""}. Latest: ${latest.signalLabel} on ${latest.project}${when} (${latest.body.trim().replace(/\.$/, "")}).`,
    );
    if (latest.sessionId) {
      citations.push(
        cite("sessions", latest.signalLabel, {
          label: latest.project,
          route: "replay",
          sessionId: latest.sessionId,
          ...(latest.repoId ? { repoId: latest.repoId } : {}),
        }),
      );
    }
  }
  if (leftOut > 0) {
    const [verb, they] = leftOut === 1 ? ["is", "it"] : ["are", "they"];
    parts.push(
      `${plural(leftOut, "alert")} ${verb} left out, because ${they} may rest on usage that an older version counted.`,
    );
  }
  return {
    content: parts.join(" ") + everyAgent + note,
    citations,
    suggestedFollowUps: [
      "What did I spend today?",
      "Am I getting stuck in retry loops?",
    ],
    groundedSources: [...sources],
    facts: { kind: "interventions", count: interventions.length },
  };
}
