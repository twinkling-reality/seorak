/**
 * install-repair.test.ts: the moved-checkout self-heal: seorakHookPaths (the
 * status check's stale-binding detector) and how mergeHooks repairs. The
 * footgun: hook bindings match by bin FILENAME, so after a repo move the stale
 * absolute path reads as "already installed" forever while Claude Code fires
 * hooks into ENOENT. A binding that is not the one setup would write now is
 * brought up to date where it stands and reported as `repaired`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EVENT_BINS,
  SEORAK_EVENTS,
  commandFor,
  installHooks,
  mergeHooks,
  renewHooksIn,
  seorakCommandPath,
  seorakHookPaths,
} from "../src/install.ts";

const REAL_BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "bin");
const OLD_DIR = "/moved/away/checkout/packages/collector/bin";

/** Loaded first in a child process: it dies before the first write to settings.json. */
const KILLED_BEFORE_THE_WRITE = `data:text/javascript,${encodeURIComponent(`
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const { openSync, writeFileSync } = fs;
  let settings;
  fs.openSync = (path, flags, ...rest) => {
    const fd = openSync(path, flags, ...rest);
    if (String(path).endsWith("settings.json") && (flags & 3) !== 0) settings = fd;
    return fd;
  };
  fs.writeFileSync = (file, ...rest) => {
    if (file === settings) process.kill(process.pid, "SIGKILL");
    return writeFileSync(file, ...rest);
  };
  syncBuiltinESMExports();
`)}`;

/** A settings object with every Seorak event bound against `binDir`. */
function boundSettings(binDir: string): Record<string, unknown> {
  return mergeHooks({}, binDir).settings;
}

describe("seorakCommandPath", () => {
  it("extracts the script path token from the runner command", () => {
    expect(seorakCommandPath(`node ${OLD_DIR}/hook-tool-use.mjs`, "hook-tool-use.mjs")).toBe(
      `${OLD_DIR}/hook-tool-use.mjs`,
    );
  });
  it("returns null when the command does not carry the bin file", () => {
    expect(seorakCommandPath("node /elsewhere/other.mjs", "hook-tool-use.mjs")).toBeNull();
  });
});

describe("seorakHookPaths", () => {
  it("lists one path per Seorak binding, keyed by event", () => {
    const paths = seorakHookPaths(boundSettings(OLD_DIR));
    expect(paths).toHaveLength(SEORAK_EVENTS.length);
    for (const { event, path } of paths) {
      expect(path).toBe(join(OLD_DIR, EVENT_BINS[event]!));
    }
  });
  it("ignores non-Seorak hooks and empty settings", () => {
    expect(seorakHookPaths({})).toEqual([]);
    expect(
      seorakHookPaths({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }),
    ).toEqual([]);
  });
});

describe("mergeHooks: repair of bindings to another install", () => {
  it("re-points a binding from another dir", () => {
    const { added, skipped, repaired } = mergeHooks(boundSettings(OLD_DIR), REAL_BIN_DIR);
    expect(added).toEqual([]);
    expect(skipped).toEqual([]);
    expect(repaired).toHaveLength(SEORAK_EVENTS.length);
  });

  it("is idempotent — re-merging the SAME bin dir changes nothing", () => {
    const { added, skipped, repaired } = mergeHooks(
      boundSettings(REAL_BIN_DIR),
      REAL_BIN_DIR,
    );
    expect(added).toEqual([]);
    expect(repaired).toEqual([]);
    expect(skipped).toHaveLength(SEORAK_EVENTS.length);
  });

  it("re-points every fully-stale binding and reports it as repaired", () => {
    const { settings, added, skipped, repaired } = mergeHooks(
      boundSettings(OLD_DIR),
      REAL_BIN_DIR,
    );
    expect(added).toEqual([]);
    expect(skipped).toEqual([]);
    expect(repaired).toHaveLength(SEORAK_EVENTS.length);
    for (const { path } of seorakHookPaths(settings)) {
      expect(path.startsWith(REAL_BIN_DIR)).toBe(true);
    }
  });

  // The upgrade case, and the reason "the script exists" stopped being enough:
  // nothing prunes ~/.seorak/runtime/<old version>/, so after an upgrade the
  // previous build's hook scripts are all still on disk. Presence alone skipped
  // every event, leaving hooks on the old build while the LaunchAgent — rewritten
  // unconditionally — ran the new one. `seorak status` still said all were bound.
  it("re-points a binding whose script exists but belongs to another install", () => {
    const previousRuntime = "/Users/dev/.seorak/runtime/0.1.2/node_modules/seorak/dist";
    const currentRuntime = "/Users/dev/.seorak/runtime/0.1.3/node_modules/seorak/dist";
    const { skipped, repaired, settings } = mergeHooks(
      boundSettings(previousRuntime),
      currentRuntime,
    );
    expect(skipped).toEqual([]);
    expect(repaired).toHaveLength(SEORAK_EVENTS.length);
    for (const { path } of seorakHookPaths(settings)) {
      expect(path.startsWith(currentRuntime)).toBe(true);
    }
  });

  it("preserves non-Seorak hooks on a repaired event", () => {
    const settings = boundSettings(OLD_DIR);
    const hooks = settings.hooks as Record<string, unknown[]>;
    hooks.SessionStart = [...hooks.SessionStart!, { hooks: [{ type: "command", command: "echo mine" }] }];
    const result = mergeHooks(settings, REAL_BIN_DIR);
    expect(result.repaired).toContain("SessionStart");
    const kept = JSON.stringify(result.settings);
    expect(kept).toContain("echo mine");
  });
});

