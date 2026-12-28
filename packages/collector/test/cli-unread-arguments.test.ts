/** Every command names a word or a flag that it does not read, and ends with 1. */
import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { useCliHome } from "./support/cli-home.ts";

vi.mock(import("../src/launchd.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  inspectLaunchdService: () => ({ state: "absent", error: null }),
  launchdServiceLoaded: () => false,
  stopLaunchdService: () => ({ stopped: true, attempted: false, error: null }),
}));

const { at, write, seorak } = useCliHome();

/** The words with which each command is complete, so that only the one more is wrong. */
const COMMANDS = [
  "",
  "open",
  "setup",
  "login",
  "home Personal",
  "local report",
  "local sessions",
  "local replay s1",
  "local history-reach",
  "local export",
  "local dashboard",
  "preflight",
  "capacity",
  "verify",
  "scoreboard",
  "chat",
  "fleet",
  "emit",
  "mcp setup",
  "mcp status",
  "mcp remove",
  "mcp print",
  "remote credential",
  "recovery download",
  "status",
  "accounts list",
  "accounts discover",
  "accounts connect-all",
  "accounts add Work",
  "accounts rename Work Home",
  "accounts remove Work",
  "accounts poll on Work",
  "accounts refresh Work",
  "reclaim plan",
  "reclaim run",
  "reclaim log",
  "reclaim doctor",
  "reclaim clean rsc_1",
  "start",
  "stop",
  "restart",
  "reload",
  "uninstall",
].map((command) => [command]);

describe("a word or a flag that a command does not read", () => {
  it.each(COMMANDS)("is named by `seorak %s`", async (command) => {
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    const words = command.split(" ").filter(Boolean);
    try {
      for (const extra of ["--bogus", "--bogus=1", "bogus"]) {
        if (command === "" && extra === "bogus") continue; // That word is the command.
        written.length = 0;
        const { code, err } = await seorak(...words, extra);
        expect(`${err}\n${written.join("")}`, extra).toMatch(/✘.*\bbogus\b/);
        expect(code, extra).toBe(1);
      }
    } finally {
      stderr.mockRestore();
    }
  });

  it("is named by `seorak ask` when it is a flag, and is the question when it is a word", async () => {
    for (const flag of ["--bogus", "--bogus=1"]) {
      const { code, err } = await seorak("ask", "cost", flag);
      expect(err).toContain("unknown ask flag: --bogus");
      expect(code).toBe(1);
    }
    expect((await seorak("ask", "bogus", "cost", "--deterministic")).err).not.toContain("✘");
  });

  it("is refused where a flag says the same thing already", async () => {
    const { code, err } = await seorak("accounts", "refresh", "Home", "--account", "Work");
    expect(err).toBe("✘ unexpected accounts refresh argument: Home");
    expect(code).toBe(1);
  });

  it.each([
    ["setup --no-service --poll-quotas", "--poll-quotas", "--connect-accounts"],
    ["accounts discover --poll", "--poll", "--connect-all"],
    ["fleet --interval 5", "--interval", "--watch"],
  ])("is refused in `seorak %s`, where a flag does nothing by itself", async (command, flag, partner) => {
    const { code, out, err } = await seorak(...command.split(" "));
    expect(err.split("\n")[0]).toBe(`✘ ${flag} does nothing without ${partner}`);
    expect(out).toBe("");
    expect(code).toBe(1);
    expect(existsSync(at(".claude/settings.json"))).toBe(false);
  });

  it("leaves a flag together with the one it needs, in either order", async () => {
    for (const words of [["--poll", "--connect-all"], ["--connect-all", "--poll"]]) {
      expect((await seorak("accounts", "discover", ...words)).code).toBe(0);
    }
  });

  it("leaves the flags that stand for a word of `accounts rename` and `remove`", async () => {
    write(".claude-work/settings.json", "{}");
    await seorak("accounts", "add", "Work", "--dir", at(".claude-work"), "--no-hooks");
    expect((await seorak("accounts", "rename", "Work", "--label", "Home")).code).toBe(0);
    expect((await seorak("accounts", "remove", "--account", "Home")).out).toContain('Removed "Home"');
  });
});
