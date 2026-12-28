import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  SHIPIT_STAGED_MAX_DEPTH,
  SHIPIT_STAGED_MAX_ENTRIES,
  gatherAppEvidence,
  latestChangeUnder,
  launcherVersionCurrent,
  siblingExists,
  stagedUpdateRestarted,
  type AppEvidenceContext,
} from "../src/resources/app-evidence.ts";
import { CURSOR_PROCESSES, SEED_CATALOG, type CatalogEntry } from "../src/resources/catalog.ts";
import { classifyRecord, type EvidenceSources } from "../src/resources/evidence.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import type { ProcessSnapshot } from "../src/resources/platform/types.ts";
import { sampleRecord } from "./fixtures/resources/records.ts";

/** Every node:fs call this file's modules make, as "<function> <first path argument>". */
const fsCalls = vi.hoisted(() => [] as string[]);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const recorded: Record<string, unknown> = { ...actual };
  for (const [name, value] of Object.entries(actual)) {
    // Functions only; classes (Stats, Dirent, streams) pass through untouched.
    if (typeof value !== "function" || /^[A-Z]/.test(name)) continue;
    const original = value as (...args: unknown[]) => unknown;
    const wrapper = function (this: unknown, ...args: unknown[]) {
      const first = args[0];
      if (typeof first === "string" || first instanceof URL || Buffer.isBuffer(first)) fsCalls.push(`${name} ${String(first)}`);
      return original.apply(this, args);
    };
    recorded[name] = Object.assign(wrapper, original);
  }
  return { ...recorded, default: recorded };
});

const CURSOR_BUNDLE = "com.todesktop.230313mzl4w4u92";
const uid = process.getuid!();

let base = "";
let home = "";

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-app-evidence-")));
  home = join(base, "home");
  mkdirSync(home);
});

afterEach(() => {
  // A test may leave a folder unreadable; give it back before removing.
  try {
    chmodSync(join(base, "locked"), 0o755);
  } catch {
    // Not made by this test.
  }
  rmSync(base, { recursive: true, force: true });
});