describe("installHooks — end-to-end repair on disk", () => {
  let dir: string;
  let settingsPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seorak-install-repair-"));
    settingsPath = join(dir, "settings.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("rewrites a moved-checkout settings file and reports repaired events", () => {
    const before = JSON.stringify({ ...boundSettings(OLD_DIR), model: "mine" }, null, 2);
    writeFileSync(settingsPath, before, "utf8");
    const result = installHooks({ settingsPath, binDir: REAL_BIN_DIR });
    expect(result.repaired).toHaveLength(SEORAK_EVENTS.length);
    expect(result.added).toEqual([]);
    expect(result.backedUp).toBe(true);
    expect(readFileSync(`${settingsPath}.bak`, "utf8")).toBe(before);
    const written = JSON.parse(readFileSync(settingsPath, "utf8"));
    for (const { path } of seorakHookPaths(written)) {
      expect(path.startsWith(REAL_BIN_DIR)).toBe(true);
    }
  });

  it("keeps no backup of a file that holds Seorak's hooks alone, which uninstall would leave", () => {
    writeFileSync(settingsPath, JSON.stringify(boundSettings(OLD_DIR), null, 2), "utf8");
    const result = installHooks({ settingsPath, binDir: REAL_BIN_DIR });
    expect(result.repaired).toHaveLength(SEORAK_EVENTS.length);
    expect(result.backedUp).toBe(false);
    expect(existsSync(`${settingsPath}.bak`)).toBe(false);
  });

  it("stays a no-op (no .bak churn) when bindings already point at a live checkout", () => {
    writeFileSync(settingsPath, JSON.stringify(boundSettings(REAL_BIN_DIR), null, 2), "utf8");
    const result = installHooks({ settingsPath, binDir: REAL_BIN_DIR });
    expect(result.added).toEqual([]);
    expect(result.repaired).toEqual([]);
    expect(result.backedUp).toBe(false);
  });

  // Claude Code drops a file that is not JSON, the user's permission rules with it.
  it("leaves the whole old file when setup is killed before it writes the new text", () => {
    const before = JSON.stringify({ permissions: { deny: ["Read(./.env)"] } });
    writeFileSync(settingsPath, before, "utf8");
    const killed = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--import", KILLED_BEFORE_THE_WRITE, "--input-type=module", "-e", `
        import { installHooks } from ${JSON.stringify(join(REAL_BIN_DIR, "../src/install.ts"))};
        installHooks({ settingsPath: ${JSON.stringify(settingsPath)}, binDir: ${JSON.stringify(REAL_BIN_DIR)} });
      `],
      { encoding: "utf8" },
    );
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
    expect(readFileSync(settingsPath, "utf8")).toBe(before);
  });

  it("leaves the whole old file when an uninstall is killed before it writes the shorter text", () => {
    writeFileSync(settingsPath, JSON.stringify({ permissions: { deny: ["Read(./.env)"] } }), "utf8");
    installHooks({ settingsPath, binDir: REAL_BIN_DIR });
    const before = readFileSync(settingsPath, "utf8");
    const killed = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--import", KILLED_BEFORE_THE_WRITE, "--input-type=module", "-e", `
        import { removeHooks } from ${JSON.stringify(join(REAL_BIN_DIR, "../src/install.ts"))};
        removeHooks({ settingsPath: ${JSON.stringify(settingsPath)} });
      `],
      { encoding: "utf8" },
    );
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
    expect(readFileSync(settingsPath, "utf8")).toBe(before);
  });

  it.each(["installHooks", "removeHooks"])("cuts nothing off a text that the agent wrote right after %s did", (change) => {
    writeFileSync(settingsPath, JSON.stringify({ permissions: { deny: ["Read(./.env)"] } }), "utf8");
    if (change === "removeHooks") installHooks({ settingsPath, binDir: REAL_BIN_DIR });
    const own = JSON.stringify({ model: "mine" });
    const beside = `data:text/javascript,${encodeURIComponent(`
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { writeFileSync } = fs;
      fs.writeFileSync = (file, ...rest) => {
        writeFileSync(file, ...rest);
        if (typeof file === "number") writeFileSync(${JSON.stringify(settingsPath)}, ${JSON.stringify(own)});
      };
      syncBuiltinESMExports();
    `)}`;
    spawnSync(process.execPath, ["--experimental-strip-types", "--import", beside, "--input-type=module", "-e", `
      import { ${change} } from ${JSON.stringify(join(REAL_BIN_DIR, "../src/install.ts"))};
      ${change}({ settingsPath: ${JSON.stringify(settingsPath)}, binDir: ${JSON.stringify(REAL_BIN_DIR)} });
    `]);
    expect(readFileSync(settingsPath, "utf8")).toBe(own);
  });

  // An agent that writes its settings in place empties the file for a moment.
  it.each([
    ["the file that setup has read", '{"model":"mine"}', "after the read"],
    ["the file that it had emptied", "", "after the read"],
    ["an empty file a moment after the second look", "", "during the wait"],
    ["a new file a moment after the second look", null, "during the wait"],
  ])("keeps what the agent writes to %s", (_, found, moment) => {
    const own = JSON.stringify({ model: "mine", permissions: { deny: ["Read(./.env)"] } });
    if (found === null) rmSync(settingsPath, { force: true });
    else writeFileSync(settingsPath, found);
    const beside = `data:text/javascript,${encodeURIComponent(`
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { openSync, closeSync, writeFileSync } = fs;
      let read;
      fs.openSync = (path, flags, ...rest) => {
        try {
          const fd = openSync(path, flags, ...rest);
          if (String(path).endsWith("settings.json")) read ??= fd;
          return fd;
        } catch (error) {
          if (read === undefined) writeFileSync(${JSON.stringify(settingsPath)}, "");
          read = -1;
          throw error;
        }
      };
      fs.closeSync = (fd) => {
        closeSync(fd);
        if (fd !== read) return;
        read = -1;
        writeFileSync(${JSON.stringify(settingsPath)}, ${JSON.stringify(moment === "after the read" ? own : "")});
      };
      Atomics.wait = () => writeFileSync(${JSON.stringify(settingsPath)}, ${JSON.stringify(own)});
      syncBuiltinESMExports();
    `)}`;
    const { status, stderr } = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--import", beside, "--input-type=module", "-e", `
        import { installHooks } from ${JSON.stringify(join(REAL_BIN_DIR, "../src/install.ts"))};
        installHooks({ settingsPath: ${JSON.stringify(settingsPath)}, binDir: ${JSON.stringify(REAL_BIN_DIR)} });
      `],
      { encoding: "utf8" },
    );
    expect(readFileSync(settingsPath, "utf8")).toBe(own);
    expect(stderr).toContain(`${settingsPath} was changed at the same moment, so nothing was written to it. Try again`);
    expect(status).toBe(1);
  });

  it("overwrites no hook that an agent moves while Seorak's own is renewed", () => {
    const own = { type: "command", command: "say hi" };
    const older = { type: "command", command: commandFor("hook-turn-end.mjs", "/older/dist") };
    const settings = (...hooks: object[]) => JSON.stringify({ hooks: { Stop: [{ hooks }] } });
    writeFileSync(settingsPath, settings(older, own));
    const moved = settings(own, older);
    const renew = () =>
      renewHooksIn({ agent: "claude-code", settingsPath }, REAL_BIN_DIR, () => {
        writeFileSync(settingsPath, moved);
        return true;
      });
    expect(renew).toThrow(`${settingsPath} was changed at the same moment`);
    expect(readFileSync(settingsPath, "utf8")).toBe(moved);
  });

  it("writes a text shorter than the old one without a rest of it", () => {
    writeFileSync(settingsPath, JSON.stringify({ ...boundSettings(`/long${"/folder".repeat(40)}`), model: "mine" }, null, 2));
    installHooks({ settingsPath, binDir: REAL_BIN_DIR });
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).model).toBe("mine");
  });

  it("binds the hooks in an empty file, and names the backup when there is one", () => {
    writeFileSync(settingsPath, "");
    expect(installHooks({ settingsPath, binDir: REAL_BIN_DIR }).added).toHaveLength(SEORAK_EVENTS.length);
    expect(existsSync(`${settingsPath}.bak`)).toBe(false);
    writeFileSync(settingsPath, "");
    writeFileSync(`${settingsPath}.bak`, "{}");
    expect(() => installHooks({ settingsPath, binDir: REAL_BIN_DIR })).toThrow(`fix it or put back ${settingsPath}.bak (your settings from before Seorak first changed them) first.`);
    expect(readFileSync(settingsPath, "utf8")).toBe("");
  });
});
