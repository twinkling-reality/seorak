/** A connected profile whose folder was deleted is not made again. */
import { chmodSync, existsSync, rmSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { readAccountProfiles, updateAccountProfile } from "../src/accounts-registry.ts";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "absent" }),
  launchdServiceLoaded: () => false,
  stopLaunchdService: () => ({ stopped: true, attempted: false }),
}));

const { at, holdsOurs, write, seorak } = useCliHome();

describe("setup with a connected profile whose folder is gone", () => {
  it("leaves it gone, says so, and serves the others", async () => {
    for (const name of ["work", "side"]) {
      write(`.claude-${name}/settings.json`, "{}");
      expect((await seorak("accounts", "add", name, "--dir", at(`.claude-${name}`), "--no-hooks")).code).toBe(0);
    }
    rmSync(at(".claude-work"), { recursive: true });

    const { code, out } = await seorak("setup", "--no-service");
    expect(existsSync(at(".claude-work"))).toBe(false);
    expect(out).toContain(`Claude Code (work): ${at(".claude-work")} does not exist, so it got no hooks`);
    expect(out).toContain("seorak accounts remove work");
    expect(out).toContain("verified hooks across 1 connected account profile(s)");
    expect(holdsOurs(".claude-side/settings.json")).toBe(true);
    expect(code).toBe(0);

    const { accountRef } = readAccountProfiles().find(({ label }) => label === "work")!;
    expect(updateAccountProfile({ accountRef, repairHooks: true }).hookInstall).toBeNull();
    expect(existsSync(at(".claude-work"))).toBe(false);
  });

  it("says nothing about a Codex profile, which has no hooks to miss", async () => {
    write(".codex-x/auth.json", "{}");
    await seorak("accounts", "add", "CX", "--dir", at(".codex-x"), "--agent", "codex");
    rmSync(at(".codex-x"), { recursive: true });
    const { code, out } = await seorak("setup", "--no-service");
    expect(out).not.toContain("codex-x");
    expect(code).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)("does not take a folder that it may not look into for a deleted one", async () => {
    write("locked/.claude-work/settings.json", "{}");
    await seorak("accounts", "add", "work", "--dir", at("locked/.claude-work"), "--no-hooks");
    chmodSync(at("locked"), 0o000);
    try {
      const { code, out, err } = await seorak("setup", "--no-service");
      expect(out).not.toContain("does not exist");
      expect(err).toContain("Claude Code (work)");
      expect(code).toBe(1);
    } finally {
      chmodSync(at("locked"), 0o700);
    }
  });
});
