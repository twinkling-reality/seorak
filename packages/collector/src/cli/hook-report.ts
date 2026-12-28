/** What setup and uninstall tell a person about each settings file they touched. */
import type { AccountProfileAgent } from "@seorak/types";
import { hookEvents, type HookFileFailure, type InstallResult, type LeftOutEvents } from "../install.ts";
import { currentCollectorInvocation } from "../invocation.ts";

const AGENT_NAMES: Partial<Record<AccountProfileAgent, string>> = {
  "claude-code": "Claude Code",
  "gemini-cli": "Gemini CLI",
  cursor: "Cursor",
};

export const agentName = (agent: AccountProfileAgent): string => AGENT_NAMES[agent] ?? agent;

function reportBackup(result: InstallResult): void {
  if (result.backedUp) {
    console.log(`  • backed up previous settings to ${result.settingsPath}.bak`);
  }
}

export function reportInstalled(who: string, result: InstallResult): void {
  const { added, repaired, settingsPath } = result;
  const removed = result.removed.filter((event) => !result.leftOut?.events.includes(event));
  if (added.length > 0) {
    console.log(`✓ ${who} hooks installed in ${settingsPath} (${added.join(", ")})`);
  }
  if (repaired.length > 0) {
    console.log(`✓ ${who} hooks updated for this install in ${settingsPath} (${repaired.join(", ")})`);
  }
  if (removed.length > 0) {
    console.log(`✓ ${who} hooks no longer needed taken out of ${settingsPath} (${removed.join(", ")})`);
  }
  if (added.length === 0 && repaired.length === 0 && result.removed.length === 0) {
    console.log(`✓ ${who} hooks already registered (${settingsPath})`);
  }
  reportLeftOut(result.leftOut);
  reportBackup(result);
}

/** Whether Claude Code still ignores the file, for an entry that is not Seorak's to take out. */
export const settingsIgnored = (leftOut: LeftOutEvents | undefined): boolean =>
  leftOut !== undefined && leftOut.remaining.length > 0;

/** Say which events were not bound because this Claude Code would then ignore the whole file. */
export function reportLeftOut(leftOut: LeftOutEvents | undefined): void {
  if (leftOut === undefined) return;
  if (settingsIgnored(leftOut)) {
    const { settingsPath, version, remaining } = leftOut;
    console.error(
      `✘ Claude Code ${version} ignores all of ${settingsPath}, permission rules and Seorak's hooks included, because it does not know ${hookEvents(remaining)}. That entry is not Seorak's: take ${remaining.join(" and ")} out of the file, or update Claude Code, send it one prompt, and run \`${currentCollectorInvocation()} setup\` again.`,
    );
    return;
  }
  const { settingsPath, version, events } = leftOut;
  console.log(
    `• Claude Code ${version} does not know ${hookEvents(events)}, and ignores a whole settings file that names one it does not know, so ${settingsPath} gets none. Update Claude Code, send it one prompt, then run \`${currentCollectorInvocation()} setup\` again.`,
  );
}

export function reportRemoved(who: string, result: InstallResult): void {
  if (result.removed.length === 0) {
    console.log(`• no Seorak hooks in ${result.settingsPath}`);
    return;
  }
  console.log(
    `✓ removed Seorak hooks of ${who} from ${result.settingsPath} (${result.removed.join(", ")})`,
  );
  reportBackup(result);
}

export function reportFailure(who: string, failure: Pick<HookFileFailure, "error">): void {
  console.error(`✘ ${who} hooks were not changed: ${failure.error}`);
}
