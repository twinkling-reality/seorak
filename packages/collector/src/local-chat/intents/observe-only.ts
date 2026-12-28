import { byWork, cite, hasControlVerb, plural } from "../helpers.ts";
import type { GroundedDraft } from "../types.ts";
import type { LocalOpsIntentContext } from "./types.ts";

/** Observe-only guardrail: Seorak never controls an agent, whatever it is asked (ADR 008). */
export async function answerObserveOnly(ctx: LocalOpsIntentContext): Promise<GroundedDraft | null> {
  const { q, loaders } = ctx;
  const { sources } = loaders;
  if (!hasControlVerb(q)) return null;

  const { count, sessions } = await loaders.getLiveBoard();
  const { running, waitingText } = byWork(sessions ?? []);
  const inFlight =
    sessions === null
      ? `${plural(count, "session")} are running or waiting on you.`
      : `${plural(running.length, "session")} ${running.length === 1 ? "is" : "are"} in flight${running.length > 0 ? ` (${running.slice(0, 3).map((s) => `${s.project} via ${s.agent}`).join(", ")})` : ""}.${waitingText}`;
  return {
    content: `Seorak is observe-only and never kills, pauses, or steers agents. Right now ${inFlight} You can inspect any run in Replay or manage reclaimable disk items from Footprint.`,
    citations: [
      cite("live-sessions", sessions === null ? `${count} live` : `${running.length} running`, {
        route: "overview",
      }),
    ],
    suggestedFollowUps: [
      "What is running right now?",
      "Is my machine ready for another session?",
    ],
    groundedSources: [...sources],
    facts: { kind: "observe_only", runningCount: sessions === null ? null : running.length },
  };
}
