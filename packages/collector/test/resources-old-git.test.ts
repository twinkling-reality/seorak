/** What the owner is told when git was too old for the resource scan to look into a repository. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answerLocalChat } from "../src/local-chat.ts";
import { createOwnerReadingAdapters } from "../src/local-chat/reading-adapters.ts";
import { oldGitRepoIds, skippedRepositoriesNote } from "../src/resources/skipped.ts";
import { openResourceStore } from "../src/resources/store.ts";
import { RECORDS } from "./support/local-chat-records.ts";

const AT = "2026-12-06T12:00:00.000Z";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-old-git-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function scanned(pass: object): void {
  const opened = openResourceStore({ directory: dir });
  if (!opened.ok) throw new Error(opened.reason);
  opened.store.writeState("pass", { completedAt: AT, startedAt: AT, ...pass }, AT);
  opened.store.close();
}

describe("the note about repositories the last scan skipped", () => {
  it("counts them and names the git it needs", () => {
    scanned({ oldGitRepoIds: ["a", "b"] });
    expect(skippedRepositoriesNote("darwin", dir)).toBe(
      "The last resource scan skipped 2 repositories, so their worktrees, dependencies and build outputs are missing or out of date: it needs git 2.41 or newer. Update Apple's command line developer tools.",
    );
    scanned({ oldGitRepoIds: ["a"] });
    expect(skippedRepositoriesNote("linux", dir)).toBe(
      "The last resource scan skipped 1 repository, so its worktrees, dependencies and build outputs are missing or out of date: it needs git 2.41 or newer. Update the git in /usr/bin.",
    );
  });

  it("is absent when none was skipped, before the first scan, and after a scan that did not say", () => {
    expect(skippedRepositoriesNote("linux", dir)).toBeNull();
    scanned({});
    expect(skippedRepositoriesNote("linux", dir)).toBeNull();
    scanned({ oldGitRepoIds: [] });
    expect(skippedRepositoriesNote("linux", dir)).toBeNull();
    scanned({ oldGitRepoIds: "a" });
    expect(skippedRepositoriesNote("linux", dir)).toBeNull();
  });

  it("reads only the ids that are text", () => {
    expect(oldGitRepoIds({ readState: () => ({ oldGitRepoIds: ["a", 3, null] }) })).toEqual(["a"]);
  });

  it("is part of what the chat says about the footprint", async () => {
    const say = async () => {
      const { getSkippedRepositories } = createOwnerReadingAdapters({ directory: dir, merges: { byRepo: {} } }, Date.parse(AT));
      const adapters = { ...RECORDS.busy, getSkippedRepositories: getSkippedRepositories! };
      const request = { message: "What is my reclaimable footprint?" };
      return (await answerLocalChat(request, { directory: dir, allowModelSynthesis: false, adapters })).message.content;
    };
    scanned({});
    expect(await say()).toContain("Footprint tracks");
    expect(await say()).not.toContain("skipped");
    scanned({ oldGitRepoIds: ["a", "b"] });
    expect(await say()).toContain("The last resource scan skipped 2 repositories,");
  });
});
