/**
 * Content-free watch availability derived from installed-agent capability facts.
 * No event bodies, paths, prompts, or source content cross this boundary: only an
 * agent id, its resolved reporting contract, and the catalog watch ids.
 */
import {
  CAPABILITY_REGISTRY,
  hasProviderUsageRatio,
  type ResolvedSessionCapabilities,
} from "./capabilities.ts";
import type { AgentId } from "./events.ts";
import type { SignalId } from "./intervention.ts";
import {
  SIGNAL_CATALOG,
  SIGNAL_IDS,
  type SignalEvidenceRequirement,
} from "./notification-catalog.ts";

export type NotificationAvailabilityState = "available" | "unavailable" | "unknown";

export interface NotificationSignalAvailability {
  state: NotificationAvailabilityState;
  /** Installed agents whose resolved contract satisfies every agent evidence
   *  requirement. Empty for a watch that needs only observer evidence. */
  supportedBy: AgentId[];
}

export interface NotificationAvailability {
  /** Agents the worker has authoritative resident-session evidence for. */
  agents: AgentId[];
  signals: Record<SignalId, NotificationSignalAvailability>;
}

export interface NotificationAgentEvidence {
  agent: AgentId;
  capabilities: ResolvedSessionCapabilities;
}

function canObserveFailure(capabilities: ResolvedSessionCapabilities): boolean {
  return capabilities.toolResult === "both" || capabilities.toolResult === "failures-only";
}

function canMeasureCost(capabilities: ResolvedSessionCapabilities): boolean {
  return capabilities.cost === "billed" ||
    (capabilities.cost === "estimated" && capabilities.hasTokens);
}

export function agentSatisfiesSignalEvidence(
  evidence: NotificationAgentEvidence,
  requirement: SignalEvidenceRequirement,
): boolean {
  switch (requirement) {
    case "session-timing":
      // A resident session proves the worker has both timestamps needed by the
      // long-session and silence evaluators, even for a new agent family.
      return true;
    case "session-end":
      return evidence.capabilities.duration === "measured";
    case "per-call-cost":
      return canMeasureCost(evidence.capabilities) && evidence.capabilities.costScope === "call";
    case "daily-cost":
      return canMeasureCost(evidence.capabilities);
    case "token-usage":
      return evidence.capabilities.hasTokens;
    case "retry-evidence":
      // Claude's evaluator has a deliberately agent-gated cadence fallback for
      // retained pre-result rows. Every other agent needs a real failure leg.
      return evidence.agent === "claude-code" || canObserveFailure(evidence.capabilities);
    case "tool-failure":
      return canObserveFailure(evidence.capabilities);
    case "machine-load":
      // Machine load comes from the collector's observer, not from any agent's
      // sessions, so no agent's contract can vouch for it.
      return false;
    case "file-contention":
      // Every shipped adapter emits salted edit fileIds; external orchestrators
      // opt in when they declare observable tool outcomes.
      return evidence.agent in CAPABILITY_REGISTRY || canObserveFailure(evidence.capabilities);
    case "verification":
      return evidence.capabilities.verification === "both";
  }
}

function requiresProviderQuotaRatio(id: SignalId): boolean {
  return id === "account_quota_high" || id === "account_quota_reset";
}

/**
 * Evidence that does not come from an agent. `machineLoad` is true once the
 * machine observer has reported a `machine.load` reading to the plane deriving
 * availability; a watch that needs it is unavailable until then.
 */
export interface NotificationObserverEvidence {
  machineLoad: boolean;
}

const NO_OBSERVER_EVIDENCE: NotificationObserverEvidence = { machineLoad: false };

function observerSatisfies(
  observers: NotificationObserverEvidence,
  requirement: SignalEvidenceRequirement,
): boolean | null {
  return requirement === "machine-load" ? observers.machineLoad : null;
}

/** Whether one resolved agent contract satisfies every requirement for a watch. */
export function agentCanFireSignal(
  evidence: NotificationAgentEvidence,
  id: SignalId,
): boolean {
  if (requiresProviderQuotaRatio(id)) {
    return hasProviderUsageRatio(evidence.capabilities);
  }
  return SIGNAL_CATALOG[id].evidenceRequirements.every((requirement) =>
    agentSatisfiesSignalEvidence(evidence, requirement),
  );
}