function touch(path: string, text = "x\n"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

function snapshot(processes: Array<[string, number]> = []): ProcessSnapshot {
  const taken: ProcessSnapshot = { takenAtMs: Date.now(), processes: [], cwd: new Map(), text: new Map(), open: new Map() };
  processes.forEach(([command, startedAtMs], index) => {
    taken.processes.push({ pid: 100 + index, ppid: 1, uid, startedAtMs, command, rssBytes: 0, shell: false, stdioMcpServer: false });
  });
  return taken;
}

function context(over: Partial<AppEvidenceContext> = {}): AppEvidenceContext {
  return { platform: process.platform === "darwin" ? "darwin" : "linux", home, snapshot: snapshot(), isProtected: () => false, foldsCase: () => null, ...over };
}

const refusing = (refused: string) => (path: string) => path === refused || path.startsWith(`${refused}/`);

describe("a file that proves what made an item", () => {
  test("a sibling file or folder is there; none is not; one that cannot be checked is unknown", () => {
    const target = join(base, "crate", "target");
    mkdirSync(target, { recursive: true });
    expect(siblingExists(target, ["Cargo.toml"], () => false)).toBe(false);
    touch(join(base, "crate", "Cargo.toml"));
    expect(siblingExists(target, ["Cargo.toml"], () => false)).toBe(true);
    // Unity's proof is a folder.
    const library = join(base, "game", "Library");
    mkdirSync(join(base, "game", "ProjectSettings"), { recursive: true });
    mkdirSync(library);
    expect(siblingExists(library, ["ProjectSettings"], () => false)).toBe(true);
    // Any one found is enough; none found with one unchecked is unknown.
    expect(siblingExists(target, ["Missing.toml", "Cargo.toml"], refusing(join(base, "crate", "Missing.toml")))).toBe(true);
    expect(siblingExists(target, ["Missing.toml"], refusing(join(base, "crate", "Missing.toml")))).toBeNull();
    expect(siblingExists(target, [], () => false)).toBeNull();
  });

  test("a sibling the guard refuses, or that cannot be looked at, is unknown", () => {
    const target = join(base, "crate", "target");
    mkdirSync(target, { recursive: true });
    touch(join(base, "crate", "Cargo.toml"));
    expect(siblingExists(target, ["Cargo.toml"], refusing(join(base, "crate")))).toBeNull();
    const inside = join(base, "locked", "target");
    mkdirSync(inside, { recursive: true });
    chmodSync(join(base, "locked"), 0o000);
    expect(siblingExists(inside, ["Cargo.toml"], () => false)).toBeNull();
  });
});

describe("a version its launcher points at", () => {
  const versions = () => join(home, ".local", "share", "claude", "versions");
  const launcher = () => join(home, ".local", "bin", "claude");

  function install(kind: "file" | "folder", names: readonly string[], active: string, relative = false): void {
    for (const name of names) {
      if (kind === "file") touch(join(versions(), name), "#!/bin/sh\n");
      else touch(join(versions(), name, "claude"), "#!/bin/sh\n");
    }
    mkdirSync(dirname(launcher()), { recursive: true });
    symlinkSync(relative ? join("..", "share", "claude", "versions", active) : join(versions(), active), launcher());
  }

  for (const relative of [false, true]) {
    test(`a file the launcher points at${relative ? " by a relative link" : ""} is current, an older one is superseded, a newer one is current`, () => {
      install("file", ["2.0.9", "2.0.14", "2.0.20"], "2.0.14", relative);
      expect(launcherVersionCurrent(join(versions(), "2.0.14"), launcher(), context())).toBe(true);
      expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context())).toBe(false);
      // Downloaded, not switched to yet.
      expect(launcherVersionCurrent(join(versions(), "2.0.20"), launcher(), context())).toBe(true);
    });
  }

  test("a launcher pointing at a version that is gone, or at a folder, says nothing: every version is unknown, never superseded", () => {
    install("file", ["2.0.9", "2.0.14"], "9.9.9");
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context())).toBeNull();
    expect(launcherVersionCurrent(join(versions(), "2.0.14"), launcher(), context())).toBeNull();
    rmSync(launcher());
    rmSync(versions(), { recursive: true });
    install("folder", ["2.0.9", "2.0.14"], "2.0.14");
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context())).toBeNull();
  });

  test("a launcher linking to its versions folder in another case points there only where every volume involved folds", () => {
    install("file", ["2.0.9", "2.0.14"], "2.0.14");
    rmSync(launcher());
    // The link names the folder in another case; only a volume that folds case finds the version through it.
    symlinkSync(join(home, ".local", "share", "claude", "VERSIONS", "2.0.14"), launcher());
    const reachable = existsSync(launcher());
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context({ foldsCase: () => false }))).toBeNull();
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context({ foldsCase: () => null }))).toBeNull();
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context({ foldsCase: () => true }))).toBe(reachable ? false : null);
    expect(launcherVersionCurrent(join(versions(), "2.0.14"), launcher(), context({ foldsCase: () => true }))).toBe(reachable ? true : null);
    // Spelled alike, the answer changes nothing.
    rmSync(launcher());
    symlinkSync(join(versions(), "2.0.14"), launcher());
    for (const answer of [true, false, null]) {
      expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context({ foldsCase: () => answer })), String(answer)).toBe(false);
    }
  });

  test("a launcher target the guard refuses is unknown, and is never looked at", () => {
    install("file", ["2.0.9", "2.0.14"], "2.0.14");
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context({ isProtected: refusing(join(versions(), "2.0.14")) }))).toBeNull();
  });

  test("a version that names the launcher's in other words (2.0 is 2.0.0) is current, not superseded", () => {
    install("file", ["2.0", "2.0.0"], "2.0.0");
    expect(launcherVersionCurrent(join(versions(), "2.0"), launcher(), context())).toBe(true);
    rmSync(launcher());
    install("file", [], "2.0");
    expect(launcherVersionCurrent(join(versions(), "2.0.0"), launcher(), context())).toBe(true);
  });

  test("versions order by number, not by text: 0.0.99 is older than 0.0.424", () => {
    install("file", ["0.0.99", "0.0.424"], "0.0.424");
    expect(launcherVersionCurrent(join(versions(), "0.0.99"), launcher(), context())).toBe(false);
  });

  test("no launcher, a launcher that is not a link, one that points elsewhere, or a name that is not a version is unknown", () => {
    touch(join(versions(), "2.0.9"));
    touch(join(versions(), "latest"));
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context())).toBeNull();
    touch(launcher(), "#!/bin/sh\n");
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context())).toBeNull();
    rmSync(launcher());
    touch(join(base, "elsewhere", "2.0.14"));
    symlinkSync(join(base, "elsewhere", "2.0.14"), launcher());
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context())).toBeNull();
    rmSync(launcher());
    symlinkSync(join(versions(), "2.0.14"), launcher());
    expect(launcherVersionCurrent(join(versions(), "latest"), launcher(), context())).toBeNull();
    rmSync(launcher());
    symlinkSync(join(versions(), "latest"), launcher());
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context())).toBeNull();
  });

  test("a launcher the guard refuses is unknown", () => {
    install("file", ["2.0.9", "2.0.14"], "2.0.14");
    expect(launcherVersionCurrent(join(versions(), "2.0.9"), launcher(), context({ isProtected: refusing(launcher()) }))).toBeNull();
  });
});

