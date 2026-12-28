/** Hook events that the Claude Code of a profile does not know are not left in its settings. */
import { chmodSync, closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, utimesSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readClaudeCodeVersion } from "../src/claude-code-version.ts";
import { readAccountProfiles, updateAccountProfile } from "../src/accounts-registry.ts";
import { buildLocalAccountsSnapshot } from "../src/accounts-snapshot.ts";
import { inspectProfileHooks } from "../src/install.ts";
import { useCliHome } from "./support/cli-home.ts";

vi.mock(import("../src/launchd.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  inspectLaunchdService: () => ({ state: "absent", error: null }),
  launchdServiceLoaded: () => false,
  stopLaunchdService: () => ({ stopped: true, attempted: false, error: null }),
}));

const { at, write, seorak } = useCliHome();

/** The lines that `claude -p hi` of 2.1.77 and 2.1.78 wrote, with the ids and texts shortened. */
const sessionLines = (version: string): string[] => [
  '{"type":"queue-operation","operation":"enqueue","timestamp":"2026-12-24T08:05:09.006Z","sessionId":"1012","content":"hi"}',
  `{"parentUuid":null,"isSidechain":false,"type":"progress","data":{"type":"hook_progress","hookEvent":"SessionStart"},"uuid":"2b59","userType":"external","entrypoint":"sdk-cli","cwd":"/w","sessionId":"1012","version":"${version}","gitBranch":"HEAD"}`,
  `{"parentUuid":"2b59","isSidechain":false,"type":"user","message":{"role":"user","content":"hi"},"uuid":"9f59","timestamp":"2026-12-24T08:05:09.026Z","userType":"external","cwd":"/w","sessionId":"1012","version":"${version}","gitBranch":"HEAD"}`,
  '{"type":"last-prompt","lastPrompt":"hi","sessionId":"1012"}',
];

let clock = 1_700_000_000;
/** Write a session file that is newer than every one before it. */
function session(profile: string, name: string, lines: readonly string[]): string {
  const path = `${profile}/projects/-w/${name}.jsonl`;
  write(path, `${lines.join("\n")}\n`);
  clock += 60;
  utimesSync(at(path), clock, clock);
  return at(path);
}

const hooksOf = (profile: string): Record<string, unknown> =>
  JSON.parse(readFileSync(at(`${profile}/settings.json`), "utf8")).hooks ?? {};

describe("readClaudeCodeVersion", () => {
  it("reads the version that the newest session file names", () => {
    session(".claude", "a", sessionLines("2.1.78"));
    expect(readClaudeCodeVersion(at(".claude"))).toBe("2.1.78");
    session(".claude", "b", sessionLines("2.1.77"));
    expect(readClaudeCodeVersion(at(".claude"))).toBe("2.1.77");
  });

  it("reads the last version of a session that an update went through", () => {
    session(".claude", "a", [...sessionLines("2.1.77"), ...sessionLines("2.1.78")]);
    expect(readClaudeCodeVersion(at(".claude"))).toBe("2.1.78");
  });

  it("does not take a version that a tool or a prompt holds for its own", () => {
    session(".claude", "a", [
      ...sessionLines("2.1.78"),
      '{"type":"user","toolUseResult":{"version":"1.0.0"},"message":{"content":"{\\"version\\":\\"1.0.1\\"}"}}',
    ]);
    expect(readClaudeCodeVersion(at(".claude"))).toBe("2.1.78");
  });

  it("knows none without a folder, a file or a version, and passes a file that names none", () => {
    expect(readClaudeCodeVersion(at(".claude"))).toBeNull();
    mkdirSync(at(".claude/projects/-w"), { recursive: true });
    expect(readClaudeCodeVersion(at(".claude"))).toBeNull();
    session(".claude", "none", ['{"type":"summary","summary":"x"}', "not json", '{"version":"nightly"}']);
    expect(readClaudeCodeVersion(at(".claude"))).toBeNull();
    session(".claude", "a", sessionLines("2.1.77"));
    session(".claude", "later", ['{"type":"summary","summary":"x"}']);
    expect(readClaudeCodeVersion(at(".claude"))).toBe("2.1.77");
  });

  it("passes a link to itself and a folder that may not be entered", () => {
    session(".claude", "a", sessionLines("2.1.77"));
    symlinkSync("loop.jsonl", at(".claude/projects/-w/loop.jsonl"));
    write(".claude/projects/locked/b.jsonl", "");
    chmodSync(at(".claude/projects/locked"), 0o444);
    try {
      expect(readClaudeCodeVersion(at(".claude"))).toBe("2.1.77");
    } finally {
      chmodSync(at(".claude/projects/locked"), 0o755);
    }
  });

  it("reads the end of a session file of 50 MB, also behind a long last line", () => {
    const path = session(".claude", "big", []);
    const file = openSync(path, "r+");
    ftruncateSync(file, 50 * 1024 * 1024);
    const tail = `\n${sessionLines("2.1.77").join("\n")}\n{"type":"user","message":"${"x".repeat(200_000)}"}\n`;
    writeSync(file, tail, 50 * 1024 * 1024 - tail.length);
    closeSync(file);
    const before = process.memoryUsage().arrayBuffers;
    expect(readClaudeCodeVersion(at(".claude"))).toBe("2.1.77");
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(16 * 1024 * 1024);
  });
});

