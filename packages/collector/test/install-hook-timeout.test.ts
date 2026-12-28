/**
 * How long each agent lets a Seorak hook run. Claude Code ends a SessionEnd
 * hook after 1.5 seconds unless its entry names a longer time, and the session
 * then has no end and no receipt.
 */
import { mkdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { addOrUpdateAccountProfile } from "../src/accounts-registry.ts";
import { mergeCursorHooks, mergeGeminiHooks, mergeHooks } from "../src/install.ts";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "absent" }),
  launchdServiceLoaded: () => false,
}));

const BIN = "/opt/seorak/dist";
const { at, read, write, seorak } = useCliHome();

type Hook = { command: string; timeout?: number };
type Hooks = Record<string, Array<{ hooks: Hook[] }>>;
const hooksOf = (merged: { settings: Record<string, unknown> }) => merged.settings.hooks as Hooks;

describe("the time an agent gives a Seorak hook", () => {
  it("is 60 seconds for the SessionEnd hook of Claude Code, and the agent's own for the others", () => {
    const hooks = hooksOf(mergeHooks({}, BIN));
    for (const [event, groups] of Object.entries(hooks)) {
      expect([event, groups[0]!.hooks[0]!.timeout]).toEqual([event, event === "SessionEnd" ? 60 : undefined]);
    }
  });

  it("is never set for Gemini CLI, which would read 60 as milliseconds, or for Cursor", () => {
    expect(JSON.stringify(mergeGeminiHooks({}, BIN).settings)).not.toContain("timeout");
    expect(JSON.stringify(mergeCursorHooks({}, BIN).settings)).not.toContain("timeout");
  });

  it("is added to an entry that has none, and a second merge changes nothing", () => {
    const old = mergeHooks({}, BIN).settings;
    delete (old.hooks as Hooks).SessionEnd![0]!.hooks[0]!.timeout;
    const repaired = mergeHooks(old, BIN);
    expect(repaired.repaired).toEqual(["SessionEnd"]);
    expect(hooksOf(repaired).SessionEnd![0]!.hooks[0]!.timeout).toBe(60);
    expect(mergeHooks(repaired.settings, BIN).repaired).toEqual([]);
  });

  it("stays what a person set it to", () => {
    const mine = mergeHooks({}, BIN).settings;
    (mine.hooks as Hooks).SessionEnd![0]!.hooks[0]!.timeout = 5;
    expect(mergeHooks(mine, BIN).repaired).toEqual([]);
    expect(hooksOf(mergeHooks(mine, "/elsewhere")).SessionEnd![0]!.hooks[0]!.timeout).toBe(5);
  });

  it("is repaired by setup in the default settings and in a connected profile", async () => {
    mkdirSync(at(".claude-work"));
    await seorak("setup", "--no-service");
    addOrUpdateAccountProfile({ agent: "claude-code", configDir: at(".claude-work"), label: "work", directory: at(".seorak") });
    await seorak("setup", "--no-service");
    const files = [".claude/settings.json", ".claude-work/settings.json"];
    for (const file of files) write(file, read(file).replace(/,\s*"timeout": 60/, ""));
    expect(files.map((file) => read(file).includes("timeout"))).toEqual([false, false]);
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    for (const file of files) expect(read(file).match(/"timeout": 60/g)).toHaveLength(1);
  });
});