describe("an extension Cursor lists as obsolete", () => {
  test("is never superseded, and the list is never opened: ADR 011 refuses reading file contents to classify", async () => {
    const extensions = join(home, ".cursor", "extensions");
    const old = join(extensions, "ms-python.python-2024.1.0");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(extensions, ".obsolete"), JSON.stringify({ "ms-python.python-2024.1.0": true }));
    const stat = lstatSync(old);
    const row = sampleRecord({
      resourceId: resourceIdFor("cache", { type: "path", path: old }),
      kind: "cache",
      tool: "cursor",
      scope: "machine",
      repoId: null,
      repoLabel: null,
      location: { type: "path", path: old },
      root: old,
      device: stat.dev,
      inode: stat.ino,
      label: "<home>/.cursor/extensions/ms-python.python-2024.1.0",
      layer: "sediment",
      ruleId: "S8",
      pattern: "~/.cursor/extensions/*",
      owner: { sessionId: null, agent: null, attribution: "pattern", state: "unknown", command: null },
      bytes: { apparent: 100, private: 4_096, basis: "allocated_unshared", measuredAt: new Date(Date.now() - 60_000).toISOString(), topMtimeMs: Math.floor(stat.mtimeMs) },
      lastActivityAt: new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString(),
      facts: { measure: { files: 1, dirs: 1, unreadableDirs: 0, git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    const sources: EvidenceSources = {
      adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => false },
      context: { platform: "linux", home, seorakDir: join(base, "seorak"), registeredCheckouts: [], foldsCase: () => null },
      keep: { paths: [] },
      snapshot: snapshot(),
      endedAt: () => null,
      now: () => Date.now(),
      git: null,
    };
    fsCalls.length = 0;
    const { result } = await classifyRecord(row, sources);
    expect(result).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    // The spy sees the row's own path, so it is watching the read path at all.
    expect(fsCalls.some((call) => call.endsWith(old))).toBe(true);
    expect(fsCalls.filter((call) => call.includes(".obsolete"))).toEqual([]);
  });
});

describe("an update staged for an app to apply on restart", () => {
  const staged = (bundle = CURSOR_BUNDLE) => {
    const path = join(home, "Library", "Caches", `${bundle}.ShipIt`, "update.Xq3b9");
    mkdirSync(path, { recursive: true });
    return path;
  };
  const apps = { [CURSOR_BUNDLE]: CURSOR_PROCESSES };
  const cursor = (startedAtMs: number): [string, number] => ["cursor", startedAtMs];

  test("the app started after the update was staged has restarted; started before, it has not", () => {
    const path = staged();
    const later = Date.now() + 60_000;
    expect(stagedUpdateRestarted(path, apps, context({ snapshot: snapshot([cursor(later), ["cursor:gpu", later]]) }))).toBe(true);
    expect(stagedUpdateRestarted(path, apps, context({ snapshot: snapshot([cursor(Date.now() - 60 * 60_000)]) }))).toBe(false);
  });

  test("the staged time is the later of mtime and ctime, so a modification time set back changes nothing", () => {
    const path = staged();
    const dayAgo = new Date(Date.now() - 24 * 60 * 60_000);
    utimesSync(path, dayAgo, dayAgo);
    // Started after the mtime but before the ctime: not a restart.
    expect(stagedUpdateRestarted(path, apps, context({ snapshot: snapshot([cursor(Date.now() - 60 * 60_000)]) }))).toBe(false);
    // A modification time ahead of the ctime counts too.
    const ahead = new Date(Date.now() + 60 * 60_000);
    utimesSync(path, ahead, ahead);
    expect(stagedUpdateRestarted(path, apps, context({ snapshot: snapshot([cursor(Date.now() + 60_000)]) }))).toBe(false);
  });

  test("the staged time is the newest change anywhere in the update, not only at its top", () => {
    const path = staged();
    mkdirSync(join(path, "Cursor.app", "Contents", "Resources"), { recursive: true });
    writeFileSync(join(path, "Cursor.app", "Contents", "Resources", "app.asar"), "x");
    const later = new Date(Date.now() + 60 * 60_000);
    utimesSync(join(path, "Cursor.app", "Contents", "Resources", "app.asar"), later, later);
    // Started after the top folder changed, but before the last file inside was written: not a restart.
    expect(stagedUpdateRestarted(path, apps, context({ snapshot: snapshot([cursor(Date.now() + 60_000)]) }))).toBe(false);
    expect(stagedUpdateRestarted(path, apps, context({ snapshot: snapshot([cursor(later.getTime() + 60_000)]) }))).toBe(true);
  });

  test("past its bounds, or with an entry refused or unreadable, the staged time is unknown", () => {
    expect(SHIPIT_STAGED_MAX_ENTRIES).toBe(65_536);
    expect(SHIPIT_STAGED_MAX_DEPTH).toBe(64);
    const path = staged();
    for (const name of ["a", "b", "c"]) writeFileSync(join(path, name), "x");
    const allow = () => false;
    // The folder and its three files.
    expect(latestChangeUnder(path, allow, 4)).not.toBeNull();
    expect(latestChangeUnder(path, allow, 3)).toBeNull();
    mkdirSync(join(path, "d1", "d2", "d3"), { recursive: true });
    writeFileSync(join(path, "d1", "d2", "d3", "deep"), "x");
    expect(latestChangeUnder(path, allow, 100, 4)).not.toBeNull();
    expect(latestChangeUnder(path, allow, 100, 3)).toBeNull();
    // An empty folder at the depth bound has nothing deeper to miss.
    rmSync(join(path, "d1", "d2", "d3", "deep"));
    expect(latestChangeUnder(path, allow, 100, 3)).not.toBeNull();
    expect(latestChangeUnder(path, refusing(join(path, "d1", "d2")))).toBeNull();
    chmodSync(join(path, "d1"), 0o000);
    try {
      expect(latestChangeUnder(path, allow)).toBeNull();
    } finally {
      chmodSync(join(path, "d1"), 0o755);
    }
    // A link inside is read as itself, never followed.
    symlinkSync("/nowhere/at/all", join(path, "link"));
    expect(latestChangeUnder(path, allow)).not.toBeNull();
  });

  test("an unknown app, a folder that is not a ShipIt stage, no snapshot, no process of the app, or a refused path is unknown", () => {
    const later = Date.now() + 60_000;
    const running = context({ snapshot: snapshot([cursor(later)]) });
    expect(stagedUpdateRestarted(staged("com.example.other"), apps, running)).toBeNull();
    // The bundle id followed by any other seven characters is not a ShipIt stage.
    for (const folder of [CURSOR_BUNDLE, `${CURSOR_BUNDLE}.Update`, `${CURSOR_BUNDLE}.shipit`]) {
      const plain = join(home, "Library", "Caches", folder, "update.Xq3b9");
      mkdirSync(plain, { recursive: true });
      expect(stagedUpdateRestarted(plain, apps, running), folder).toBeNull();
    }
    const path = staged();
    expect(stagedUpdateRestarted(path, apps, context({ snapshot: null }))).toBeNull();
    expect(stagedUpdateRestarted(path, apps, context({ snapshot: snapshot([["node", later]]) }))).toBeNull();
    expect(stagedUpdateRestarted(path, apps, { ...running, isProtected: refusing(path) })).toBeNull();
    expect(stagedUpdateRestarted(join(dirname(path), "update.gone"), apps, running)).toBeNull();
    // A bundle id that only an inherited property would match is unknown.
    expect(stagedUpdateRestarted(staged("constructor"), apps, running)).toBeNull();
  });
});

describe("what a catalog entry asks for", () => {
  const entry = (preconditions: CatalogEntry["preconditions"]): CatalogEntry => ({
    tool: "cursor",
    platforms: ["darwin", "linux"],
    roots: ["~/x/*"],
    safeReasons: ["superseded_version"],
    preconditions,
  });

  test("only the fields an entry's preconditions read are gathered", () => {
    const item = join(base, "crate", "target");
    mkdirSync(item, { recursive: true });
    touch(join(base, "crate", "Cargo.toml"));
    const none = { appRunning: null, siblingExists: null, currentVersion: null, appRestartedSinceStaged: null };
    expect(gatherAppEvidence(item, null, context())).toEqual(none);
    expect(gatherAppEvidence(item, entry([{ check: "lifecycle" }]), context())).toEqual(none);
    expect(gatherAppEvidence(item, entry([{ check: "sibling_exists", names: ["Cargo.toml"] }]), context())).toEqual({ ...none, siblingExists: true });
    const running = context({ snapshot: snapshot([["cursor:helper", Date.now()]]) });
    expect(gatherAppEvidence(item, entry([{ check: "app_not_running", processes: ["docker"] }, { check: "app_not_running", processes: CURSOR_PROCESSES }]), running)).toEqual({
      ...none,
      appRunning: true,
    });
    expect(gatherAppEvidence(item, entry([{ check: "app_not_running", processes: CURSOR_PROCESSES }]), context({ snapshot: null }))).toEqual(none);
    expect(gatherAppEvidence(item, entry([{ check: "not_active_version", active: null }]), context())).toEqual(none);
  });

  test("the seed catalog names Cursor's processes once, for its running checks and its staged updates", () => {
    const entries = SEED_CATALOG.flatMap((rule) => rule.entries);
    const cursorRunning = entries
      .filter((candidate) => candidate.tool === "cursor")
      .flatMap((candidate) => candidate.preconditions)
      .flatMap((precondition) => (precondition.check === "app_not_running" ? [precondition.processes] : []));
    expect(cursorRunning.length).toBeGreaterThan(0);
    for (const processes of cursorRunning) expect(processes).toBe(CURSOR_PROCESSES);
    const shipIt = entries
      .flatMap((candidate) => candidate.preconditions)
      .flatMap((precondition) => (precondition.check === "app_restarted_since_staged" ? [precondition.apps] : []));
    expect(shipIt).toHaveLength(1);
    expect(shipIt[0]![CURSOR_BUNDLE]).toBe(CURSOR_PROCESSES);
    expect([...CURSOR_PROCESSES]).toEqual(["cursor"]);
    // Each version entry names where its active version is read.
    const sources = entries
      .flatMap((candidate) => candidate.preconditions.map((precondition) => [candidate.tool, precondition] as const))
      .flatMap(([tool, precondition]) => (precondition.check === "not_active_version" ? [[tool, precondition.active]] : []));
    expect(sources).toEqual([
      ["cursor", null],
      ["claude-code", { launcher: "~/.local/bin/claude" }],
    ]);
  });
});
