/**
 * Which commands may upgrade or create the local history.
 *
 * The hooks of an installed release refuse a history of a later version, so one
 * `npx seorak@<newer> scoreboard` beside it would end its capture. Only setup,
 * the daemon and the hooks of the newer version may change the file's version.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_HISTORY_SCHEMA_VERSION } from "../src/local-store.ts";
import { localHistoryState, openLocalHistory } from "../src/local-store/schema.ts";
import { acquireDaemonLease, resolveCollectorLifecyclePaths } from "../src/collector-lifecycle.ts";
import * as launchd from "../src/launchd.ts";
import * as schema from "../src/local-store/schema.ts";
import { commandFor, defaultBinDir } from "../src/install.ts";
import { collectorVersion } from "../src/package-layout.ts";
import { isEarlierVersion } from "../src/other-install.ts";
import { collectorRuntimeLayout } from "../src/runtime-install.ts";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "absent" }),
  launchdServiceLoaded: () => false,
  stopLaunchdService: () => ({ stopped: true, attempted: false }),
}));
const runDaemon = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../src/daemon.ts", () => ({ runDaemon }));

const { at, write, seorak } = useCliHome();
const HISTORY = ".seorak/history.sqlite";

function useOldHistory(): void {
  mkdirSync(at(".seorak"));
  const database = new DatabaseSync(at(HISTORY));
  database.exec(readFileSync(new URL("./fixtures/history-schema/v8.sql", import.meta.url), "utf8"));
  database.close();
  expect(historyVersion()).toBe(8);
}

function historyVersion(): number {
  const database = new DatabaseSync(at(HISTORY));
  const row = database.prepare("PRAGMA user_version").get() as { user_version: number };
  database.close();
  return row.user_version;
}

/** Bind the hooks of another install, whose files exist. */
function bindOtherInstall(): string {
  const script = at("old/lib/seorak/dist/hook-session-start.mjs");
  write("old/lib/seorak/dist/hook-session-start.mjs", "");
  const marker = `--seorak-hook-path=${Buffer.from(`file://${script}`).toString("base64url")}`;
  const command = `'${process.execPath}' '${script}' ${marker}`;
  write(
    ".claude/settings.json",
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] } }),
  );
  return script;
}

const READERS = [
  [],
  ["accounts", "list"],
  ["accounts", "connect-all"],
  ["ask", "what ran today"],
  ["capacity"],
  ["chat"],
  ["emit"],
  ["fleet"],
  ["local", "report"],
  ["local", "sessions"],
  ["local", "export"],
  ["local", "dashboard"],
  ["mcp"],
  ["mcp", "setup", "--rotate"],
  ["preflight"],
  ["reclaim"],
  ["reclaim", "plan"],
  ["scoreboard"],
  ["verify"],
];
const OTHERS = [["status"], ["open", "--print"], ["mcp", "status"], ["reclaim", "log"], ["reclaim", "doctor"]];

