import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CAPABILITY_REGISTRY,
  NO_CAPABILITIES,
  SIGNAL_CATALOG,
  SIGNAL_IDS,
  deriveNotificationAvailability,
  notificationAvailabilityExplanation,
  resolveNotificationAvailability,
  type AgentId,
  type NotificationAvailability,
  type ResolvedSessionCapabilities,
  type SignalId,
} from "../src/index.ts";

function evidence(agent: AgentId, capabilities: ResolvedSessionCapabilities) {
  return { agent, capabilities };
}

function states(availability: NotificationAvailability, state: string): SignalId[] {
  return SIGNAL_IDS.filter((id) => availability.signals[id].state === state);
}

test("every watch declares the evidence it needs", () => {
  for (const id of SIGNAL_IDS) {
    assert.ok(SIGNAL_CATALOG[id].evidenceRequirements.length > 0, id);
  }
});

const OBSERVED = { machineLoad: true };

test("Claude-only coverage with a machine reading can fire every watch", () => {
  const availability = deriveNotificationAvailability(
    [evidence("claude-code", CAPABILITY_REGISTRY["claude-code"]!)],
    OBSERVED,
  );
  assert.deepEqual(states(availability, "available"), SIGNAL_IDS);
  assert.deepEqual(availability.agents, ["claude-code"]);
  assert.deepEqual(availability.signals.full_machine.supportedBy, []);
});

test("the machine-full watch waits for the observer, not for an agent", () => {
  const unobserved = deriveNotificationAvailability([
    evidence("claude-code", CAPABILITY_REGISTRY["claude-code"]!),
  ]);
  assert.equal(unobserved.signals.full_machine.state, "unavailable");
  assert.equal(unobserved.signals.cost_spike.state, "available");
  assert.match(
    notificationAvailabilityExplanation("full_machine", "unavailable")!,
    /No machine load reading has arrived/,
  );

  const observerOnly = deriveNotificationAvailability([], OBSERVED);
  assert.equal(observerOnly.signals.full_machine.state, "available");
  assert.equal(observerOnly.signals.cost_spike.state, "unknown");

  assert.equal(deriveNotificationAvailability([]).signals.full_machine.state, "unknown");
});

test("Codex-only coverage exposes its honest watches including whole-machine load, memory pressure, and file contention", () => {
  const availability = deriveNotificationAvailability(
    [evidence("codex", CAPABILITY_REGISTRY.codex!)],
    OBSERVED,
  );
  assert.deepEqual(states(availability, "available"), [
    "long_session",
    "stuck_loop",
    "went_cold",
    "full_machine",
    "machine_memory",
    "file_collision",
    "daily_cost_cap",
    "first_error",
    "project_spend_share",
    "token_budget",
    "account_quota_high",
    "account_quota_reset",
  ]);
  assert.deepEqual(states(availability, "unavailable"), [
    "cost_spike",
    "high_burn_rate",
    "stale_verification",
    "session_ended",
  ]);
});

test("mixed coverage keeps a watch when either installed agent can fire it", () => {
  const availability = deriveNotificationAvailability(
    [
      evidence("codex", CAPABILITY_REGISTRY.codex!),
      evidence("claude-code", CAPABILITY_REGISTRY["claude-code"]!),
    ],
    OBSERVED,
  );
  assert.deepEqual(states(availability, "available"), SIGNAL_IDS);
  assert.deepEqual(availability.signals.session_ended.supportedBy, ["claude-code"]);
  assert.deepEqual(availability.signals.daily_cost_cap.supportedBy, ["claude-code", "codex"]);
});

test("an unknown agent fails closed except for resident timing and whole-machine watches", () => {
  const availability = deriveNotificationAvailability(
    [evidence("future-agent", NO_CAPABILITIES)],
    OBSERVED,
  );
  assert.deepEqual(states(availability, "available"), [
    "long_session",
    "went_cold",
    "full_machine",
    "machine_memory",
  ]);
  assert.deepEqual(states(availability, "unavailable"), [
    "cost_spike",
    "high_burn_rate",
    "stuck_loop",
    "file_collision",
    "stale_verification",
    "session_ended",
    "daily_cost_cap",
    "first_error",
    "project_spend_share",
    "token_budget",
    "account_quota_high",
    "account_quota_reset",
  ]);
  assert.match(
    notificationAvailabilityExplanation("session_ended", "unavailable")!,
    /cannot fire/,
  );
  assert.match(
    notificationAvailabilityExplanation("full_machine", "unavailable")!,
    /cannot fire/,
  );
});

test("no authoritative agent evidence is unknown, not unavailable", () => {
  const availability = deriveNotificationAvailability([]);
  assert.deepEqual(states(availability, "unknown"), SIGNAL_IDS);
  assert.deepEqual(availability.agents, []);
  assert.equal(
    notificationAvailabilityExplanation("cost_spike", "unknown"),
    "Watch availability appears after Seorak captures an agent session.",
  );
});

test("rolling-deploy fallback derives from the older agent ledger only when needed", () => {
  const fallback = [evidence("codex", CAPABILITY_REGISTRY.codex!)];
  const derived = resolveNotificationAvailability(undefined, fallback);
  assert.equal(derived.signals.session_ended.state, "unavailable");

  const explicit = deriveNotificationAvailability([
    evidence("claude-code", CAPABILITY_REGISTRY["claude-code"]!),
  ]);
  assert.equal(resolveNotificationAvailability(explicit, fallback), explicit);
});
