import { afterEach, describe, expect, it, vi } from "vitest";
import { NON_REPO_PROJECT_ID } from "@seorak/types";
import {
  MachineProcessObserver,
  matchPathInRepoLedger,
  parseCpuTimeSeconds,
  parseLsofCwdOutput,
  parseLsofOpenFilesOutput,
  parsePsSnapshot,
  parsePsUcomm,
  type MachineObserverDeps,
  type PsRow,
} from "../src/machine-observer.ts";
import {
  emptyRepoIdentityLedger,
  REPO_IDENTITY_LEDGER_VERSION,
  type RepoIdentityLedger,
} from "../src/repo-identity.ts";
import {
  parseElapsedSeconds,
  resolveHookHostAgentPid,
  sameProcessInstance,
} from "../src/session-pid.ts";

const REPO_ALPHA = "a".repeat(64);
const REPO_BETA = "b".repeat(64);
const REPO_NEVER = "c".repeat(64);

const HARDWARE = {
  chip: "Apple M5 Max",
  logicalCores: 18,
  physicalCores: 18,
  memoryBytes: 64 * 1024 ** 3,
  platform: "darwin" as const,
  arch: "arm64",
};

const LEDGER: RepoIdentityLedger = {
  ...emptyRepoIdentityLedger(),
  version: REPO_IDENTITY_LEDGER_VERSION,
  entries: [
    {
      repoId: REPO_ALPHA,
      repoLabel: "alpha",
      rootKey: "r1",
      origins: ["git@github.com:org/alpha.git"],
      toplevels: ["/work/alpha"],
    },
    {
      repoId: REPO_BETA,
      repoLabel: "beta",
      rootKey: "r2",
      origins: ["git@github.com:org/beta.git"],
      toplevels: ["/work/beta"],
    },
  ],
};

/** One `ps` row in macOS `time=` form, plus its kernel name. */
interface Row {
  pid: number;
  ppid: number;
  cpu: number;
  rssKiB: number;
  etime: string;
  ucomm: string;
  args: string;
}

function cpuTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${(seconds - minutes * 60).toFixed(2).padStart(5, "0")}`;
}

function psRows(rows: readonly Row[]): PsRow[] {
  const table = rows
    .map((r) => `${r.pid} ${r.ppid} ${cpuTime(r.cpu)} ${r.rssKiB} ${r.etime} ${r.args}`)
    .join("\n");
  const ucomm = parsePsUcomm(rows.map((r) => `${r.pid} ${r.ucomm}`).join("\n"));
  return parsePsSnapshot(table, ucomm);
}

function observerWith(
  rowsRef: { rows: readonly Row[] },
  overrides: Partial<MachineObserverDeps> = {},
): MachineProcessObserver {
  return new MachineProcessObserver({
    platform: () => "darwin",
    selfPid: 99999,
    readHardware: () => HARDWARE,
    sampleLoadAndSwap: () => ({
      load1m: 68.4,
      load5m: 54.2,
      load15m: 31.0,
      swapUsedBytes: 30 * 1024 ** 3,
      swapTotalBytes: 32 * 1024 ** 3,
    }),
    runPsSnapshot: () => psRows(rowsRef.rows),
    readActiveCodexRolloutPaths: () => new Map(),
    lookupOpenFilePids: () => new Map(),
    lookupProcessCwds: () => new Map(),
    loadLedger: () => LEDGER,
    pathExists: () => false,
    ...overrides,
  });
}

/** The same probe, answering on a later turn of the event loop. */
function later<Args extends unknown[], T>(probe: (...args: Args) => T): (...args: Args) => Promise<T> {
  return (...args) => new Promise((resolve) => setImmediate(() => resolve(probe(...args))));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("matchPathInRepoLedger", () => {
  it("names a process after the folder it runs in, not after the folder the project was last used in", () => {
    const ledger = {
      version: REPO_IDENTITY_LEDGER_VERSION,
      entries: [
        { repoId: REPO_ALPHA, repoLabel: "agent-a1", rootKey: "r", origins: [], toplevels: ["/w/app", "/w/agent-a1"] },
      ],
    };
    expect(matchPathInRepoLedger("/w/app/src", ledger)).toEqual({ repoId: REPO_ALPHA, project: "app" });
    expect(matchPathInRepoLedger("/w/agent-a1", ledger)).toEqual({ repoId: REPO_ALPHA, project: "agent-a1" });
  });
});

describe("session-pid & machine-observer", () => {
  it("parses elapsed times across mm:ss, hh:mm:ss, and dd-hh:mm:ss", () => {
    expect(parseElapsedSeconds("04:38")).toBe(278);
    expect(parseElapsedSeconds("01:45:42")).toBe(6_342);
    expect(parseElapsedSeconds("2-03:15:10")).toBe(184_510);
    expect(parseElapsedSeconds("bad")).toBeNull();
  });

  it("parses cumulative CPU time in macOS and Linux forms", () => {
    expect(parseCpuTimeSeconds("0:00.03")).toBeCloseTo(0.03, 5);
    expect(parseCpuTimeSeconds("183:35.85")).toBeCloseTo(11_015.85, 5);
    expect(parseCpuTimeSeconds("00:01:34")).toBe(94);
    expect(parseCpuTimeSeconds("2-01:00:05")).toBe(2 * 86_400 + 3_605);
    expect(parseCpuTimeSeconds("nope")).toBeNull();
  });

  it("reads kernel names that contain spaces", () => {
    const names = parsePsUcomm("  101 Google Chrome He\n  202 zsh\n");
    expect(names.get(101)).toBe("Google Chrome He");
    expect(names.get(202)).toBe("zsh");
  });

  it("steps past transient /bin/sh hook wrappers to resolve the host Claude PID", () => {
    const nowMs = 1_700_000_000_000;
    const resolved = resolveHookHostAgentPid({
      ppid: 5002,
      nowMs,
      queryPid: (pid) => {
        if (pid === 5002) {
          return {
            pid: 5002,
            ppid: 5000,
            elapsedSeconds: 1,
            args: "/bin/sh -c '/usr/local/bin/node' '/path/hook-session-start.mjs' --seorak-hook-path=abc",
          };
        }
        if (pid === 5000) {
          return {
            pid: 5000,
            ppid: 1200,
            elapsedSeconds: 600,
            args: "claude --dangerously-skip-permissions",
          };
        }
        return null;
      },
    });

    expect(resolved).toEqual({
      pid: 5000,
      startedAtMs: nowMs - 600_000,
    });
    expect(sameProcessInstance(5000, nowMs - 600_000, 5000, nowMs - 601_000)).toBe(true);
    // Reused PID hours later must NOT match.
    expect(sameProcessInstance(5000, nowMs - 600_000, 5000, nowMs + 7_200_000)).toBe(false);
  });

  it("parses NUL-delimited lsof cwd and open-file outputs cleanly", () => {
    const cwdOut = [
      "p4011\0fcwd\0n/Users/dev/work/alpha\0",
      "p2609\0fcwd\0n/\0",
      "p8001\0fcwd\0n/Users/dev/work/beta/packages/sub\0",
    ].join("\n");
    const cwds = parseLsofCwdOutput(cwdOut);
    expect(cwds.get(4011)).toBe("/Users/dev/work/alpha");
    expect(cwds.has(2609)).toBe(false);
    expect(cwds.get(8001)).toBe("/Users/dev/work/beta/packages/sub");

    const openOut = "p6100\0n/Users/dev/.codex/sessions/2026/11/14/rollout-1.jsonl\0";
    const files = parseLsofOpenFilesOutput(openOut);
    expect([...(files.get("/Users/dev/.codex/sessions/2026/11/14/rollout-1.jsonl") ?? [])]).toEqual([
      6100,
    ]);
  });

  it("reads the names lsof escapes under LC_ALL=C, as the daemon runs it", () => {
    const cafe = "/Users/dev/Caf\\xc3\\xa9";
    const cwds = parseLsofCwdOutput([
      `p4011\0fcwd\0n${cafe}/app\0`,
      "p4012\0fcwd\0n/Users/dev/a\\\\b\0",
      // More carets than anybody can tell apart: this name is unknown, the next is not.
      `p4013\0fcwd\0n/Users/dev/${"^A".repeat(9)}\0`,
      "p4014\0fcwd\0n/Users/dev/plain\0",
    ].join("\n"));
    expect([...cwds]).toEqual([
      [4011, "/Users/dev/Caf\u00e9/app"],
      [4012, "/Users/dev/a\\b"],
      [4014, "/Users/dev/plain"],
    ]);

    const files = parseLsofOpenFilesOutput(`p6100\0n${cafe}/rollout-1.jsonl\0`);
    expect([...files]).toEqual([["/Users/dev/Caf\u00e9/rollout-1.jsonl", new Set([6100])]]);
  });

  it("observes nothing on the first tick and after a gap, rather than guessing CPU", async () => {
    const t0 = Date.parse("2026-11-14T03:00:00.000Z");
    const ref = {
      rows: [
        { pid: 9000, ppid: 1, cpu: 9_000, rssKiB: 1_000, etime: "01:00:00", ucomm: "ollama", args: "/opt/homebrew/bin/ollama serve" },
      ] as Row[],
    };
    const observer = observerWith(ref);
    const tick = (nowMs: number) =>
      observer.observeTick({ nowMs, activeSessions: [], sessionPids: [], maxGapSeconds: 120 });

    expect(await tick(t0)).toBeNull();
    ref.rows = [{ ...ref.rows[0]!, cpu: 9_060, etime: "01:00:15" }];
    const second = await tick(t0 + 15_000);
    expect(second!.unattributedCoreSeconds).toBeCloseTo(60, 5);
    expect(second!.unattributedCores).toBeCloseTo(4, 5);

    // The laptop slept for an hour: nobody watched, so nothing is claimed.
    ref.rows = [{ ...ref.rows[0]!, cpu: 12_000, etime: "02:00:15" }];
    expect(await tick(t0 + 15_000 + 3_600_000)).toBeNull();
    ref.rows = [{ ...ref.rows[0]!, cpu: 12_030, etime: "02:00:30" }];
    expect((await tick(t0 + 30_000 + 3_600_000))!.unattributedCoreSeconds).toBeCloseTo(30, 5);
  });

  it("lets other work run while ps has not answered", async () => {
    let answer: (rows: PsRow[]) => void = () => {};
    const observer = observerWith({ rows: [] }, {
      runPsSnapshot: () => new Promise((resolve) => (answer = resolve)),
    });
    let settled = false;
    const tick = observer
      .observeTick({ nowMs: Date.now(), activeSessions: [], sessionPids: [] })
      .finally(() => (settled = true));

    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    answer([]);
    expect(await tick).toBeNull();
  });

  it("dates a tick when ps answers, so a slow ps does not skew the cores it reports", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2026-11-14T07:00:00.000Z");
    const startedAtMs = t0 - 60_000;
    let psTakesMs = 0;
    const observer = observerWith({ rows: [] }, {
      // One process that has held four cores since it started.
      runPsSnapshot: async () => {
        vi.setSystemTime(Date.now() + psTakesMs);
        const ranSeconds = (Date.now() - startedAtMs) / 1_000;
        const etime = `${Math.floor(ranSeconds / 60)}:${String(ranSeconds % 60).padStart(2, "0")}`;
        return psRows([
          { pid: 9000, ppid: 1, cpu: 4 * ranSeconds, rssKiB: 1_000, etime, ucomm: "ollama", args: "ollama serve" },
        ]);
      },
    });
    const tickAt = (atMs: number) => {
      vi.setSystemTime(atMs);
      return observer.observeTick({ activeSessions: [], sessionPids: [] });
    };
    expect(await tickAt(t0)).toBeNull();

    psTakesMs = 3_000;
    const slow = await tickAt(t0 + 15_000);
    expect(slow).toMatchObject({ observedAtMs: t0 + 18_000, dtSeconds: 18, unattributedCores: 4 });
    expect(slow!.processes[0]!.startedAtMs).toBe(startedAtMs);

    // The next interval starts where that answer left off.
    psTakesMs = 0;
    expect(await tickAt(t0 + 30_000)).toMatchObject({ dtSeconds: 12, unattributedCores: 4 });
  });

  it("dates a tick by when ps looked, so an event loop that was held does not skew the cores", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2026-11-14T07:00:00.000Z");
    const startedAtMs = t0 - 60_000;
    let psTakesMs = 0;
    let heldMs = 0;
    let loopBusyMs = 0;
    const observer = observerWith({ rows: [] }, {
      selfStartedAtMs: startedAtMs,
      loopBusyMs: () => loopBusyMs,
      // This process, and one that has held four cores since the same moment.
      runPsSnapshot: async () => {
        const beganSeconds = (Date.now() - startedAtMs) / 1_000;
        vi.setSystemTime(Date.now() + psTakesMs);
        const ranSeconds = (Date.now() - startedAtMs) / 1_000;
        // The one of Linux says how long each process ran when it began to look at them.
        const etime = `${Math.floor(beganSeconds / 60)}:${String(beganSeconds % 60).padStart(2, "0")}`;
        const row = { ppid: 1, rssKiB: 1_000, etime };
        const rows = psRows([
          { ...row, pid: 9000, cpu: 4 * ranSeconds, ucomm: "ollama", args: "ollama serve" },
          { ...row, pid: 99999, cpu: 1, ucomm: "node", args: "node daemon.mjs" },
        ]);
        vi.setSystemTime(Date.now() + heldMs);
        loopBusyMs += 20 + heldMs;
        return rows;
      },
    });
    const tickAt = (atMs: number) => {
      vi.setSystemTime(atMs);
      return observer.observeTick({ activeSessions: [], sessionPids: [] });
    };
    expect(await tickAt(t0)).toBeNull();

    heldMs = 4_000;
    const held = await tickAt(t0 + 15_000);
    expect(held).toMatchObject({ observedAtMs: t0 + 15_000, dtSeconds: 15, unattributedCores: 4 });
    expect(held!.processes.map((row) => row.pid)).toEqual([9000]);

    // The next interval is not short of the time that the answer lay unread.
    heldMs = 0;
    expect(await tickAt(t0 + 30_000)).toMatchObject({ dtSeconds: 15, unattributedCores: 4 });

    // A slow ps with an event loop that was free: its answer is read at once.
    psTakesMs = 2_000;
    expect(await tickAt(t0 + 45_000)).toMatchObject({ dtSeconds: 17, unattributedCores: 4 });
  });

  it("observes the same whether its probes answer at once or later", async () => {
    const t0 = Date.parse("2026-11-14T06:00:00.000Z");
    const rollout = "/Users/dev/.codex/sessions/rollout-9.jsonl";
    const session = {
      sessionId: "sess-codex-9",
      agent: "codex",
      repoId: REPO_ALPHA,
      project: "alpha",
      startedAtMs: t0 - 600_000,
      endedAtMs: null,
    };
    const codex: Row = { pid: 6100, ppid: 1, cpu: 50, rssKiB: 140_000, etime: "10:00", ucomm: "codex", args: "codex" };
    const pytest: Row = { pid: 7001, ppid: 1, cpu: 10, rssKiB: 600_000, etime: "00:20", ucomm: "python3", args: "python3 -m pytest" };
    const ref = { rows: [codex, pytest] };
    const ps = () => psRows(ref.rows);
    const load = () => ({ load1m: 20, load5m: 10, load15m: 5, swapUsedBytes: 1, swapTotalBytes: 2 });
    const openFiles = () => new Map([[rollout, new Set([6100])]]);
    const cwds = (pids: readonly number[]) => new Map(pids.map((pid) => [pid, "/work/beta"]));

    const observe = async (probes: Partial<MachineObserverDeps>) => {
      const observer = observerWith(ref, {
        readActiveCodexRolloutPaths: () => new Map([[session.sessionId, rollout]]),
        ...probes,
      });
      const tick = { activeSessions: [session], sessionPids: [] };
      ref.rows = [codex, pytest];
      expect(await observer.observeTick({ ...tick, nowMs: t0 })).toBeNull();
      ref.rows = [{ ...codex, cpu: 53 }, { ...pytest, cpu: 40 }];
      return observer.observeTick({ ...tick, nowMs: t0 + 15_000 });
    };
    const atOnce = await observe({
      sampleLoadAndSwap: load,
      runPsSnapshot: ps,
      lookupOpenFilePids: openFiles,
      lookupProcessCwds: cwds,
    });
    // Each of the four answers is in the observation.
    expect(atOnce).toMatchObject({
      load1m: 20,
      discoveredSessionPids: [{ pid: 6100, source: "rollout-fd" }],
      byProject: [
        { project: "alpha", loggedCoreSeconds: 3 },
        { project: "beta", unloggedCoreSeconds: 30 },
      ],
    });
    expect(
      await observe({
        sampleLoadAndSwap: later(load),
        runPsSnapshot: later(ps),
        lookupOpenFilePids: later(openFiles),
        lookupProcessCwds: later(cwds),
      }),
    ).toEqual(atOnce);
  });

  it("asks again next tick for a folder lsof did not answer for, and not for one it could not find", async () => {
    const t0 = Date.parse("2026-11-14T08:00:00.000Z");
    // Two suites, one holding two cores and one holding one, `n` ticks in.
    const rowsAt = (n: number): Row[] =>
      [7001, 7002].map((pid, index) => ({
        pid,
        ppid: 1,
        cpu: (index === 0 ? 30 : 15) * n,
        rssKiB: 1_000,
        etime: `30:${String(15 * n).padStart(2, "0")}`,
        ucomm: "python3",
        args: "python3 -m pytest",
      }));
    const ref = { rows: rowsAt(0) };
    const asked: number[][] = [];
    const answers: (Map<number, string> | null)[] = [null, new Map([[7001, "/work/alpha"]])];
    const observer = observerWith(ref, {
      lookupProcessCwds: (pids) => {
        asked.push([...pids]);
        return answers.shift() ?? null;
      },
    });
    const tick = (n: number) => {
      ref.rows = rowsAt(n);
      return observer.observeTick({ nowMs: t0 + n * 15_000, activeSessions: [], sessionPids: [] });
    };
    await tick(0);

    // Nobody answered: both processes' work is counted, and neither is placed.
    expect(await tick(1)).toMatchObject({ byProject: [], unattributedCoreSeconds: 45 });
    const placed = {
      byProject: [{ project: "alpha", unloggedCoreSeconds: 30 }],
      unattributedCoreSeconds: 15,
    };
    expect(await tick(2)).toMatchObject(placed);
    expect(await tick(3)).toMatchObject(placed);
    expect(asked).toEqual([[7001, 7002], [7001, 7002]]);
  });

  it("joins descendant worker pools to logged sessions, preserves reparented children, and counts unlogged load honestly", async () => {
    const t0 = Date.parse("2026-11-14T03:19:45.000Z");
    const t1 = t0 + 15_000;
    const longLived: Row[] = [
      { pid: 1, ppid: 0, cpu: 100, rssKiB: 20_000, etime: "10:00:00", ucomm: "launchd", args: "/sbin/launchd" },
      { pid: 4000, ppid: 1000, cpu: 100, rssKiB: 180_000, etime: "24:45", ucomm: "claude", args: "claude -p 'DO_NOT_CAPTURE_THIS_PROMPT'" },
      { pid: 6100, ppid: 1000, cpu: 50, rssKiB: 140_000, etime: "14:45", ucomm: "codex", args: "codex" },
      { pid: 2609, ppid: 1, cpu: 1_000, rssKiB: 220_000, etime: "01:59:45", ucomm: "Antigravity", args: "/Applications/Antigravity.app/Contents/MacOS/Antigravity" },
      { pid: 2706, ppid: 2609, cpu: 5_000, rssKiB: 440_000, etime: "01:59:45", ucomm: "Antigravity Hel", args: "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (GPU).app/Contents/MacOS/Antigravity Helper (GPU) --type=gpu-process" },
      { pid: 9000, ppid: 1, cpu: 9_000, rssKiB: 8_388_608, etime: "59:45", ucomm: "ollama", args: "ollama serve" },
    ];
    const ref = { rows: longLived };
    const observer = observerWith(ref, {
      readActiveCodexRolloutPaths: () =>
        new Map([["sess-codex-1", "/Users/dev/.codex/sessions/rollout-1.jsonl"]]),
      lookupOpenFilePids: () =>
        new Map([["/Users/dev/.codex/sessions/rollout-1.jsonl", new Set([6100])]]),
      lookupProcessCwds: (pids) => {
        const out = new Map<number, string>();
        if (pids.includes(7001)) out.set(7001, "/work/beta/subpkg");
        return out;
      },
    });

    const activeSessions = [
      {
        sessionId: "sess-claude-1",
        agent: "claude-code",
        repoId: REPO_ALPHA,
        project: "alpha",
        startedAtMs: t1 - 25 * 60_000,
        endedAtMs: null,
      },
      {
        sessionId: "sess-codex-1",
        agent: "codex",
        repoId: REPO_BETA,
        project: "beta",
        startedAtMs: t1 - 15 * 60_000,
        endedAtMs: null,
      },
    ];
    const sessionPids = [
      {
        sessionId: "sess-claude-1",
        pid: 4000,
        startedAtMs: t1 - 25 * 60_000,
        source: "hook" as const,
      },
    ];

    expect(await observer.observeTick({ nowMs: t0, activeSessions, sessionPids })).toBeNull();

    ref.rows = [
      { ...longLived[0]!, cpu: 100.03, etime: "10:00:15" },
      { ...longLived[1]!, cpu: 100.6, etime: "25:00" },
      // Started after the baseline tick, so every CPU second they hold is this interval's.
      { pid: 4010, ppid: 4000, cpu: 0, rssKiB: 4_000, etime: "00:10", ucomm: "zsh", args: "/bin/zsh -c python3 -m unittest" },
      { pid: 4011, ppid: 4010, cpu: 2, rssKiB: 90_000, etime: "00:10", ucomm: "python3", args: "python3 -m unittest discover" },
      { pid: 4012, ppid: 4011, cpu: 58.5, rssKiB: 900_000, etime: "00:09", ucomm: "python3", args: "python3 -c 'from multiprocessing.spawn import spawn_main'" },
      { pid: 4013, ppid: 4011, cpu: 58.5, rssKiB: 950_000, etime: "00:09", ucomm: "python3", args: "python3 -c 'from multiprocessing.spawn import spawn_main'" },
      { ...longLived[2]!, cpu: 50.75, etime: "15:00" },
      { pid: 6110, ppid: 6100, cpu: 52.5, rssKiB: 520_000, etime: "00:08", ucomm: "node", args: "node /work/beta/node_modules/.bin/vitest run" },
      { ...longLived[3]!, cpu: 1_000.3, etime: "02:00:00" },
      { ...longLived[4]!, cpu: 5_021, etime: "02:00:00" },
      { pid: 7001, ppid: 2609, cpu: 33, rssKiB: 600_000, etime: "00:12", ucomm: "python3", args: "python3 -m pytest tests/numerical" },
      { ...longLived[5]!, cpu: 9_060, etime: "01:00:00" },
    ];
    const tick1 = await observer.observeTick({ nowMs: t1, activeSessions, sessionPids });

    expect(tick1).not.toBeNull();
    expect(tick1!.saturated).toBe(true);
    expect(tick1!.discoveredSessionPids).toEqual([
      expect.objectContaining({ sessionId: "sess-codex-1", pid: 6100, source: "rollout-fd" }),
    ]);

    // Alpha: claude 0.6 + unittest leader 2 + two workers 58.5 each, over 15 s.
    const alpha = tick1!.byProject.find((p) => p.repoId === REPO_ALPHA)!;
    expect(alpha.loggedCoreSeconds).toBeCloseTo(119.6, 5);
    expect(alpha.loggedCores).toBeCloseTo(119.6 / 15, 5);
    expect(alpha.unloggedCores).toBe(0);

    // Beta: Codex's logged tree AND an unlogged pytest an IDE started there.
    const beta = tick1!.byProject.find((p) => p.repoId === REPO_BETA)!;
    expect(beta.loggedCores).toBeCloseTo(3.55, 5);
    expect(beta.unloggedCores).toBeCloseTo(2.2, 5);

    // Outside every repo: Antigravity (0.3 + 21) and ollama (60). launchd is pid 1.
    expect(tick1!.unattributedCoreSeconds).toBeCloseTo(81.3, 5);

    // Agent slices are logged sessions only, never Antigravity or ollama.
    expect(tick1!.byAgent.map((a) => a.agent).sort()).toEqual(["claude-code", "codex"]);

    const unittestCmd = tick1!.heavyCommands.find((c) => c.command === "python:unittest")!;
    expect(unittestCmd).toMatchObject({
      leaderPid: 4011,
      sessionId: "sess-claude-1",
      agent: "claude-code",
      repoId: REPO_ALPHA,
      project: "alpha",
      startedIntoFullMachine: true,
      ranDuringSaturation: true,
    });
    expect(unittestCmd.peakCores).toBeCloseTo(119 / 15, 5);

    // Only the suites that just started count as starting into a full machine;
    // the hour-old ollama and the two-hour-old GPU helper are recorded, not "new".
    expect(tick1!.newlyStartedHeavyCommands.map((c) => c.command).sort()).toEqual([
      "python:pytest",
      "python:unittest",
      "vitest",
    ]);
    const ollama = tick1!.heavyCommands.find((c) => c.command === "ollama")!;
    expect(ollama).toMatchObject({ startedIntoFullMachine: false, load1mAtStart: null, repoId: null });
    expect(tick1!.heavyCommands.find((c) => c.command === "antigravity:gpu")).toBeDefined();

    // Tick 2: the intermediate shell exited and 4011 reparented to pid 1. The
    // sticky join keeps the suite on the Claude session.
    ref.rows = [
      { ...longLived[1]!, cpu: 100.9, etime: "25:15" },
      { pid: 4011, ppid: 1, cpu: 2.3, rssKiB: 90_000, etime: "00:25", ucomm: "python3", args: "python3 -m unittest discover" },
      { pid: 4012, ppid: 4011, cpu: 118.5, rssKiB: 900_000, etime: "00:24", ucomm: "python3", args: "python3 -c 'worker'" },
      { pid: 4013, ppid: 4011, cpu: 118.5, rssKiB: 950_000, etime: "00:24", ucomm: "python3", args: "python3 -c 'worker'" },
    ];
    const tick2 = await observer.observeTick({ nowMs: t1 + 15_000, activeSessions, sessionPids });
    const alpha2 = tick2!.byProject.find((p) => p.repoId === REPO_ALPHA)!;
    expect(alpha2.loggedCores).toBeCloseTo(8.04, 5);
    expect(alpha2.repoId).not.toBe(NON_REPO_PROJECT_ID);

    // Tick 3: the suite exited; its run closes at the last time it was seen.
    ref.rows = [{ ...longLived[1]!, cpu: 101, etime: "25:30" }];
    const tick3 = await observer.observeTick({ nowMs: t1 + 30_000, activeSessions, sessionPids });
    const closed = tick3!.heavyCommands.find((c) => c.command === "python:unittest")!;
    expect(closed.endedAtMs).toBe(t1 + 15_000);
    expect(closed.coreSeconds).toBeCloseTo(119 + 120.3, 5);
  });

  it("binds an unbound Claude session to the one claude process in its repo, and never guesses between two", async () => {
    const t0 = Date.parse("2026-11-14T04:00:00.000Z");
    const claudeRow = (pid: number, cpu: number): Row => ({
      pid,
      ppid: 1000,
      cpu,
      rssKiB: 100_000,
      etime: "30:00",
      ucomm: "claude",
      args: "/Users/me/Library/Application Support/Claude/claude-code/2.1.330/abc/claude.app/Contents/MacOS/claude --output-format stream-json",
    });
    const session = {
      sessionId: "sess-old",
      agent: "claude-code",
      repoId: REPO_ALPHA,
      project: "alpha",
      startedAtMs: t0 - 30 * 60_000,
      endedAtMs: null,
    };

    const single = { rows: [claudeRow(5000, 10)] };
    const observer = observerWith(single, {
      lookupProcessCwds: (pids) => new Map(pids.map((pid) => [pid, "/work/alpha"])),
    });
    await observer.observeTick({ nowMs: t0, activeSessions: [session], sessionPids: [] });
    single.rows = [claudeRow(5000, 11)];
    const bound = await observer.observeTick({ nowMs: t0 + 15_000, activeSessions: [session], sessionPids: [] });
    expect(bound!.discoveredSessionPids).toEqual([
      expect.objectContaining({ sessionId: "sess-old", pid: 5000, source: "proc-cwd" }),
    ]);

    const two = { rows: [claudeRow(5000, 10), claudeRow(5001, 10)] };
    const ambiguous = observerWith(two, {
      lookupProcessCwds: (pids) => new Map(pids.map((pid) => [pid, "/work/alpha"])),
    });
    await ambiguous.observeTick({ nowMs: t0, activeSessions: [session], sessionPids: [] });
    two.rows = [claudeRow(5000, 11), claudeRow(5001, 11)];
    const tick = await ambiguous.observeTick({ nowMs: t0 + 15_000, activeSessions: [session], sessionPids: [] });
    expect(tick!.discoveredSessionPids).toEqual([]);
    // Unjoined, both still count as load in the repo they run in.
    expect(tick!.byProject.find((p) => p.repoId === REPO_ALPHA)!.unloggedCoreSeconds).toBeCloseTo(2, 5);
    expect(tick!.byAgent).toEqual([]);
  });

  it("folds an unanchored repo found through the git fallback into Outside a repo, as the overview does", async () => {
    const t0 = Date.parse("2026-11-14T05:00:00.000Z");
    const ledger: RepoIdentityLedger = {
      ...LEDGER,
      entries: [
        ...LEDGER.entries,
        {
          repoId: REPO_NEVER,
          repoLabel: "private",
          origins: [],
          toplevels: [],
        },
      ],
    };
    const ref = {
      rows: [{ pid: 8000, ppid: 1, cpu: 0, rssKiB: 10_000, etime: "00:01", ucomm: "cargo", args: "cargo build" }] as Row[],
    };
    const observer = observerWith(ref, {
      loadLedger: () => ledger,
      lookupProcessCwds: () => new Map([[8000, "/secret/private/src"]]),
      pathExists: (path) => path === "/secret/private/.git",
      resolveGitDirIdentity: () => ({ repoId: REPO_NEVER, repoLabel: "private" }),
    });
    await observer.observeTick({ nowMs: t0, activeSessions: [], sessionPids: [] });
    ref.rows = [{ ...ref.rows[0]!, cpu: 30, etime: "00:16" }];
    const tick = await observer.observeTick({ nowMs: t0 + 15_000, activeSessions: [], sessionPids: [] });
    expect(tick!.byProject.map((p) => [p.repoId, p.project, p.unloggedCoreSeconds])).toEqual([
      [NON_REPO_PROJECT_ID, "Outside a repo", 30],
    ]);
    expect(tick!.heavyCommands[0]).toMatchObject({
      command: "cargo:build",
      repoId: NON_REPO_PROJECT_ID,
    });
  });
});
