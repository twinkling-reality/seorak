/**
 * `seorak setup`, `uninstall` and `status` against the settings files of every
 * agent, in a home folder of their own: what each command says about a file,
 * what it leaves in it, and how it ends.
 *
 * launchd is replaced, so no command can stop a service of the machine that
 * runs this.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { inspectProfileHooks } from "../src/install.ts";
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

describe("a settings file that has comments or is broken", () => {
  it("gets and loses Gemini CLI hooks, and keeps its comments", async () => {
    const text = '{\n  // my theme\n  "ui": { "theme": "GitHub" } /* dark */\n}\n';
    write(".gemini/settings.json", text);
    const setup = await seorak("setup", "--no-service");
    expect(setup.code).toBe(0);
    expect(setup.out).toContain(`✓ Gemini CLI hooks installed in ${at(".gemini/settings.json")}`);
    expect(inspectProfileHooks("gemini-cli", at(".gemini")).hookStatus).toBe("bound");
    expect(read(".gemini/settings.json")).toContain("// my theme");
    expect((await seorak("status")).out).toContain("• gemini-cli: 5/5 hooks bound");

    const uninstall = await seorak("uninstall", "--hooks");
    expect(uninstall.code).toBe(0);
    expect(uninstall.out).toContain(`removed Seorak hooks of Gemini CLI from ${at(".gemini/settings.json")}`);
    expect(read(".gemini/settings.json")).toBe(text);
  });

  it("keeps a person's comments when Gemini CLI hooks are removed around them", async () => {
    const notes = ['// off for now: "BeforeTool"', "/* mine */"];
    write(".gemini/settings.json", `{\n  "hooks": {\n    ${notes[0]}\n    "AfterTool": [ ${notes[1]} ]\n  }\n}\n`);
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    expect((await seorak("uninstall", "--hooks")).code).toBe(0);
    for (const note of notes) expect(read(".gemini/settings.json")).toContain(note);
    expect(read(".gemini/settings.json")).not.toContain("hook-");
  });

  it("is read through a link by status, and never written through one", async () => {
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    renameSync(at(".claude/settings.json"), at("mine.json"));
    symlinkSync(at("mine.json"), at(".claude/settings.json"));
    const linked = read("mine.json");
    expect((await seorak("status")).code).toBe(0);
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    write("mine.json", linked.replaceAll("hook-turn-end.mjs", "hook-gone.mjs"));
    const { code, err } = await seorak("setup", "--no-service");
    expect(code).toBe(1);
    expect(err).toContain("is a symbolic link, and Seorak does not write through one");
    expect(read("mine.json")).not.toContain("hook-turn-end.mjs");
  });

  it("fails setup when a connected profile cannot be repaired", async () => {
    mkdirSync(at(".claude-work"));
    expect((await seorak("setup", "--no-service", "--connect-accounts")).code).toBe(0);
    write(".claude-work/settings.json", "{ broken");
    for (const flags of [[], ["--connect-accounts"]]) {
      const { code, err } = await seorak("setup", "--no-service", ...flags);
      expect(code).toBe(1);
      expect(err).toContain(`hooks were not changed: ${at(".claude-work/settings.json")} is not valid JSON`);
    }
    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).not.toContain("..");
  });

  it("is named by status when a connected profile lost its hooks", async () => {
    mkdirSync(at(".claude-work"));
    expect((await seorak("setup", "--no-service", "--connect-accounts")).code).toBe(0);
    expect((await seorak("status")).out).not.toContain("• account");
    write(".claude-work/settings.json", "{}");
    const status = await seorak("status");
    expect(status.code).toBe(0);
    expect(status.out).toMatch(/• account ".+": 0\/8 hooks bound\. Run `.*setup` to add them\./);

    rmSync(at(".claude-work"), { recursive: true });
    const gone = await seorak("status");
    expect(gone.code).toBe(0);
    expect(gone.out).toMatch(/• account ".+": .*\.claude-work does not exist\. `.* accounts remove .+` disconnects it\./);
    expect(gone.out).not.toContain("0/8 hooks bound. Run");
  });

  it.each([false, true])("is not named twice by status when the home folder is a connected profile, linked: %s", async (linked) => {
    if (linked) {
      mkdirSync(at("real"));
      symlinkSync(at("real"), at(".claude"));
    }
    await seorak("setup", "--no-service", "--connect-accounts");
    await seorak("accounts", "add", "home", "--dir", at(".claude"));
    write(".claude/settings.json", "{}");
    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).toContain("✘ hooks: 0/8 bound");
    expect(status.out).not.toContain("• account");
  });

  it("fails setup when the history cannot be opened", async () => {
    write(".seorak/history.sqlite", "this is no database, and longer than the header of one. ".repeat(20));
    const { code, err } = await seorak("setup", "--no-service");
    expect(code).toBe(1);
    expect(err).toContain("✘ local history could not be opened");
  });

  it("that is not UTF-8 text keeps its bytes", async () => {
    mkdirSync(at(".claude"));
    const latin1 = Buffer.from('{"note":"caf\u00e9"}', "latin1");
    writeFileSync(at(".claude/settings.json"), latin1);
    const { code, err } = await seorak("setup", "--no-service");
    expect(code).toBe(1);
    expect(err).toContain("is not UTF-8 text");
    expect(readFileSync(at(".claude/settings.json")).equals(latin1)).toBe(true);
  });

  it("is the only one that uninstall visits when SEORAK_SETTINGS names it", async () => {
    mkdirSync(at(".gemini"));
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    write("one.json", read(".claude/settings.json"));
    vi.stubEnv("SEORAK_SETTINGS", at("one.json"));
    expect((await seorak("uninstall", "--hooks")).code).toBe(0);
    expect(holdsOurs("one.json")).toBe(false);
    expect(holdsOurs(".claude/settings.json")).toBe(true);
    expect(holdsOurs(".gemini/settings.json")).toBe(true);
  });

  it("is named by setup, uninstall and status, which do the other files and fail", async () => {
    write(".gemini/settings.json", "{ broken\n");
    write(".cursor/hooks.json", '{ "version": 1 } // mine\n');
    const setup = await seorak("setup", "--no-service");
    expect(setup.code).toBe(1);
    expect(setup.err).toContain(`Gemini CLI hooks were not changed: ${at(".gemini/settings.json")} is not valid JSON`);
    expect(setup.err).toContain(`Cursor hooks were not changed: ${at(".cursor/hooks.json")} is not valid JSON`);
    expect(holdsOurs(".claude/settings.json")).toBe(true);

    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).toContain(`✘ gemini-cli: ${at(".gemini/settings.json")} is not valid JSON`);
    expect(status.out).toContain(`✘ cursor: ${at(".cursor/hooks.json")} is not valid JSON`);

    // Nothing of Seorak's is in the broken files yet, so uninstall can leave them.
    const none = await seorak("uninstall", "--hooks");
    expect(none.code).toBe(0);
    expect(read(".gemini/settings.json")).toBe("{ broken\n");

    const ours = `{ broken "node /x/hook-session-start.mjs"\n`;
    write(".gemini/settings.json", ours);
    write(".cursor/hooks.json", ours);
    await seorak("setup", "--no-service");
    for (const args of [["--hooks"], ["--purge"]]) {
      const uninstall = await seorak("uninstall", ...args);
      expect(uninstall.code).toBe(1);
      expect(uninstall.err).toContain(at(".gemini/settings.json"));
      expect(uninstall.err).toContain(at(".cursor/hooks.json"));
      expect(existsSync(at(".seorak"))).toBe(true);
    }
    expect(holdsOurs(".claude/settings.json")).toBe(false);
    expect(read(".gemini/settings.json")).toBe(ours);
  });

  it("of Claude Code does not keep the hooks of the other agents in place", async () => {
    mkdirSync(at(".gemini"));
    await seorak("setup", "--no-service");
    write(".claude/settings.json", `${read(".claude/settings.json")} // mine`);
    const uninstall = await seorak("uninstall", "--hooks");
    expect(uninstall.code).toBe(1);
    expect(uninstall.err).toContain(`Claude Code hooks were not changed: ${at(".claude/settings.json")}`);
    expect(uninstall.out).not.toContain("removed Seorak hooks of Claude Code");
    expect(holdsOurs(".gemini/settings.json")).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("is named when it cannot be written", async () => {
    write(".gemini/settings.json", "{}\n");
    chmodSync(at(".gemini/settings.json"), 0o400);
    const setup = await seorak("setup", "--no-service");
    expect(setup.code).toBe(1);
    expect(setup.err).toMatch(/Gemini CLI hooks were not changed: EACCES/);
  });
});