describe("a history from an older release", () => {
  it.each(READERS)("is refused and left as it is by `seorak %s %s`", async (...args) => {
    useOldHistory();
    const before = readFileSync(at(HISTORY));
    const { code, err } = await seorak(...args.filter((arg) => arg !== undefined));
    expect(code).toBe(1);
    expect(err).toMatch(/this history is from an older seorak, and only setup upgrades it\. Run `.*setup` first/);
    expect(readFileSync(at(HISTORY)).equals(before)).toBe(true);
    expect(existsSync(at(".claude"))).toBe(false);
  });

  it.each([["fleet"], ["verify"], ["local", "report"], ["accounts", "list"]])(
    "is refused as JSON by `seorak %s %s` with --json",
    async (...args) => {
      useOldHistory();
      const { code, out, err } = await seorak(...args.filter((arg) => arg !== undefined), "--json");
      expect(code).toBe(1);
      expect(err).toBe("");
      expect(JSON.parse(out)).toEqual({
        error: "setup_required",
        message: expect.stringContaining("only setup upgrades it"),
      });
      expect(historyVersion()).toBe(8);
    },
  );

  it.each(["linked", "broken"])("is not created beside another install whose settings are %s", async (how) => {
    mkdirSync(at(".seorak"));
    bindOtherInstall();
    const settings = readFileSync(at(".claude/settings.json"), "utf8");
    if (how === "broken") write(".claude/settings.json", `${settings} oops`);
    else {
      renameSync(at(".claude/settings.json"), at("mine.json"));
      symlinkSync(at("mine.json"), at(".claude/settings.json"));
    }
    expect((await seorak("fleet")).code).toBe(1);
    expect(existsSync(at(HISTORY))).toBe(false);
  });

  it.each(OTHERS)("is left as it is by `seorak %s %s`", async (...args) => {
    useOldHistory();
    await seorak(...args.filter((arg) => arg !== undefined));
    expect(historyVersion()).toBe(8);
  });

  it("is not replaced under another install while it cannot be read", async () => {
    useOldHistory();
    bindOtherInstall();
    const settings = readFileSync(at(".claude/settings.json"), "utf8");
    const holder = new DatabaseSync(at(HISTORY));
    holder.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
    try {
      for (const command of [["accounts", "connect-all"], ["start", "--foreground"]]) {
        const { code, err } = await seorak(...command);
        expect(code).toBe(1);
        expect(err).toContain("its history cannot be read now");
      }
    } finally {
      holder.close();
    }
    expect(runDaemon).not.toHaveBeenCalled();
    expect(readFileSync(at(".claude/settings.json"), "utf8")).toBe(settings);
  });

  it("ends a command that finds it only midway in one sentence", async () => {
    useOldHistory();
    const state = vi.spyOn(schema, "localHistoryState").mockReturnValue("unknown");
    const { code, err } = await seorak("local", "sessions");
    state.mockRestore();
    expect(code).toBe(1);
    expect(err).toMatch(/^✘ the local history is still at version 8, and only `seorak setup` upgrades it/);
  });

  it("is upgraded by setup with a word about hooks it could not change", async () => {
    useOldHistory();
    bindOtherInstall();
    write(".gemini/settings.json", "{ broken");
    const { code, err } = await seorak("setup", "--no-service");
    expect(code).toBe(1);
    expect(err).toContain("hooks of one in a file named above record nothing until setup can change that file");
  });

  it("is upgraded by setup with a word about a profile that is not connected", async () => {
    useOldHistory();
    bindOtherInstall();
    write(".claude-work/settings.json", readFileSync(at(".claude/settings.json"), "utf8"));
    const { code, err } = await seorak("setup", "--no-service");
    expect(code).toBe(0);
    expect(err).toContain(`${at(".claude-work/settings.json")} runs the hooks of another Seorak install`);
    expect((await seorak("accounts", "connect-all")).code).toBe(0);
    expect((await seorak("setup", "--no-service")).err).not.toContain("another Seorak install");
  });

  describe("beside a profile that no account names", () => {
    const OLD = ".seorak/runtime/0.2.0/node_modules/seorak/dist";
    /** Settings with an entry of Seorak's for each script, between things of the owner. */
    function profileOf(binDir: string, events: Record<string, string>): string {
      const hooks = Object.entries(events).map(
        ([event, script]) =>
          `    "${event}":[ {"matcher":"x", "hooks":[{"type":"command","command":"say hi"},\n` +
          `\t{ "type":"command", "command":${JSON.stringify(commandFor(script, binDir, process.platform))} }]}]`,
      );
      return `{ "model" : "own",  "n": 1.0e3,\n  "hooks": {\n${hooks.join(",\n")} } }\n\n`;
    }
    const events = { Stop: "hook-turn-end.mjs", SessionStart: "hook-session-start.mjs" };

    it.each([
      OLD,
      ".seorak/runtime/0.2.0_2/node_modules/seorak/dist", // beside a copy that was cut off
    ])("renews in it the entries that ran an older copy of its own in %s, and changes no other byte", async (old) => {
      useOldHistory();
      write(".claude-work/settings.json", profileOf(at(old), events));
      const { code, out, err } = await seorak("setup", "--no-service");
      expect(code).toBe(0);
      expect(out).toContain(`Claude Code hooks renewed in ${at(".claude-work/settings.json")} (Stop, SessionStart)`);
      expect(err).not.toContain("another Seorak install");
      expect(readFileSync(at(".claude-work/settings.json"), "utf8")).toBe(profileOf(defaultBinDir(), events));
      const again = await seorak("setup", "--no-service");
      expect(again.out).not.toContain("renewed");
    });

    it.each([
      ["another checkout", "code/seorak/packages/collector/dist"],
      ["a later version", ".seorak/runtime/99.0.0/node_modules/seorak/dist"],
      ["a folder that is no version", ".seorak/runtime/0.2.0_mine/node_modules/seorak/dist"],
      ["the state folder of another setup", "else/runtime/0.2.0/node_modules/seorak/dist"],
    ])("names it, and changes nothing, when its hooks run %s", async (_, folder) => {
      useOldHistory();
      for (const script of Object.values(events)) write(`${folder}/${script}`, "");
      const text = profileOf(at(folder), events);
      write(".claude-work/settings.json", text);
      const { code, err } = await seorak("setup", "--no-service");
      expect(code).toBe(0);
      expect(err).toContain(`${at(".claude-work/settings.json")} runs the hooks of another Seorak install`);
      expect(readFileSync(at(".claude-work/settings.json"), "utf8")).toBe(text);
      expect((await seorak("accounts", "connect-all")).code).toBe(0);
      expect((await seorak("setup", "--no-service")).err).not.toContain("another Seorak install");
    });

    it("tells an earlier version from a later one, also before a release", () => {
      const versions = ["0.3.0", "0.4.0-rc.1", "0.4.0-rc.2", "0.4.0-rc.10", "0.4.0", "0.10.0"];
      for (const [i, a] of versions.entries()) {
        for (const [j, b] of versions.entries()) expect(isEarlierVersion(a, b), `${a} ${b}`).toBe(i < j);
      }
      expect(isEarlierVersion("0.3.0.bak", "0.4.0")).toBe(false);
    });

    it("leaves one with two entries that would become the same to connect-all, which keeps one", async () => {
      const text = JSON.stringify({
        hooks: {
          Stop: ["0.1.0", "0.2.0"].map((version) => ({
            hooks: [{ type: "command", command: commandFor("hook-turn-end.mjs", at(OLD.replace("0.2.0", version))) }],
          })),
        },
      });
      write(".claude-work/settings.json", text);
      const { err } = await seorak("setup", "--no-service");
      expect(readFileSync(at(".claude-work/settings.json"), "utf8")).toBe(text);
      expect(err).toMatch(/\.claude-work.settings\.json runs .*accounts connect-all/);
    });

    it("says that Claude Code ignores the file it renewed, when it does", async () => {
      write(".claude-work/settings.json", profileOf(at(OLD), { StopFailure: "hook-turn-end.mjs" }));
      write(".claude-work/projects/p/a.jsonl", '{"type":"user","version":"2.1.77"}\n');
      const { out, err } = await seorak("setup", "--no-service");
      expect(out).toContain("Claude Code hooks renewed in");
      expect(err).toMatch(/⚠ Claude Code 2\.1\.77 ignores all of .*StopFailure\. `.* accounts connect-all` repairs it\./);
    });

    it("does not tell to take out hooks that write to another state folder", async () => {
      for (const script of Object.values(events)) write(`${OLD}/${script}`, "");
      write(".claude-work/settings.json", profileOf(at(OLD), events));
      vi.stubEnv("SEORAK_DIR", at("trial"));
      vi.stubEnv("SEORAK_SETTINGS", at("trial.json"));
      const { err } = await seorak("setup", "--no-service");
      expect(err).toContain(`If they write to ${at("trial")} too,`);
      expect(err).toContain("If not, leave them as they are.");
    });

    it("names a linked file and settings.local.json, which connect-all does not change", async () => {
      useOldHistory();
      for (const script of Object.values(events)) write(`${OLD}/${script}`, "");
      const text = profileOf(at(OLD), events);
      write("dot/settings.json", text);
      mkdirSync(at(".claude-work"));
      symlinkSync(at("dot/settings.json"), at(".claude-work/settings.json"));
      write(".claude/settings.local.json", text);
      const { err } = await seorak("setup", "--no-service");
      expect(err).toContain(`${at(".claude-work/settings.json")} runs the hooks`);
      expect(err).toMatch(/\.claude-work.settings\.json runs .*It is a symbolic link, so setup cannot change it\. Take those hooks out of it yourself\./);
      expect(err).toMatch(/settings\.local\.json runs the hooks of another Seorak install\. Setup bound this one beside it, so take those out of the file\./);
      expect(err).not.toContain("connect-all");
      expect(readFileSync(at("dot/settings.json"), "utf8")).toBe(text);
      expect(readFileSync(at(".claude/settings.local.json"), "utf8")).toBe(text);
    });
  });

  it("is upgraded by setup, and read after it", async () => {
    useOldHistory();
    const setup = await seorak("setup", "--no-service");
    expect(setup.code).toBe(0);
    expect(setup.out).toContain("✓ local history upgraded for this version. An older Seorak can no longer read or add to it");
    expect(historyVersion()).toBe(LOCAL_HISTORY_SCHEMA_VERSION);
    expect((await seorak("local", "sessions")).code).toBe(0);
    expect((await seorak("setup", "--no-service")).out).not.toContain("local history upgraded");
  });

  it("names a daemon that still runs, also when a hook upgraded it before setup", async () => {
    expect((await seorak("setup", "--no-service")).out).not.toContain("a daemon started before");
    const release = acquireDaemonLease(resolveCollectorLifecyclePaths(at(".seorak")));
    try {
      expect((await seorak("setup", "--no-service")).out).toContain("a daemon started before is still running. If an older Seorak started it, stop it");
    } finally {
      release();
    }
  });

  it("is upgraded by a hook of this version, also after a command that may not", async () => {
    useOldHistory();
    await seorak("local", "sessions");
    openLocalHistory(at(".seorak")).close();
    expect(historyVersion()).toBe(LOCAL_HISTORY_SCHEMA_VERSION);
  });

  it("is refused to a foreground daemon while the hooks of another install are bound", async () => {
    useOldHistory();
    const script = bindOtherInstall();
    const refused = await seorak("start", "--foreground");
    expect(refused.code).toBe(1);
    expect(runDaemon).not.toHaveBeenCalled();
    write(".claude/settings.json", "{}");
    expect(existsSync(script)).toBe(true);
    expect((await seorak("start", "--foreground")).code).toBe(0);
    expect(runDaemon).toHaveBeenCalledOnce();
  });
});

