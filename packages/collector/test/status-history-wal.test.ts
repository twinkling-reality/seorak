/**
 * `seorak status` where SQLite refuses its write-ahead log. No network volume is
 * at hand here, so the tests turn the mode of a local file back by hand: what a
 * refusal leaves is the same, a current history in another mode.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { openLocalHistory } from "../src/local-store/schema.ts";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "linux",
}));

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "absent" }),
  launchdServiceLoaded: () => false,
}));

const { at, seorak } = useCliHome();

function editHistory(sql: string): void {
  const database = new DatabaseSync(at(".seorak/history.sqlite"));
  database.exec(sql);
  database.close();
}

describe("a history that SQLite keeps without a write-ahead log", () => {
  it("fails status, which names the folder and what to do", async () => {
    await seorak("setup", "--no-service");
    expect((await seorak("status")).code).toBe(0);
    editHistory("PRAGMA journal_mode = DELETE");
    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).toContain(`✘ history: SQLite is not using its write-ahead log in ${at(".seorak")}`);
    expect(status.out).toContain("keep the state folder (SEORAK_DIR) on a local disk");
    openLocalHistory(at(".seorak")).close();
    expect((await seorak("status")).out).not.toContain("write-ahead log");
  });

  it("says nothing about an older release's history, which never asked for the log", async () => {
    await seorak("setup", "--no-service");
    editHistory("PRAGMA journal_mode = DELETE; PRAGMA user_version = 8");
    expect((await seorak("status")).out).not.toContain("write-ahead log");
  });
});
