import { answerAccounts } from "./intents/accounts.ts";
import { answerDeveloperModel } from "./intents/developer-model.ts";
import { answerFootprint } from "./intents/footprint.ts";
import { answerHelp } from "./intents/help.ts";
import { answerInterventions } from "./intents/interventions.ts";
import { answerLive } from "./intents/live.ts";
import { answerObserveOnly } from "./intents/observe-only.ts";
import { answerPreflight } from "./intents/preflight.ts";
import { answerSession } from "./intents/session.ts";
import type { LocalChatIntent, LocalOpsIntentContext } from "./intents/types.ts";
import type { GroundedDraft } from "./types.ts";

export type { LocalOpsIntentContext };

/**
 * Asked in this order, and the first answer wins. Their words overlap, so moving
 * an intent changes which answer some questions get.
 */
const OPS_INTENTS: ReadonlyArray<LocalChatIntent<LocalOpsIntentContext>> = Object.freeze([
  answerHelp,
  answerObserveOnly,
  answerSession,
  answerPreflight,
  answerAccounts,
  answerFootprint,
  answerLive,
  answerInterventions,
  answerDeveloperModel,
]);

/** Handles operational, live, local-plane, and developer-model intents before loading Overview. */
export async function tryAnswerLocalOpsIntent(
  ctx: LocalOpsIntentContext,
): Promise<GroundedDraft | null> {
  for (const answer of OPS_INTENTS) {
    const draft = await answer(ctx);
    if (draft !== null) return draft;
  }
  return null;
}