describe("a home folder without a history", () => {
  it.each(READERS)("gets none from `seorak %s %s` beside another install", async (...args) => {
    const script = bindOtherInstall();
    const { code, err } = await seorak(...args.filter((arg) => arg !== undefined));
    expect(code).toBe(1);
    expect(err).toContain(`another seorak install captures on this machine (${script})`);
    expect(existsSync(at(HISTORY))).toBe(false);
  });

  it.each([
    [".claude/settings.local.json", undefined],
    [".claude-work/settings.json", undefined],
    [".claude/settings.json", "elsewhere.json"],
  ])("gets none while another install is bound in %s", async (file, setting) => {
    bindOtherInstall();
    const bound = readFileSync(at(".claude/settings.json"), "utf8");
    write(".claude/settings.json", "{}");
    write(file, bound);
    if (setting !== undefined) vi.stubEnv("SEORAK_SETTINGS", at(setting));
    expect((await seorak("fleet")).code).toBe(1);
    expect(existsSync(at(HISTORY))).toBe(false);
  });

  it("gets none beside the background service of another install, and one when its program is gone", async () => {
    const daemon = at("old/daemon.mjs");
    write("old/daemon.mjs", "");
    const service = vi.spyOn(launchd, "servicedDaemonProgram").mockReturnValue(daemon);
    expect((await seorak("fleet")).err).toContain(`another seorak install captures on this machine (${daemon})`);
    expect(existsSync(at(HISTORY))).toBe(false);
    rmSync(daemon);
    expect((await seorak("local", "sessions")).code).toBe(0);
    service.mockRestore();
  });

  it("gets none beside the copy that npx staged, also when it has the version of this checkout", async () => {
    const { binDir } = collectorRuntimeLayout(at(".seorak"), collectorVersion());
    const script = join(binDir, "hook-session-start.mjs");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(script, "");
    write(
      ".claude/settings.json",
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: commandFor("hook-session-start.mjs", binDir) }] }] } }),
    );
    expect((await seorak("fleet")).err).toContain(script);
    expect(existsSync(at(HISTORY))).toBe(false);
  });

  it("is not said of the other install when SEORAK_DIR names a folder of its own", async () => {
    bindOtherInstall();
    vi.stubEnv("SEORAK_DIR", at("trial"));
    const { code, err } = await seorak("fleet");
    expect(code).toBe(1);
    expect(err).toContain(`${at("trial")} (SEORAK_DIR) has no history yet`);
    expect(err).toContain("setup would bind the hooks in your home folder to this version");
    expect(existsSync(at("trial"))).toBe(false);
  });

  it("is read as an empty one when no other install is bound", async () => {
    expect(localHistoryState(at(".seorak"))).toBe("absent");
    expect((await seorak("local", "sessions")).code).toBe(0);
    await seorak("setup", "--no-service");
    expect((await seorak("local", "sessions")).code).toBe(0);
  });
});
