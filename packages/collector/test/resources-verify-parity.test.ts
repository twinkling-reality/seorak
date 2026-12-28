/*
 * U6b3a B1: a temp group's eligible count is never more than what the action
 * runner's member check (`verifyMember`) would accept at the same clock. Each
 * fixture is one temp root, counted by a full scan cycle with this platform's
 * own walk, then checked member by member by the runner's check.
 *
 * The runner is imported from `src/actions/`, which this lane does not edit
 * and its branch does not hold. On that branch alone this file fails to
 * import, and that is meant: a suite that skipped where the runner is missing
 * would stop guarding unseen after a rename. It runs on a tree that has the
 * runner (the landing order, and main once both land).
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, type Stats, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hostLiveness, ownerVerdict, readProjectNames, type OwnerFacts } from "../src/actions/owner.ts";
import { isCheckoutName } from "../src/actions/remove.ts";
import { CLEAN_MEMBER_OPTIONS, MEMBER_WALK_LIMITS } from "../src/actions/runner.ts";
import { trustedRoot, verifyMember } from "../src/actions/verify.ts";
import { LIFECYCLE_QUIET_MS } from "../src/resources/classifier.ts";
import { trustedRootStat } from "../src/resources/evidence.ts";
import { createDarwinAdapter } from "../src/resources/platform/darwin.ts";
import { createLinuxAdapter } from "../src/resources/platform/linux.ts";
import type { PlatformAdapter, ProcessRecord } from "../src/resources/platform/types.ts";
import { checkoutName } from "../src/resources/platform/walker.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";
import { runScanPass } from "../src/resources/scanner.ts";
import type { HistorySessions } from "../src/resources/sessions.ts";
import { TEMP_MEMBER_ENTRIES_MAX, openResourceStore, type ResourceRecord, type ResourceStore } from "../src/resources/store.ts";
import { claudeProjectFolderName } from "../src/resources/tools/agents.ts";
import type { DiscoveryContext } from "../src/resources/tools/index.ts";

const runner = { verifyMember, trustedRoot, MEMBER_WALK_LIMITS, CLEAN_MEMBER_OPTIONS, isCheckoutName };

const uid = process.getuid!();
const platform = process.platform === "linux" ? "linux" : "darwin";
const QUIET_MS = LIFECYCLE_QUIET_MS.temp_dir!;
const DAY_MS = 24 * 60 * 60_000;
const EXT4 = 0xef53;

let base = "";
let temp = "";
let home = "";
let store: ResourceStore;

describe("U6b3a B1: the count and the runner's member check, on the same fixtures at the same clock", () => {
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-parity-")));
    temp = join(base, "T");
    home = join(base, "home");
    mkdirSync(temp, { mode: 0o700 });
    mkdirSync(home);
    const opened = openResourceStore({ directory: join(base, "seorak") });
    if (!opened.ok) throw new Error(opened.reason);
    store = opened.store;
  });

  afterEach(() => {
    store.close();
    chmodSync(temp, 0o700);
    rmSync(base, { recursive: true, force: true });
  });

  /** This platform's own walk, with no processes and no ports: nothing on the machine is read but the fixture. */
  function adapter(processes: ProcessRecord[] = []): PlatformAdapter {
    const walks = platform === "darwin" ? createDarwinAdapter({ home }) : createLinuxAdapter({ fsType: () => EXT4 });
    return {
      platform,
      bytesBasis: walks.bytesBasis,
      measureTree: (path, options) => walks.measureTree(path, options),
      measureMany: (items, options) => walks.measureMany(items, options),
      processSnapshot: async () => ({ takenAtMs: 0, processes, cwd: new Map(), text: new Map(), open: new Map() }),
      listeningPorts: async () => [],
      birthTimeMs: (path) => walks.birthTimeMs(path),
      volumeSpace: () => ({ totalBytes: 1_000_000, freeBytes: 250_000 }),
      syncState: async () => ({ synced: false }),
      isPrivacyProtected: () => false,
    };
  }

  function context(): DiscoveryContext {
    return {
      platform,
      home,
      tempDir: temp,
      cacheDir: null,
      xDir: null,
      uid,
      repos: [],
      learnedTempPatterns: [],
      isProtected: () => false,
      git: { listWorktrees: async () => null, ignoredDirectories: async () => null },
    };
  }

  /** The `live-*` group after a full cycle at `nowMs`: its eligible count (null when none could be established), and its row. */
  async function count(nowMs: number, sessions: HistorySessions | null = null, processes: ProcessRecord[] = []): Promise<{ eligible: number; row: ResourceRecord }> {
    const scan = adapter(processes);
    for (let pass = 0; pass < 400; pass += 1) {
      const result = await runScanPass({
        store,
        adapter: scan,
        context: context(),
        now: () => nowMs,
        budgetMs: 60_000,
        ...(sessions === null ? {} : { sessions: () => sessions }),
      });
      if (result.cycleCompleted) {
        const rows = store.db.prepare("SELECT resource_id FROM resource WHERE gone_at IS NULL").all() as Array<{ resource_id: string }>;
        const row = rows.map((entry) => store.getResource(entry.resource_id)!).find((record) => record.label === "$TMP/live-*")!;
        return { eligible: row.group?.eligible ?? 0, row };
      }
    }
    throw new Error("cycle did not complete");
  }

  /** The runner's verdict on each `live-*` member at `nowMs`, by name, with the walk options clean passes. */
  function verify(row: ResourceRecord, nowMs: number, names: readonly string[], owner: (path: string) => ReturnType<typeof ownerVerdict> = () => null): Record<string, string> {
    const verdicts: Record<string, string> = {};
    for (const name of names) {
      const path = join(temp, name);
      const stats = lstatSync(path);
      const member = { path, inode: stats.ino, device: lstatSync(temp).dev, bornAt: null, lastActivityAt: null, privateBytes: null, measuredAt: null };
      const verdict = runner.verifyMember(member, {
        root: temp,
        pattern: (row.location as { pattern: string }).pattern,
        configuredRoots: [temp],
        uid,
        platform,
        home,
        seorakDir: join(base, "seorak"),
        registeredCheckouts: [],
        privacyGuard: createPrivacyGuard({ platform, home }),
        snapshot: { takenAtMs: nowMs, processes: [], cwd: new Map(), text: new Map(), open: new Map() },
        nowMs,
        quietMs: QUIET_MS,
        walk: runner.MEMBER_WALK_LIMITS,
        ...runner.CLEAN_MEMBER_OPTIONS,
        keep: { paths: [] },
        owner,
        clock: () => 0,
      });
      verdicts[name] = verdict.ok ? "ok" : verdict.reason;
    }
    return verdicts;
  }

  /** Both sides at one clock: the count, the runner's verdicts, and that the count is never more than the runner accepts. */
  async function both(nowMs: number, names: readonly string[]) {
    const { eligible, row } = await count(nowMs);
    const verdicts = verify(row, nowMs, names);
    const accepted = Object.values(verdicts).filter((verdict) => verdict === "ok").length;
    expect(eligible, JSON.stringify(verdicts)).toBeLessThanOrEqual(accepted);
    return { eligible, verdicts };
  }

  function member(name: string, files: Record<string, string> = { f: "x" }): string {
    const path = join(temp, name);
    mkdirSync(path, { mode: 0o755 });
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(path, file)), { recursive: true, mode: 0o755 });
      writeFileSync(join(path, file), text);
    }
    return path;
  }

  const later = () => Date.now() + QUIET_MS + DAY_MS;

  test("a quiet, plain member: both accept it, so the fixtures below are refused for what they hold", async () => {
    member("live-ok");
    expect(await both(later(), ["live-ok"])).toEqual({ eligible: 1, verdicts: { "live-ok": "ok" } });
  });

  test.skipIf(platform !== "darwin")("(a) a member set back in time: recent to both by its ctime", async () => {
    const path = member("live-old");
    const old = new Date(Date.now() - 30 * DAY_MS);
    for (const at of [join(path, "f"), path]) utimesSync(at, old, old);
    expect(lstatSync(path).birthtimeMs).toBeLessThan(Date.now() - 29 * DAY_MS);
    expect(await both(Date.now() + 60_000, ["live-old"])).toEqual({ eligible: 0, verdicts: { "live-old": "recently_active" } });
  });

  test("(b) a socket inside", async () => {
    const path = member("live-sock");
    const server = createServer();
    const folder = process.cwd();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      process.chdir(path);
      try {
        server.listen("s", resolve);
      } finally {
        process.chdir(folder);
      }
    });
    try {
      member("live-ok");
      expect(await both(later(), ["live-sock", "live-ok"])).toEqual({ eligible: 1, verdicts: { "live-sock": "in_use", "live-ok": "ok" } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("(c) more entries than one removal visits, against exactly as many", async () => {
    const files = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`d${Math.floor(index / 1_000)}/${index}`, ""]));
    // Each folder of a thousand files is itself an entry, so the files are fewer by the folders.
    const folders = Math.ceil(TEMP_MEMBER_ENTRIES_MAX / 1_001);
    member("live-big", files(TEMP_MEMBER_ENTRIES_MAX - folders + 1));
    member("live-edge", files(TEMP_MEMBER_ENTRIES_MAX - folders));
    expect(await both(later(), ["live-big", "live-edge"])).toEqual({ eligible: 1, verdicts: { "live-big": "too_large", "live-edge": "ok" } });
  }, 600_000);

  test("(d) a member folder its group or others may write", async () => {
    chmodSync(member("live-group"), 0o770);
    chmodSync(member("live-other"), 0o757);
    member("live-ok");
    expect(await both(later(), ["live-group", "live-other", "live-ok"])).toEqual({
      eligible: 1,
      verdicts: { "live-group": "writable_by_others", "live-other": "writable_by_others", "live-ok": "ok" },
    });
  });

  test("(e) a folder inside others may write", async () => {
    chmodSync(join(member("live-shared", { "open/f": "x" }), "open"), 0o777);
    member("live-ok");
    expect(await both(later(), ["live-shared", "live-ok"])).toEqual({ eligible: 1, verdicts: { "live-shared": "writable_by_others", "live-ok": "ok" } });
  });

  test("(f) a root others may write is refused by both, and a sticky one accepted by both", async () => {
    member("live-ok");
    chmodSync(temp, 0o777);
    expect(await both(later(), ["live-ok"])).toEqual({ eligible: 0, verdicts: { "live-ok": "outside_roots" } });
    chmodSync(temp, 0o1777);
    expect(await both(later() + 60_000, ["live-ok"])).toEqual({ eligible: 1, verdicts: { "live-ok": "ok" } });
  });

  test("(g) a `.git` named in another case, and a bare repository's shape", async () => {
    member("live-git", { ".GIT/HEAD": "ref: x" });
    member("live-bare", { "m/HEAD": "ref: x", "m/objects/x": "" });
    member("live-ok");
    expect(await both(later(), ["live-git", "live-bare", "live-ok"])).toEqual({
      eligible: 1,
      verdicts: { "live-git": "checkout_inside", "live-bare": "checkout_inside", "live-ok": "ok" },
    });
  });

  describe("re-check of 344c033c, B1: the runner's owner check, with its own facts as runner.ts reads them", () => {
    const SESSION = "0f3c9a52-7d1e-4b8a-9c3d-2e5f6a7b8c9d";
    const projects = () => join(home, ".claude", "projects");
    /** A transcript of SESSION in Claude Code's project folder for `forPath`, last written `ageMs` before `nowMs`. */
    function transcript(forPath: string, nowMs: number, ageMs: number): void {
      const folder = join(projects(), claudeProjectFolderName(forPath));
      mkdirSync(folder, { recursive: true });
      const file = join(folder, `${SESSION}.jsonl`);
      writeFileSync(file, "{}\n");
      utimesSync(file, new Date(nowMs - ageMs), new Date(nowMs - ageMs));
    }
    /** A history holding SESSION, last active 60 days before the clock, whose recorded host is `host` when given. */
    function history(nowMs: number, host: ProcessRecord | null): HistorySessions {
      const binding = host === null ? null : { sessionId: SESSION, pid: host.pid, startedAtMs: host.startedAtMs };
      return {
        boundSessionIds: (ids) => new Set(binding === null ? [] : ids.filter((id) => id === binding.sessionId)),
        hostBindingsFor: (pids) => (binding !== null && pids.includes(binding.pid) ? [binding] : []),
        sessions: (ids) =>
          new Map(
            host === null
              ? []
              : ids.filter((id) => id === SESSION).map((id) => [id, { sessionId: id, agent: "claude-code", repoId: "r", lastEventAtMs: nowMs - 60 * DAY_MS, endedAtMs: null }]),
          ),
        recentSessions: () => [],
        commands: () => [],
        readFailed: () => false,
        close: () => undefined,
      };
    }
    /** The runner's owner facts: the process table, the hosts the history records for it, and the projects folder (runner.ts). */
    function runnerOwners(nowMs: number, sessions: HistorySessions | null, table: ProcessRecord[] | null): OwnerFacts {
      const bound = table === null || sessions === null ? [] : sessions.hostBindingsFor(table.map((row) => row.pid));
      return {
        home,
        projectNames: readProjectNames(home, createPrivacyGuard({ platform, home })),
        history: sessions,
        hosts: bound === null ? null : hostLiveness(table, bound),
        nowMs,
      };
    }
    /** Both sides at one clock, the runner asking its owner check as it does for a temp group's member: equal, not just at most. */
    async function owned(nowMs: number, names: readonly string[], host: ProcessRecord | null = null) {
      const sessions = history(nowMs, host);
      const processes = host === null ? [] : [host];
      const { eligible, row } = await count(nowMs, sessions, processes);
      const facts = runnerOwners(nowMs, sessions, processes);
      const verdicts = verify(row, nowMs, names, (path) => ownerVerdict(path, row.owner, facts, null));
      const accepted = Object.values(verdicts).filter((verdict) => verdict === "ok").length;
      expect(eligible, JSON.stringify(verdicts)).toBe(accepted);
      return { eligible, verdicts };
    }

    test("(1) a fresh transcript in the member's own project folder", async () => {
      member("live-own");
      member("live-ok");
      const nowMs = later();
      transcript(join(temp, "live-own"), nowMs, 5_000);
      expect(await owned(nowMs, ["live-own", "live-ok"])).toEqual({ eligible: 1, verdicts: { "live-own": "owner_live", "live-ok": "ok" } });
    });

    test("(2) a fresh transcript for a longer sibling name, which no folder holds", async () => {
      member("live-own");
      member("live-ok");
      const nowMs = later();
      transcript(join(temp, "live-own2"), nowMs, 5_000);
      expect(await owned(nowMs, ["live-own", "live-ok"])).toEqual({ eligible: 1, verdicts: { "live-own": "owner_live", "live-ok": "ok" } });
    });

    test("(3) a fresh transcript for live-a-b, the member being live-a.b, which encodes the same", async () => {
      member("live-a.b");
      member("live-ok");
      const nowMs = later();
      transcript(join(temp, "live-a-b"), nowMs, 5_000);
      expect(await owned(nowMs, ["live-a.b", "live-ok"])).toEqual({ eligible: 1, verdicts: { "live-a.b": "owner_live", "live-ok": "ok" } });
    });

    test("(4) a session recorded at live-cw10, which no folder holds, its transcript 60 days old and its host running", async () => {
      member("live-cw1");
      member("live-ok");
      const nowMs = later();
      transcript(join(temp, "live-cw10"), nowMs, 60 * DAY_MS);
      const host: ProcessRecord = { pid: 4_300, ppid: 1, uid, startedAtMs: nowMs - 60 * DAY_MS, command: "node", rssBytes: 1, shell: false, stdioMcpServer: false };
      expect(await owned(nowMs, ["live-cw1", "live-ok"], host)).toEqual({ eligible: 1, verdicts: { "live-cw1": "owner_live", "live-ok": "ok" } });
    });

    test("(5) control: an old transcript only, and no live session", async () => {
      member("live-own");
      member("live-ok");
      const nowMs = later();
      transcript(join(temp, "live-own"), nowMs, 60 * DAY_MS);
      expect(await owned(nowMs, ["live-own", "live-ok"])).toEqual({ eligible: 2, verdicts: { "live-own": "ok", "live-ok": "ok" } });
    });

    // A folder of mode 000 is still listed for root, so this one needs a user without that power, as CI's is.
    test.skipIf(uid === 0)("(6) the projects folder is there but cannot be listed", async () => {
      member("live-own");
      member("live-ok");
      const nowMs = later();
      mkdirSync(projects(), { recursive: true });
      chmodSync(projects(), 0o000);
      try {
        expect(await owned(nowMs, ["live-own", "live-ok"])).toEqual({ eligible: 0, verdicts: { "live-own": "in_use_unknown", "live-ok": "in_use_unknown" } });
      } finally {
        chmodSync(projects(), 0o755);
      }
    });

    test("(7) control: no projects folder at all", async () => {
      member("live-own");
      member("live-ok");
      expect(await owned(later(), ["live-own", "live-ok"])).toEqual({ eligible: 2, verdicts: { "live-own": "ok", "live-ok": "ok" } });
    });
  });

  test("the count's bound and root rule are the runner's, and its checkout test takes every name the runner's does", () => {
    expect(TEMP_MEMBER_ENTRIES_MAX).toBe(runner.MEMBER_WALK_LIMITS.entriesMax);
    const folder = lstatSync(temp);
    for (const owner of [uid, 0, uid + 1]) {
      for (let mode = 0; mode <= 0o7777; mode += 1) {
        const stats = Object.assign(Object.create(Object.getPrototypeOf(folder)) as Stats, folder, { uid: owner, mode: (folder.mode & ~0o7777) | mode });
        expect(trustedRootStat(stats, uid), `${owner} ${mode.toString(8)}`).toBe(runner.trustedRoot(stats, uid));
      }
    }
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const char = String.fromCodePoint(code);
      for (let at = 0; at < 4; at += 1) {
        const name = ".git".slice(0, at) + char + ".git".slice(at + 1);
        if (runner.isCheckoutName(name)) expect(checkoutName(name, ".git"), name).toBe(true);
      }
    }
  }, 120_000);
});