describe("setup for a Claude Code that does not know every hook event", () => {
  it.each([
    ["2.1.78", []],
    ["2.1.77", ["StopFailure"]],
    ["2.0.56", ["StopFailure"]],
    ["2.0.55", ["PostToolUseFailure", "StopFailure"]],
    ["1.0.84", ["PostToolUseFailure", "SessionEnd", "StopFailure"]],
    ["1.0.61", ["SessionStart", "PostToolUseFailure", "SessionEnd", "StopFailure"]],
  ])("binds for %s all but %j", async (version, leftOut) => {
    session(".claude", "a", sessionLines(version));
    const { code, out } = await seorak("setup", "--no-service");
    expect(code).toBe(0);
    const bound = Object.keys(hooksOf(".claude"));
    expect(bound).toHaveLength(8 - leftOut.length);
    for (const event of leftOut) expect(bound).not.toContain(event);
    if (leftOut.length === 0) {
      expect(out).not.toContain("does not know");
    } else {
      expect(out).toContain(`Claude Code ${version} does not know`);
      expect(out).toContain(leftOut.join(", "));
      expect(out).toMatch(/Update Claude Code, send it one prompt, then run `.*setup` again/);
      expect(out).toContain(`✓ hooks: ${bound.length}/${bound.length} bound`);
    }
  });

  it("takes out what an earlier setup bound, leaves the rest alone, and binds it again after an update", async () => {
    const own = { hooks: [{ type: "command", command: "say done" }] };
    write(".claude/settings.json", JSON.stringify({ permissions: { deny: ["Bash(rm:*)"] }, hooks: { Stop: [own] } }));
    await seorak("setup", "--no-service");
    expect(hooksOf(".claude")).toHaveProperty("StopFailure");

    session(".claude", "a", sessionLines("2.1.77"));
    const failing = await seorak("status");
    expect(failing.code).toBe(1);
    expect(failing.out).toMatch(/✘ hooks: .*Claude Code 2\.1\.77 ignores all of .*settings\.json.*StopFailure.*Run `.*setup`/);
    expect(inspectProfileHooks("claude-code", at(".claude"))).toEqual({
      hookStatus: "missing", hooksBound: 0, hooksExpected: 7,
    });

    const { out } = await seorak("setup", "--no-service");
    expect(out).toContain("does not know the hook event StopFailure");
    expect(out).not.toContain("no longer needed");
    expect(hooksOf(".claude")).not.toHaveProperty("StopFailure");
    expect((hooksOf(".claude").Stop as unknown[])[0]).toEqual(own);
    expect((await seorak("status")).out).toContain("✓ hooks: 7/7 bound");

    session(".claude", "b", sessionLines("2.1.78"));
    expect((await seorak("status")).out).toContain("7/8 bound (missing StopFailure)");
    await seorak("setup", "--no-service");
    expect(hooksOf(".claude")).toHaveProperty("StopFailure");
  });

  it("reads each connected profile by itself, on every path that binds hooks", async () => {
    session(".claude", "a", sessionLines("2.1.78"));
    session(".claude-work", "a", sessionLines("2.1.77"));
    const added = await seorak("accounts", "add", "work", "--dir", at(".claude-work"));
    expect(added.out).toContain("Claude Code 2.1.77 does not know the hook event StopFailure");
    expect(added.out).toContain("hooks: 7/7 (bound)");
    expect(hooksOf(".claude-work")).not.toHaveProperty("StopFailure");

    const { out } = await seorak("setup", "--no-service");
    expect(out).toContain(`Claude Code 2.1.77 does not know the hook event StopFailure`);
    expect(hooksOf(".claude")).toHaveProperty("StopFailure");
    expect(hooksOf(".claude-work")).not.toHaveProperty("StopFailure");

    // An update, a repair, and then the older version again.
    session(".claude-work", "b", sessionLines("2.1.78"));
    const { accountRef } = readAccountProfiles().find(({ label }) => label === "work")!;
    expect(updateAccountProfile({ accountRef, repairHooks: true }).hooksBound).toBe(8);
    session(".claude-work", "c", sessionLines("2.1.77"));
    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).toMatch(/✘ account "work": Claude Code 2\.1\.77 ignores all of/);
    const all = await seorak("accounts", "connect-all");
    expect(all.out).toContain("Claude Code 2.1.77 does not know the hook event StopFailure");
    expect(hooksOf(".claude-work")).not.toHaveProperty("StopFailure");
  });

  it("says so for profiles that connect-all and discover --connect-all connect", async () => {
    for (const [name, words] of [
      [".claude-one", ["accounts", "connect-all"]],
      [".claude-two", ["accounts", "discover", "--connect-all"]],
      [".claude-three", ["setup", "--no-service", "--connect-accounts"]],
    ] as const) {
      write(`${name}/settings.json`, "{}");
      session(name, "a", sessionLines("2.1.77"));
      const { out } = await seorak(...words);
      expect(out).toContain(`does not know the hook event StopFailure`);
      expect(out).toContain(at(`${name}/settings.json`));
      expect(hooksOf(name)).not.toHaveProperty("StopFailure");
      expect(hooksOf(name)).toHaveProperty("Stop");
      rmSync(at(name), { recursive: true });
    }
  });

  it("refuses a linked settings file that holds an event it has to take out", async () => {
    await seorak("setup", "--no-service");
    const text = readFileSync(at(".claude/settings.json"), "utf8");
    write("dotfiles/settings.json", text);
    rmSync(at(".claude/settings.json"));
    mkdirSync(dirname(at(".claude/settings.json")), { recursive: true });
    symlinkSync(at("dotfiles/settings.json"), at(".claude/settings.json"));
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    session(".claude", "a", sessionLines("2.1.77"));
    const { code, err } = await seorak("setup", "--no-service");
    expect(code).toBe(1);
    expect(err).toContain("StopFailure");
    expect(readFileSync(at("dotfiles/settings.json"), "utf8")).toBe(text);
  });

  it.each([
    ["an entry of the owner", [{ hooks: [{ type: "command", command: "say failed" }] }]],
    ["an empty list", []],
  ])("fails, and keeps it, when %s names the event", async (_, list) => {
    const text = JSON.stringify({ hooks: { StopFailure: list } });
    write(".claude/settings.json", text);
    write(".claude-work/settings.json", text);
    for (const profile of [".claude", ".claude-work"]) session(profile, "a", sessionLines("2.1.77"));
    const setup = await seorak("setup", "--no-service");
    expect(setup.code).toBe(1);
    expect(setup.err).toMatch(/✘ Claude Code 2\.1\.77 ignores all of .*That entry is not Seorak's: take StopFailure out/);
    expect(setup.out).not.toContain("✓ hooks: 7/7");
    expect(hooksOf(".claude").StopFailure).toEqual(list);
    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).toMatch(/✘ hooks: .*take StopFailure out of the file.*prompt\.$/m);
    const added = await seorak("accounts", "add", "work", "--dir", at(".claude-work"));
    expect(added.code).toBe(1);
    expect(added.err).toContain("not Seorak's");
    expect((await seorak("accounts", "remove", "work")).out).toContain("Its hooks are still in");
  });

  it("takes out another Seorak script that a person moved to the event", async () => {
    await seorak("setup", "--no-service");
    const settings = JSON.parse(readFileSync(at(".claude/settings.json"), "utf8"));
    settings.hooks.StopFailure = settings.hooks.Notification;
    write(".claude/settings.json", JSON.stringify(settings));
    session(".claude", "a", sessionLines("2.1.77"));
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    expect(hooksOf(".claude")).not.toHaveProperty("StopFailure");
    expect((await seorak("status")).out).toContain("✓ hooks: 7/7 bound");
  });

  it.each([["2.1.77", "2.1.78"], ["2.1.78", "2.1.77"]])(
    "binds in a file that %s reads, and %s through a link, what both know",
    async (own, linked) => {
      session(".claude", "a", sessionLines(own));
      session(".claude-work", "a", sessionLines(linked));
      write(".claude/settings.json", "{}");
      symlinkSync(at(".claude/settings.json"), at(".claude-work/settings.json"));
      await seorak("setup", "--no-service");
      await seorak("accounts", "add", "work", "--dir", at(".claude-work"));
      for (let run = 0; run < 2; run++) {
        const { code, err } = await seorak("setup", "--no-service");
        expect(err).toBe("");
        expect(code).toBe(0);
        expect(hooksOf(".claude")).not.toHaveProperty("StopFailure");
        expect((await seorak("status")).out).not.toMatch(/✘ (hooks|account)/);
      }
    },
  );

  it("counts a linked profile that is not connected, before and after it is", async () => {
    session(".claude", "a", sessionLines("2.1.78"));
    write(".claude/settings.json", "{}");
    await seorak("setup", "--no-service");
    expect(hooksOf(".claude")).toHaveProperty("StopFailure");
    session(".claude-work", "a", sessionLines("2.1.77"));
    symlinkSync(at(".claude/settings.json"), at(".claude-work/settings.json"));
    expect((await seorak("status")).code).toBe(1);
    const added = await seorak("accounts", "add", "work", "--dir", at(".claude-work"));
    expect(added.code).toBe(1);
    expect(added.err).toMatch(/Run `.*setup` to take it out of .*settings\.json/);
    const setup = await seorak("setup", "--no-service", "--connect-accounts");
    expect(setup.out).toContain("✓ hooks: 7/7 bound");
    expect(setup.code).toBe(0);
    await seorak("accounts", "remove", "work");
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    expect(hooksOf(".claude")).not.toHaveProperty("StopFailure");
  });

  it("is remembered for a minute by the accounts snapshot, and read again once setup wrote", async () => {
    session(".claude-work", "a", sessionLines("2.1.78"));
    await seorak("accounts", "add", "work", "--dir", at(".claude-work"));
    const start = Date.now();
    const hooksAfter = (ms: number) => {
      const { accounts } = buildLocalAccountsSnapshot({ now: new Date(start + ms) });
      const { hooksBound, hooksExpected } = accounts.find(({ label }) => label === "work")!;
      return `${hooksBound}/${hooksExpected}`;
    };
    expect(hooksAfter(0)).toBe("8/8");
    session(".claude-work", "b", sessionLines("2.1.77"));
    expect(hooksAfter(59_000)).toBe("8/8");
    expect(hooksAfter(61_000)).toBe("0/7");
    await seorak("setup", "--no-service");
    expect(hooksAfter(62_000)).toBe("7/7");
    session(".claude-work", "c", sessionLines("2.1.78"));
    expect(hooksAfter(63_000)).toBe("7/7");
    await seorak("setup", "--no-service");
    expect(hooksAfter(64_000)).toBe("8/8");
  });

  it("asks the home folder about a file that SEORAK_SETTINGS names elsewhere", async () => {
    session(".claude", "a", sessionLines("2.1.77"));
    vi.stubEnv("SEORAK_SETTINGS", at("dot/settings.json"));
    expect((await seorak("setup", "--no-service")).out).toContain("does not know the hook event StopFailure");
    expect(hooksOf("dot")).not.toHaveProperty("StopFailure");
    expect((await seorak("status")).out).toContain("✓ hooks: 7/7 bound");
  });
});
