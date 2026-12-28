/**
 * Connecting an account from `npx seorak`. The command runs out of npm's cache,
 * and a hook bound to a script there stops when the cache is emptied.
 */
import { mkdirSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addOrUpdateAccountProfile } from "../src/accounts-registry.ts";
import { boundHookScripts } from "../src/install.ts";
import { useCliHome } from "./support/cli-home.ts";

const npx = vi.hoisted(() => ({ root: "" }));
vi.mock("../src/package-layout.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/package-layout.ts")>()),
  collectorPackageRoot: () => npx.root,
  collectorExecutableDirectory: () => `${npx.root}/dist`,
  collectorVersion: () => "9.8.7",
}));
const npm = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: npm,
}));

const { at, write, seorak } = useCliHome();
const SCRIPTS = ["start", "end"].map((name) => `hook-session-${name}.mjs`);
const ENTRIES = [
  ...SCRIPTS,
  "seorak.mjs",
  "daemon.mjs",
  "hook-tool-use.mjs",
  "hook-notification.mjs",
  "hook-user-prompt.mjs",
  "hook-turn-end.mjs",
];

function writePackage(root: string): void {
  write(`${root}/seorak/package.json`, '{"name":"seorak","version":"9.8.7"}');
  for (const file of ENTRIES) write(`${root}/seorak/dist/${file}`, "");
  write(`${root}/@seorak/dashboard/package.json`, "{}");
}
const STAGED = ".seorak/runtime/9.8.7/node_modules";
const profileScripts = () =>
  boundHookScripts({ agent: "claude-code", settingsPath: at(".claude-work/settings.json") });

beforeEach(() => {
  npx.root = at("npm/_npx/1a2b/node_modules/seorak");
  writePackage("npm/_npx/1a2b/node_modules");
  mkdirSync(at(".claude-work"));
  npm.mockReset().mockImplementation(() => {
    writePackage(STAGED);
    return { status: 0, stdout: "", stderr: "" };
  });
});

describe("an account connected from npm's cache", () => {
  it.each([
    [["connect-all"]],
    [["discover", "--connect-all"]],
    [["add", "work", "--dir", "~/.claude-work"]],
  ])("by `accounts %s` runs the staged copy, installed once", async (args) => {
    expect((await seorak("accounts", ...args)).code).toBe(0);
    expect(profileScripts()).toHaveLength(8);
    for (const script of profileScripts()) expect(script).toContain(at(`${STAGED}/seorak/dist/`));
    expect((await seorak("accounts", ...args)).code).toBe(0);
    expect(npm.mock.calls.filter(([, argv]) => (argv as string[]).includes("install"))).toHaveLength(1);
  });

  it("is not connected when npm cannot stage the copy", async () => {
    npm.mockReturnValue({ status: 1, stdout: "", stderr: "npm error network" });
    const { code, err } = await seorak("accounts", "connect-all");
    expect(code).toBe(1);
    expect(err).toContain("no account was connected");
    expect(err).toContain("npm error network");
    expect(profileScripts()).toEqual([]);
  });

  it("takes no copy when it binds no hooks", async () => {
    expect((await seorak("accounts", "connect-all", "--no-hooks")).code).toBe(0);
    expect(npm.mock.calls.filter(([, argv]) => (argv as string[]).includes("install"))).toEqual([]);
  });

  it("is refused by the daemon, which never waits for npm, until setup staged the copy", () => {
    const add = () =>
      addOrUpdateAccountProfile({
        agent: "claude-code",
        configDir: at(".claude-work"),
        directory: at(".seorak"),
      });
    expect(add).toThrow(/Run `npx seorak setup` first/);
    writePackage(STAGED);
    write(".seorak/runtime/9.8.7/complete", "");
    add();
    expect(profileScripts()[0]).toContain(at(STAGED));
    expect(npm).not.toHaveBeenCalled();
  });
});

// npx puts nothing on PATH, so a command named without it cannot be typed.
describe("what a command run from npm's cache tells its reader to type", () => {
  it.each([
    [["accounts"], "Run `npx seorak accounts connect-all` or `npx seorak accounts add"],
    [["accounts", "discover"], "Run `npx seorak accounts connect-all` to connect 1 profile(s)"],
    [["accounts", "connect-all"], "run `npx seorak accounts poll on`"],
    [[], "commands: npx seorak fleet [--watch] | preflight | verify | status | open"],
    [["home", "nowhere"], "Run `npx seorak home` to list choices"],
  ])("`%s`", async (args, says) => {
    const { out, err } = await seorak(...args);
    expect(`${out}\n${err}`).toContain(says);
    expect(`${out}\n${err}`).not.toMatch(/`seorak /);
  });
});
