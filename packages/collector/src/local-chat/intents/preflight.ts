import { cite, plural } from "../helpers.ts";
import { projectsMeant } from "../names.ts";
import type { GroundedDraft } from "../types.ts";
import type { LocalOpsIntentContext } from "./types.ts";

/** Preflight: whether another session can start here. */
export async function answerPreflight(ctx: LocalOpsIntentContext): Promise<GroundedDraft | null> {
  const { request, question, q, loaders } = ctx;
  const { sources } = loaders;
  if (!/\b(preflight|ready to start|can i start|can i spawn|safe to run|start another session|ready for (?:another|a new|one more))\b/i.test(q)) {
    return null;
  }

  const meant = projectsMeant(question, request, loaders.projectNames);
  const [preflight, cap] = await Promise.all([
    loaders.getPreflight(meant[0]?.repoId ?? request.context?.repoId ?? null),
    loaders.queryCapacity(),
  ]);
  if (!preflight && !cap) {
    return {
      content: "Preflight and machine capacity checks are only available on the local loopback plane.",
      citations: [cite("machine-load", null, { label: "Capacity", route: "footprint" })],
      suggestedFollowUps: ["What is running right now?", "What did I spend this week?"],
      groundedSources: [...sources],
      facts: { kind: "preflight", available: false },
    };
  }
  const reasons = [
    ...(preflight?.blockingReasons ?? []),
    ...(preflight?.cautionReasons ?? []),
  ].map((r) => r.replace(/_/g, " "));
  const parts = [
    preflight
      ? `Preflight verdict is ${preflight.verdict}${preflight.repoLabel ? ` for ${preflight.repoLabel}` : ""}.`
      : "There is no preflight reading yet.",
    cap
      ? `Machine capacity reads ${cap.verdict}${cap.binding ? ` (bound by ${cap.binding})` : ""}.`
      : "Machine capacity has not been sampled yet.",
    ...(preflight
      ? [
          `${plural(preflight.activeSessions.length, "active session")} and ${plural(preflight.activeFileCollisions, "active file collision")} observed right now.`,
        ]
      : []),
  ];
  if (reasons.length > 0) {
    parts.push(`Noted factors: ${reasons.slice(0, 4).join(", ")}.`);
  }
  return {
    content: parts.join(" "),
    citations: [
      cite("machine-load", cap ? cap.verdict : null, { label: "Capacity", route: "footprint" }),
      cite("live-sessions", preflight ? `${preflight.activeSessions.length} active` : null, {
        route: "overview",
      }),
    ],
    suggestedFollowUps: [
      "How much disk space can I reclaim?",
      "How much quota headroom do my accounts have?",
      "What is running right now?",
    ],
    groundedSources: [...sources],
    facts: {
      kind: "preflight",
      verdict: preflight?.verdict ?? null,
      capacityVerdict: cap?.verdict ?? null,
      activeSessions: preflight?.activeSessions.length ?? null,
      collisions: preflight?.activeFileCollisions ?? null,
    },
  };
}
