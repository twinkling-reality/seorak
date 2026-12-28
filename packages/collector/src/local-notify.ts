/**
 * local-notify.ts — telling the person at the keyboard, from their own machine.
 *
 * This is the delivery leg of the local watch engine. `local-intervention.ts`
 * decides WHETHER a fire happened and records it; this decides only how to say
 * it, and the split is deliberate: a recorded fire is the truth about what was
 * measured whether or not a notification ever appeared, so a delivery failure
 * must never be able to erase or suppress the history.
 *
 * NO INTERPOLATION INTO A SCRIPT. The notification text carries a repo basename
 * the user chose, and building an AppleScript by string concatenation would make
 * a directory named `x" & (do shell script "…")` an execution vector on the
 * machine that owns every session. So the script below is a CONSTANT that reads
 * its three strings from `argv`, and the values travel as process arguments,
 * which cross no shell and no parser. There is no quoting rule to get right
 * because nothing is quoted.
 *
 * THE PLATFORM ANSWER IS HONEST. macOS is the only platform with a delivery path
 * here today. Everywhere else this reports `unsupported-platform` and delivers
 * nothing, rather than pretending. What the caller does with that is record it;
 * what it must not do is drop the fire.
 *
 * A NOTE ON WHAT THE USER WILL SEE. `osascript` posts under the notifying
 * application's identity, so a banner from a daemon launched by launchd is
 * attributed to whatever is hosting the script rather than to Seorak, and macOS
 * requires notification permission for that host. That is a packaging question
 * (a signed app bundle with its own identity), not an engine one, and it is
 * documented rather than worked around with a second dependency.
 *
 * NOBODY WAITS FOR A BANNER. The daemon captures, serves and alerts on one thread,
 * so the notifiers run beside it (`runCapture`), and `BannerQueue` keeps the banners
 * in order while the tick that fired them is long over.
 */
import { platform } from "node:os";
import type { Intervention } from "@seorak/types";
import { runCapture } from "./resources/platform/exec.ts";

/** How long one notifier may take to post its banner. */
const NOTIFIER_TIMEOUT_MS = 5_000;

/**
 * The whole script, as a constant. `argv` carries subtitle, body and title in
 * that order; `display notification` takes them as VALUES, so no character in
 * any of them can change what runs. The subtitle is first because it is always
 * a label of the catalog: osascript reads its own options up to the first word
 * that is none, and a body or a title can begin with an account name like `-work`.
 */
const NOTIFY_SCRIPT = `on run argv
  display notification (item 2 of argv) with title (item 3 of argv) subtitle (item 1 of argv)
end run`;

/** How a single delivery attempt ended. */
export interface LocalDeliveryResult {
  delivered: boolean;
  /** Present only on a failure, and always one of a closed set so a caller can
   *  branch without reading prose. */
  reason?: "unsupported-platform" | "notifier-failed";
}

/**
 * Post one fired intervention as a desktop notification.
 *
 * Never throws. A notifier that is missing, refused permission, or wedged is a
 * failure to TELL the user about a measurement, and the measurement is already
 * safe on disk; taking down the sweep over it would trade the history for the
 * banner.
 */
export async function deliverLocalIntervention(
  intervention: Intervention,
  platformName: NodeJS.Platform = platform(),
  signal?: AbortSignal,
): Promise<LocalDeliveryResult> {
  if (platformName !== "darwin") {
    return { delivered: false, reason: "unsupported-platform" };
  }
  // `display notification` cannot carry a clickable link, so an alert about the Footprint
  // page names it.
  const aboutFootprint =
    intervention.kind === "machine_memory" || intervention.deepLink === "seorak://footprint";
  const body =
    aboutFootprint && !intervention.body.includes("Dashboard Footprint")
      ? `${intervention.body} Open Dashboard Footprint to inspect.`
      : intervention.body;
  const shown = await runCapture(
    "osascript",
    [
      "-e",
      NOTIFY_SCRIPT,
      // Project-as-title: the repo is the title, the catalog label the
      // subtitle, and the warm sentence the body, matching the push
      // projection so a user sees one product speaking one way.
      intervention.signalLabel,
      body,
      intervention.project,
    ],
    { timeoutMs: NOTIFIER_TIMEOUT_MS, signal },
  );
  return shown?.status === 0
    ? { delivered: true }
    : { delivered: false, reason: "notifier-failed" };
}