export function deriveNotificationAvailability(
  evidence: readonly NotificationAgentEvidence[],
  observers: NotificationObserverEvidence = NO_OBSERVER_EVIDENCE,
): NotificationAvailability {
  const agents = [...new Set(evidence.map((entry) => entry.agent))].sort();
  const signals = Object.fromEntries(
    SIGNAL_IDS.map((id) => {
      if (requiresProviderQuotaRatio(id)) {
        const supportedBy = evidence
          .filter((entry) => hasProviderUsageRatio(entry.capabilities))
          .map((entry) => entry.agent)
          .filter((agent, index, all) => all.indexOf(agent) === index)
          .sort();
        const state: NotificationAvailabilityState =
          supportedBy.length > 0
            ? "available"
            : agents.length === 0
              ? "unknown"
              : "unavailable";
        return [id, { state, supportedBy }];
      }
      const requirements = SIGNAL_CATALOG[id].evidenceRequirements;
      const observerVerdicts = requirements
        .map((requirement) => observerSatisfies(observers, requirement))
        .filter((verdict): verdict is boolean => verdict !== null);
      const agentRequirements = requirements.filter(
        (requirement) => observerSatisfies(observers, requirement) === null,
      );
      const supportedBy = agentRequirements.length === 0
        ? []
        : evidence
            .filter((entry) =>
              agentRequirements.every((requirement) =>
                agentSatisfiesSignalEvidence(entry, requirement),
              ),
            )
            .map((entry) => entry.agent)
            .filter((agent, index, all) => all.indexOf(agent) === index)
            .sort();
      const observed = observerVerdicts.every(Boolean);
      const agentsOk = agentRequirements.length === 0 || supportedBy.length > 0;
      const state: NotificationAvailabilityState = observed && agentsOk
        ? "available"
        : agents.length === 0 && !(observerVerdicts.length > 0 && observed)
          ? "unknown"
          : "unavailable";
      return [id, { state, supportedBy }];
    }),
  ) as Record<SignalId, NotificationSignalAvailability>;
  return { agents, signals };
}

export const UNKNOWN_NOTIFICATION_AVAILABILITY: NotificationAvailability =
  deriveNotificationAvailability([]);

/** Prefer the worker's all-resident-session contract, with a rolling-deploy
 * fallback to the selected-window agent ledger emitted by older workers. */
export function resolveNotificationAvailability(
  availability: NotificationAvailability | undefined,
  fallbackEvidence: readonly NotificationAgentEvidence[] = [],
  observers: NotificationObserverEvidence = NO_OBSERVER_EVIDENCE,
): NotificationAvailability {
  return availability ?? deriveNotificationAvailability(fallbackEvidence, observers);
}

const UNAVAILABLE_COPY: Record<SignalEvidenceRequirement, string> = {
  "session-timing":
    "This worker has not seen an agent session it can time, so this watch cannot fire.",
  "session-end":
    "None of the agents this worker has seen reports when a session ends, so this watch cannot fire.",
  "per-call-cost":
    "None of the agents this worker has seen measures cost for each tool call, so this watch cannot fire.",
  "daily-cost":
    "None of the agents this worker has seen can measure cost, so this watch cannot fire.",
  "token-usage":
    "None of the agents this worker has seen reports token usage, so this watch cannot fire.",
  "retry-evidence":
    "None of the agents this worker has seen can report failed retries safely, so this watch cannot fire.",
  "tool-failure":
    "None of the agents this worker has seen reports tool failures, so this watch cannot fire.",
  "machine-load":
    "No machine load reading has arrived from the collector yet, so this watch cannot fire.",
  "file-contention":
    "None of the agents this worker has seen reports edited file identities, so this watch cannot fire.",
  "verification":
    "None of the agents this worker has seen reports both passing and failing verification runs, so this watch cannot fire.",
};

export function notificationAvailabilityExplanation(
  id: SignalId,
  state: NotificationAvailabilityState,
): string | null {
  if (state === "available") return null;
  if (state === "unknown") {
    return "Watch availability appears after Seorak captures an agent session.";
  }
  if (requiresProviderQuotaRatio(id)) {
    return "None of the agents this worker has seen reports provider usage ratios, so this watch cannot fire.";
  }
  const firstRequirement = SIGNAL_CATALOG[id].evidenceRequirements[0];
  return firstRequirement
    ? UNAVAILABLE_COPY[firstRequirement]
    : "This watch has no verified evidence path on the agents this worker has seen.";
}
