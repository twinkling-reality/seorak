/**
 * Uninstall takes Seorak's hooks out of every settings file that has some, also
 * those of accounts connected beside the default ones. A hook left behind fires
 * on every event into a script that is about to go.
 */
import { collectorCaptureState } from "../src/collector-lifecycle.ts";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "linux",
}));

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "absent" }),
  launchdServiceLoaded: () => false,
  stopLaunchdService: () => ({ stopped: true, attempted: false }),
}));

const { at, read, holdsOurs, write, seorak } = useCliHome();

const MINE = '{\n  // mine\n  "ui": {}\n}\n';
const PROFILES = [
  ".claude-work/settings.json",
  ".gemini-work/settings.json",
  ".cursor-work/hooks.json",
  "elsewhere/settings.json",
];

/** Setup, then three accounts that discovery finds and one that only accounts.json names. */
async function connectAccounts(): Promise<void> {
  for (const folder of [".gemini", ".claude-work", ".gemini-work", ".cursor-work", "elsewhere"]) {
    mkdirSync(at(folder));
  }
  write(".gemini-work/settings.json", MINE);
  expect((await seorak("setup", "--no-service")).code).toBe(0);
  expect((await seorak("accounts", "connect-all")).code).toBe(0);
  expect((await seorak("accounts", "add", "far", "--dir", at("elsewhere"), "--agent", "claude-code")).code).toBe(0);
  for (const file of PROFILES) expect(holdsOurs(file)).toBe(true);
}

/** Every file below the home folder that names a Seorak hook. */
function filesWithHooks(folder = at("")): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return filesWithHooks(path);
    return /--seorak-hook-path=|hook-[a-z-]+\.mjs/.test(readFileSync(path, "latin1")) ? [path] : [];
  });
}