/**
 * Maximum individual `osascript` notifications spawned in a single sweep tick.
 * Above this threshold, a multi-agent burst is coalesced into a single summary
 * notification banner, so that hundreds of fires are not hundreds of banners shown
 * one after another.
 */
export const MAX_NOTIFICATIONS_PER_SWEEP = 3;

function buildCoalescedSummary(
  interventions: readonly Intervention[],
): Intervention {
  const first = interventions[0]!;
  const sameProject = interventions.every(
    (item) => item.project === first.project,
  );
  const sameLabel = interventions.every(
    (item) => item.signalLabel === first.signalLabel,
  );
  const project = sameProject ? first.project : "All projects";
  const signalLabel = sameLabel ? first.signalLabel : "Multiple stats";
  const body = sameProject
    ? `${interventions.length} stats fired in ${project}.`
    : `${interventions.length} stats fired across your active sessions.`;
  return {
    ...first,
    project,
    signalLabel,
    body,
  };
}

/** What became of a sweep's worth of fires. */
export interface LocalDeliveryCounts {
  delivered: number;
  failed: number;
  unsupported: boolean;
}

/**
 * Deliver a sweep's worth of fires, one after another, reporting what happened in aggregate.
 *
 * The counts exist so the daemon can log a delivery that silently did nothing —
 * an engine that fires perfectly into a void the user never sees is the failure
 * mode worth being able to notice.
 */
export async function deliverLocalInterventions(
  interventions: readonly Intervention[],
  platformName: NodeJS.Platform = platform(),
  signal?: AbortSignal,
): Promise<LocalDeliveryCounts> {
  if (interventions.length === 0) {
    return { delivered: 0, failed: 0, unsupported: false };
  }
  if (platformName !== "darwin") {
    return {
      delivered: 0,
      failed: interventions.length,
      unsupported: true,
    };
  }
  if (interventions.length > MAX_NOTIFICATIONS_PER_SWEEP) {
    const summary = buildCoalescedSummary(interventions);
    const result = await deliverLocalIntervention(summary, platformName, signal);
    return result.delivered
      ? { delivered: interventions.length, failed: 0, unsupported: false }
      : {
          delivered: 0,
          failed: interventions.length,
          unsupported: result.reason === "unsupported-platform",
        };
  }
  let delivered = 0;
  let failed = 0;
  let unsupported = false;
  for (const intervention of interventions) {
    const result = await deliverLocalIntervention(intervention, platformName, signal);
    if (result.delivered) delivered += 1;
    else {
      failed += 1;
      if (result.reason === "unsupported-platform") unsupported = true;
    }
  }
  return { delivered, failed, unsupported };
}

/**
 * The banners of every tick, in the order they were asked for and never two at once.
 *
 * `show` returns at once and answers when its own banners are done, so a tick that fired
 * can end before they are.
 */
export class BannerQueue {
  readonly #ended = new AbortController();
  #last: Promise<unknown> = Promise.resolve();

  show(interventions: readonly Intervention[]): Promise<LocalDeliveryCounts> {
    const shown = this.#last.then(() =>
      deliverLocalInterventions(interventions, platform(), this.#ended.signal),
    );
    // One that fails must not keep the next from being shown.
    this.#last = shown.catch(() => {});
    return shown;
  }

  /**
   * Show what waits for at most `graceMs`, then end the notifier that runs and start no
   * other. A fire is recorded already and does not fire again for a day, or for half
   * an hour if it is about memory, so a banner dropped here is never shown.
   */
  async close(graceMs: number): Promise<void> {
    const grace = setTimeout(() => this.#ended.abort(), graceMs);
    await this.#last;
    clearTimeout(grace);
    this.#ended.abort();
  }
}
