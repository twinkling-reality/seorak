/**
 * `seorak preflight` - read-only pre-flight check summarizing machine posture,
 * provider headroom, repo cleanliness, active contention, and recent
 * verification status.
 */
import { buildCliPreflight } from "../local-readings/cli-preflight.ts";
import { collectorDir } from "../paths.ts";
import { PREFLIGHT_FLAGS, validateFlags } from "./shared.ts";

export function cmdPreflight(
  extraPositionals: string[],
  flags: Record<string, string | boolean>,
): number {
  if (extraPositionals.length > 0) {
    console.error(`✘ unexpected preflight argument: ${extraPositionals[0]}`);
    return 1;
  }
  const flagError = validateFlags(flags, PREFLIGHT_FLAGS, "preflight");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const result = buildCliPreflight({ cwd, directory: collectorDir() });
  const strictFail =
    flags.strict === true &&
    (result.verdict === "hold" || result.blockingReasons.length > 0);
  if (flags.json === true) {
    console.log(JSON.stringify(result, null, 2));
    return strictFail ? 1 : 0;
  }

  const scope = result.repoLabel ? `repo ${result.repoLabel}` : "portfolio";
  const summaryTag =
    result.recommendation === "proceed"
      ? result.verdict
      : `${result.verdict}, ${result.recommendation}`;
  console.log(`seorak preflight (${scope}): ${result.status} [${summaryTag}]`);
  if (result.machine.observed) {
    const loadText =
      result.machine.latestLoad1m === null
        ? "unmeasured"
        : `${result.machine.latestLoad1m.toFixed(1)}/${result.machine.logicalCores ?? "?"} cores`;
    const satText = result.machine.saturated ? "saturated" : "headroom ok";
    console.log(`  machine: ${loadText} (${satText})`);
  } else {
    console.log("  machine: unmeasured");
  }
  const subagentWord = result.activeSubagents === 1 ? "subagent" : "subagents";
  const waitingNote = result.awaitingInputCount > 0 ? `, ${result.awaitingInputCount} waiting for you` : "";
  console.log(
    `  active sessions: ${result.activeSessions.length} (${result.activeSubagents} ${subagentWord})${waitingNote}, file collisions: ${result.activeFileCollisions}`,
  );
  if (result.resources.observed) {
    const diskText = result.resources.disk.observed
      ? `disk ${result.resources.disk.pressure ?? "unknown"}`
      : "disk unobserved";
    const leaksText = `open leaks ${result.resources.leaks.openCount ?? 0}`;
    const locksText =
      result.resources.locks.repoStaleCount !== null
        ? `stale locks ${result.resources.locks.repoStaleCount} repo / ${result.resources.locks.staleCount ?? 0} total`
        : `stale locks ${result.resources.locks.staleCount ?? 0}`;
    console.log(`  resources: ${diskText}, ${leaksText}, ${locksText}`);
  }
  if (result.blockingReasons.length > 0) {
    console.log(`  blocking reasons: ${result.blockingReasons.join(", ")}`);
  }
  if (result.cautionReasons.length > 0) {
    console.log(`  caution reasons: ${result.cautionReasons.join(", ")}`);
  }
  if (result.recentVerification.checkedSessionCount > 0) {
    console.log(
      `  recent verification: ${result.recentVerification.cleanCount}/${result.recentVerification.checkedSessionCount} clean, ${result.recentVerification.staleVerificationCount} stale`,
    );
  }
  return strictFail ? 1 : 0;
}