describe("uninstall with connected accounts", () => {
  it.each(["--hooks", "--purge"])("%s leaves no hook in any settings file, and none in a backup", async (flag) => {
    await connectAccounts();
    const plan = await seorak("uninstall", flag, "--dry-run");
    expect(plan.code).toBe(0);
    for (const file of PROFILES) expect(plan.out).toContain(`would remove Seorak hooks from ${at(file)}`);
    expect(filesWithHooks()).toHaveLength(PROFILES.length + 2);

    const { code, out } = await seorak("uninstall", flag);
    expect(code).toBe(0);
    for (const file of PROFILES) expect(out).toContain(` from ${at(file)} (`);
    expect(filesWithHooks()).toEqual([]);
    expect(read(".gemini-work/settings.json")).toBe(MINE);
    expect(existsSync(at(".seorak"))).toBe(flag === "--hooks");
  });

  it("--purge names the MCP entries that it leaves in the agents' configs, and how to take them out", async () => {
    mkdirSync(at(".cursor"));
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    expect((await seorak("uninstall", "--purge", "--dry-run")).out).not.toContain("MCP");
    expect((await seorak("mcp", "setup", "--agent", "cursor")).code).toBe(0);
    const left = `the seorak MCP server in ${at(".cursor/mcp.json")}. \`seorak mcp remove\` takes it out`;
    expect((await seorak("uninstall", "--purge", "--dry-run")).out).toContain(`would leave ${left}`);
    expect((await seorak("uninstall", "--purge")).out).toContain(`left ${left}`);
    expect((await seorak("mcp", "remove")).code).toBe(0);
    expect((await seorak("uninstall", "--purge")).out).not.toContain("MCP");
  });

  it("finds a profile that accounts.json no longer names", async () => {
    await connectAccounts();
    expect((await seorak("accounts", "remove", "far")).code).toBe(0);
    write(".seorak/accounts.json", "{ broken");
    const { code, err } = await seorak("uninstall", "--hooks");
    expect(code).toBe(1);
    expect(err).toContain(`${at(".seorak/accounts.json")} cannot be read`);
    expect((await seorak("uninstall", "--purge")).err).toContain("nothing was purged, and capture goes on");
    expect(filesWithHooks()).toEqual([at("elsewhere/settings.json")]);
  });

  it("are repaired by setup --connect-accounts and accounts connect-all when their Node is gone", async () => {
    await connectAccounts();
    const good = read("elsewhere/settings.json");
    const breakIt = () => write("elsewhere/settings.json", good.replaceAll(/'[^']*\/node'/g, "'/gone/node'"));
    breakIt();
    expect((await seorak("status")).code).toBe(1);
    expect((await seorak("setup", "--no-service", "--connect-accounts")).code).toBe(0);
    expect(read("elsewhere/settings.json")).toBe(good);
    const work = read(".claude-work/settings.json");
    write(".claude-work/settings.json", work.replaceAll(/'[^']*\/node'/g, "'/gone/node'"));
    expect((await seorak("accounts", "connect-all")).code).toBe(0);
    expect(read(".claude-work/settings.json")).toBe(work);
  });

  it("does a file once that two profiles share through a link, and setup accepts it", async () => {
    mkdirSync(at(".claude-a"));
    mkdirSync(at(".claude-b"));
    write(".claude-b/settings.json", "{}");
    symlinkSync("../.claude-b/settings.json", at(".claude-a/settings.json"));
    expect((await seorak("setup", "--no-service", "--connect-accounts")).code).toBe(0);
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    expect((await seorak("status")).code).toBe(0);
    expect(read(".claude-b/settings.json")).toContain("hook-session-start.mjs");
    expect((await seorak("uninstall", "--purge")).code).toBe(0);
    expect(read(".claude-b/settings.json")).not.toContain("seorak");
    expect(lstatSync(at(".claude-a/settings.json")).isSymbolicLink()).toBe(true);
  });

  it("purges a file that names `hooks` twice", async () => {
    write(".claude/settings.json", '{"hooks":{"PreToolUse":[]},"a":1,"hooks":{}}');
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    expect((await seorak("uninstall", "--purge")).code).toBe(0);
    expect(read(".claude/settings.json")).not.toContain("seorak");
  });

  it("purges nothing and leaves capture on when one profile cannot be changed", async () => {
    await connectAccounts();
    const before = filesWithHooks();
    const good = read(".claude-work/settings.json");
    write(".claude-work/settings.json", `${good} oops`);
    const { code, err } = await seorak("uninstall", "--purge");
    expect(code).toBe(1);
    expect(err).toContain("nothing was purged, and capture goes on");
    expect(filesWithHooks()).toEqual(before);
    expect(collectorCaptureState(at(".seorak"))).toBe("active");
    write(".claude-work/settings.json", good);
    expect((await seorak("uninstall", "--purge")).code).toBe(0);
    expect(filesWithHooks()).toEqual([]);
  });

  it("does the other profiles and fails when one cannot be changed", async () => {
    await connectAccounts();
    const broken = `${read(".claude-work/settings.json")} oops`;
    write(".claude-work/settings.json", broken);
    const { code, err } = await seorak("uninstall", "--hooks");
    expect(code).toBe(1);
    expect(err).toContain(`Claude Code hooks were not changed: ${at(".claude-work/settings.json")} is not valid JSON`);
    expect(filesWithHooks().filter((path) => !path.includes(".seorak"))).toEqual([at(".claude-work/settings.json")]);
    expect(read(".claude-work/settings.json")).toBe(broken);
  });

  it("is not stopped by a broken or linked file in which Seorak has nothing", async () => {
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    write(".claude-other/settings.json", "{ broken");
    write("dotfiles/gemini.json", MINE);
    mkdirSync(at(".gemini"));
    symlinkSync(at("dotfiles/gemini.json"), at(".gemini/settings.json"));
    expect((await seorak("uninstall", "--purge", "--dry-run")).code).toBe(0);
    expect((await seorak("uninstall", "--purge")).code).toBe(0);
    expect(read(".claude-other/settings.json")).toBe("{ broken");
    expect(filesWithHooks()).toEqual([]);
  });
});

describe("accounts remove --strip-hooks", () => {
  it("keeps the account when its hooks cannot be removed", async () => {
    await connectAccounts();
    write("elsewhere/settings.json", `${read("elsewhere/settings.json")} oops`);
    expect((await seorak("accounts", "remove", "far", "--strip-hooks")).code).toBe(1);
    expect(read(".seorak/accounts.json")).toContain('"far"');
  });
});
