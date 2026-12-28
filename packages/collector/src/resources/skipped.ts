/**
 * The repositories the last scan could not look into because git was too old (git.ts): kept
 * in the ledger with the cycle that skipped them, and said wherever its rows are shown, since
 * a skipped repository otherwise reads like one that holds nothing.
 */
import { openResourceStoreReadOnly, type ResourceStore } from "./store.ts";

/** The ids the last finished cycle skipped for that reason; none when it did not say. */
export function oldGitRepoIds(store: Pick<ResourceStore, "readState">): string[] {
  const ids = (store.readState("pass") as { oldGitRepoIds?: unknown } | null)?.oldGitRepoIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
}

/** How many there are and what to do, for the owner. Null when there are none, or no ledger to read. */
export function skippedRepositoriesNote(platform: NodeJS.Platform, directory?: string): string | null {
  const store = openResourceStoreReadOnly(directory);
  if (store === null) return null;
  let count: number;
  try {
    count = oldGitRepoIds(store).length;
  } catch {
    return null;
  } finally {
    store.close();
  }
  if (count === 0) return null;
  const [repositories, their] = count === 1 ? ["1 repository", "its"] : [`${count} repositories`, "their"];
  const remedy = platform === "darwin" ? "Update Apple's command line developer tools" : "Update the git in /usr/bin";
  return `The last resource scan skipped ${repositories}, so ${their} worktrees, dependencies and build outputs are missing or out of date: it needs git 2.41 or newer. ${remedy}.`;
}
