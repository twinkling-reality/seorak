/**
 * cli-agent-tools.ts - public facade for agent and developer CLI subcommands
 * (preflight, verify, scoreboard, fleet, emit) implemented under `./cli-tools/`,
 * over the readings in `./local-readings/` that they share with the local plane.
 */
export { CAPABILITY_REGISTRY } from "@seorak/types";

export { blockingReasonsForReceipt } from "./cli-tools/shared.ts";

export {
  buildCliPreflight,
  type CliPreflightResult,
  type PreflightRecommendation,
} from "./local-readings/cli-preflight.ts";
export { cmdPreflight } from "./cli-tools/preflight.ts";

export {
  buildCliVerify,
  inspectUnifiedDiffHygiene,
  type CliVerifyResult,
} from "./local-readings/cli-verify.ts";
export { cmdVerify } from "./cli-tools/verify.ts";

export {
  buildCliScoreboard,
  type CliScoreboardResult,
} from "./local-readings/cli-scoreboard.ts";
export { cmdScoreboard } from "./cli-tools/scoreboard.ts";

export {
  buildCliFleet,
  cmdFleet,
  formatFleetLines,
  formatWaitDuration,
  type CliFleetResult,
  type CliFleetTree,
} from "./cli-tools/fleet.ts";

export { cmdEmit } from "./cli-tools/emit.ts";
