/**
 * The machine tick's tools. runCapture is stood in for, so the darwin questions
 * run anywhere and each test decides what a tool answers, except in the one test
 * that runs the real `ps` and those that put a script in its place.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLocalMachineHourState } from "../src/local-machine-store.ts";
import { readLocalSettings } from "../src/local-plane/settings.ts";
import { MachineDaemonSampler } from "../src/machine-daemon.ts";
import { MachineProcessObserver } from "../src/machine-observer.ts";
import {
  readLsof,
  readPs,
  sampleHardware,
  sampleLoadAndSwap,
  sampleMemory,
} from "../src/machine-sampling.ts";
import type { CaptureOptions, CaptureResult } from "../src/resources/platform/exec.ts";

interface ToolCall {
  command: string;
  options: CaptureOptions;
}

const tools = vi.hoisted(() => ({
  /** What each tool answers, by the start of its command line; null when it never does. */
  answers: null as Record<string, { status: number | null; stdout: string } | null> | null,
  /** The file that runs in place of any tool, when the real `runCapture` runs. */
  named: null as string | null,
  calls: [] as { command: string; options: object }[],
  /** The hardware profile this process remembers, which each test starts without. */
  remembered: undefined as object | null | undefined,
  /** The command line that is running when the daemon is told to stop. */
  stopAt: null as string | null,
  stop: new AbortController(),
}));

/** What `spawn` answers in place of a process, when a test sets it. */
const spawned = vi.hoisted(() => ({ child: null as object | null }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: (...args: []) => spawned.child ?? (actual.spawn as Function)(...args) };
});

vi.mock("../src/resources/platform/exec.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/resources/platform/exec.ts")>();
  return {
    ...actual,
    runCapture: async (
      file: string,
      args: readonly string[],
      options: CaptureOptions,
    ): Promise<CaptureResult | null> => {
      if (tools.answers === null) return actual.runCapture(tools.named ?? file, args, options);
      if (options.signal?.aborted) return null;
      const command = [file, ...args].join(" ");
      tools.calls.push({ command, options });
      if (command === tools.stopAt) {
        tools.stop.abort();
        if (!options.signal?.aborted) throw new Error(`cannot be stopped: ${command}`);
        return null;
      }
      const known = Object.keys(tools.answers).find((start) => command.startsWith(start));
      if (known === undefined) throw new Error(`unexpected tool: ${command}`);
      return tools.answers[known]!;
    },
  };
});

vi.mock("../src/machine-hardware.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/machine-hardware.ts")>()),
  rememberedMachineHardwareProfile: () => tools.remembered,
  rememberMachineHardwareProfile: (profile: object | null) => {
    tools.remembered = profile;
  },
}));

const printed = (stdout: string, status = 0): CaptureResult => ({ status, stdout });
const calls = (): ToolCall[] => tools.calls as ToolCall[];

const PS_OPTIONS = {
  timeoutMs: 3_000,
  maxBytes: 8 * 1024 * 1024,
  searchOwnPath: true,
  onMissing: expect.any(Function),
};

const VM_STAT = [
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
  "Pages free:                               1000.",
  "Pages inactive:                           2000.",
  "Pages speculative:                         500.",
  "Pages occupied by compressor:              300.",
].join("\n");

beforeEach(() => {
  tools.answers = {};
  tools.calls = [];
  tools.named = null;
  tools.remembered = undefined;
  tools.stopAt = null;
  tools.stop = new AbortController();
});

afterEach(() => {
  tools.answers = null;
});

describe("readPs", () => {
  it("lists every process, within 3 s and 8 MiB", async () => {
    tools.answers = { ps: printed("1 launchd\n") };
    expect(await readPs("pid=,ucomm=")).toBe("1 launchd\n");
    expect(calls()).toEqual([
      { command: "ps -axo pid=,ucomm=", options: PS_OPTIONS },
    ]);
  });

  it.each([
    ["it did not answer", null],
    ["it failed", printed("1 launchd\n", 1)],
  ])("has no table when %s", async (_why, answer) => {
    tools.answers = { ps: answer };
    expect(await readPs("pid=,ucomm=")).toBeNull();
  });
});

describe("readLsof", () => {
  it("keeps what lsof found when it exits 1 over something it did not", async () => {
    tools.answers = { lsof: printed("p7\0fcwd\0n/work\0", 1) };
    expect(await readLsof(["-p", "7,8"], 1024)).toBe("p7\0fcwd\0n/work\0");
    expect(calls()).toEqual([
      { command: "lsof -p 7,8", options: { timeoutMs: 2_000, maxBytes: 1024, searchOwnPath: true } },
    ]);
  });

  it("tells no answer from an empty one", async () => {
    tools.answers = { lsof: null };
    expect(await readLsof(["-p", "7"], 1024)).toBeNull();
    tools.answers = { lsof: printed("", 1) };
    expect(await readLsof(["-p", "7"], 1024)).toBe("");
  });
});

describe("sampleLoadAndSwap", () => {
  it("reads darwin's swap from sysctl", async () => {
    tools.answers = { sysctl: printed("total = 2048.00M  used = 512.00M  free = 1536.00M\n") };
    expect(await sampleLoadAndSwap(undefined, "darwin")).toMatchObject({
      load1m: expect.any(Number),
      swapUsedBytes: 512 * 1024 ** 2,
      swapTotalBytes: 2_048 * 1024 ** 2,
    });
    expect(calls()).toEqual([
      { command: "sysctl -n vm.swapusage", options: { timeoutMs: 2_000, maxBytes: 64 * 1024, searchOwnPath: true } },
    ]);
  });

  it("leaves swap null, not zero, when sysctl does not answer", async () => {
    tools.answers = { sysctl: null };
    expect(await sampleLoadAndSwap(undefined, "darwin")).toMatchObject({
      load1m: expect.any(Number),
      swapUsedBytes: null,
      swapTotalBytes: null,
    });
  });

  it("runs no tool on linux and has no load on win32", async () => {
    expect(await sampleLoadAndSwap(undefined, "linux")).toMatchObject({ load1m: expect.any(Number) });
    expect(await sampleLoadAndSwap(undefined, "win32")).toBeNull();
    expect(calls()).toEqual([]);
  });
});

describe("sampleHardware", () => {
  const BRAND = "sysctl -n machdep.cpu.brand_string";
  const MAC = {
    [BRAND]: printed("Apple M0 Test\n"),
    "sysctl -n hw.physicalcpu hw.logicalcpu hw.memsize": printed("18\n18\n68719476736\n"),
    "sysctl -n hw.": printed("1\n"),
  };
  // No chip that exists: without an answer the name comes from the machine that runs the test.
  const PROFILE = { chip: "Apple M0 Test", physicalCores: 18, logicalCores: 18, memoryBytes: 64 * 1024 ** 3 };

  it("asks sysctl once in the life of the process", async () => {
    tools.answers = MAC;
    expect(await sampleHardware(undefined, "darwin")).toMatchObject(PROFILE);
    const asked = calls().length;
    expect(calls().every(({ command }) => command.startsWith("sysctl -n "))).toBe(true);
    expect(await sampleHardware(undefined, "darwin")).toMatchObject(PROFILE);
    expect(calls()).toHaveLength(asked);
  });

  it("answers with what it has when a tool did not answer, and asks again next time", async () => {
    tools.answers = { ...MAC, [BRAND]: null };
    expect(await sampleHardware(undefined, "darwin")).toMatchObject({ ...PROFILE, chip: expect.not.stringContaining("M0 Test") });
    tools.answers = MAC;
    expect(await sampleHardware(undefined, "darwin")).toMatchObject(PROFILE);
  });

  it("does not ask again what a tool refused to say", async () => {
    tools.answers = { ...MAC, [BRAND]: printed("", 1) };
    await sampleHardware(undefined, "darwin");
    expect(tools.remembered).toMatchObject({ logicalCores: 18 });
  });

  it("remembers nothing of a reading that was told to stop", async () => {
    tools.answers = MAC;
    tools.stopAt = BRAND;
    await sampleHardware(tools.stop.signal, "darwin");
    expect(tools.remembered).toBeUndefined();
  });
});

describe("sampleMemory", () => {
  it("reads darwin's pages from vm_stat and its pressure from sysctl", async () => {
    tools.answers = { vm_stat: printed(VM_STAT), sysctl: printed("2\n") };
    expect(await sampleMemory(undefined, "darwin")).toMatchObject({
      availableBytes: 3_500 * 16_384,
      compressedBytes: 300 * 16_384,
      pressure: "warn",
    });
    expect(calls()).toEqual([
      { command: "vm_stat", options: { timeoutMs: 2_000, maxBytes: 64 * 1024, searchOwnPath: true } },
      {
        command: "sysctl -n kern.memorystatus_vm_pressure_level",
        options: { timeoutMs: 2_000, maxBytes: 64 * 1024, searchOwnPath: true },
      },
    ]);
  });

  it("leaves what neither tool answered null", async () => {
    tools.answers = { vm_stat: null, sysctl: null };
    expect(await sampleMemory(undefined, "darwin")).toMatchObject({
      totalBytes: expect.any(Number),
      availableBytes: null,
      compressedBytes: null,
      pressure: null,
    });
  });

  it("runs no tool on linux", async () => {
    expect(await sampleMemory(undefined, "linux")).toMatchObject({ totalBytes: expect.any(Number) });
    expect(calls()).toEqual([]);
  });
});

describe("MachineProcessObserver with its own probes", () => {
  const HARDWARE = {
    chip: null,
    logicalCores: 8,
    physicalCores: 8,
    memoryBytes: 16 * 1024 ** 3,
    platform: "darwin" as const,
    arch: "arm64",
  };
  const observerOnDarwin = () =>
    new MachineProcessObserver({
      platform: () => "darwin",
      selfPid: 99_999,
      readHardware: () => HARDWARE,
      sampleLoadAndSwap: (signal) => sampleLoadAndSwap(signal, "darwin"),
      readActiveCodexRolloutPaths: () => new Map([["codex-1", "/codex/rollout-1.jsonl"]]),
      loadLedger: () => ({
        version: 2,
        entries: [
          {
            repoId: "a".repeat(64),
            repoLabel: "alpha",
            rootKey: "1",
            origins: [],
            toplevels: ["/work/alpha"],
          },
        ],
      }),
    });
  const codexSession = {
    sessionId: "codex-1",
    agent: "codex",
    repoId: "b".repeat(64),
    project: "beta",
    startedAtMs: 0,
    endedAtMs: null,
  };
  const table = (cpuSeconds: number) =>
    printed(`700 1 0:${cpuSeconds}.00 1000 10:00 pytest\n800 1 0:01.00 1000 10:00 codex\n`);

  const answersOnDarwin = () => ({
    "sysctl -n vm.swapusage": printed("total = 0.00M  used = 0.00M  free = 0.00M\n"),
    "ps -axo pid=,ucomm=": printed("700 python3\n800 codex\n"),
    "ps -axo pid=,ppid=": table(10),
    "lsof -n -P -F0pn": printed("p800\0n/codex/rollout-1.jsonl\0"),
    "lsof -n -P -a -d cwd": printed("p700\0fcwd\0n/work/alpha\0"),
  });

  it("asks ps and lsof on darwin what it always asked, within the same limits", async () => {
    const observer = observerOnDarwin();
    tools.answers = answersOnDarwin();
    const tick = { activeSessions: [codexSession], sessionPids: [] };
    expect(await observer.observeTick({ ...tick, nowMs: 1_000_000 })).toBeNull();
    tools.calls = [];
    tools.answers["ps -axo pid=,ppid="] = table(40);
    const observed = await observer.observeTick({ ...tick, nowMs: 1_015_000 });

    expect(observed).toMatchObject({
      discoveredSessionPids: [{ sessionId: "codex-1", pid: 800, source: "rollout-fd" }],
    });
    expect(observed!.byProject.find((slice) => slice.project === "alpha")).toMatchObject({
      unloggedCoreSeconds: 30,
    });
    expect(calls()).toEqual([
      { command: "sysctl -n vm.swapusage", options: { timeoutMs: 2_000, maxBytes: 64 * 1024, searchOwnPath: true } },
      { command: "ps -axo pid=,ucomm=", options: PS_OPTIONS },
      { command: "ps -axo pid=,ppid=,time=,rss=,etime=,args=", options: PS_OPTIONS },
      {
        command: "lsof -n -P -F0pn -- /codex/rollout-1.jsonl",
        options: { timeoutMs: 2_000, maxBytes: 512 * 1024, searchOwnPath: true },
      },
      {
        command: "lsof -n -P -a -d cwd -F0n -p 700",
        options: { timeoutMs: 2_000, maxBytes: 1024 * 1024, searchOwnPath: true },
      },
    ]);
  });

  it.each([
    "sysctl -n vm.swapusage",
    "ps -axo pid=,ucomm=",
    "ps -axo pid=,ppid=,time=,rss=,etime=,args=",
    "lsof -n -P -F0pn -- /codex/rollout-1.jsonl",
    "lsof -n -P -a -d cwd -F0n -p 700",
  ])("starts no other tool when it is told to stop during %s", async (command) => {
    const observer = observerOnDarwin();
    tools.answers = answersOnDarwin();
    const tick = { activeSessions: [codexSession], sessionPids: [], signal: tools.stop.signal };
    await observer.observeTick({ ...tick, nowMs: 1_000_000 });
    tools.calls = [];
    tools.answers["ps -axo pid=,ppid="] = table(40);
    tools.stopAt = command;
    await observer.observeTick({ ...tick, nowMs: 1_015_000 });
    expect(calls().at(-1)?.command).toBe(command);
  });

  it("counts work it cannot place when lsof does not answer", async () => {
    const observer = observerOnDarwin();
    tools.answers = {
      sysctl: null,
      "ps -axo pid=,ucomm=": printed(""),
      "ps -axo pid=,ppid=": table(10),
      lsof: null,
    };
    const tick = { activeSessions: [codexSession], sessionPids: [] };
    await observer.observeTick({ ...tick, nowMs: 1_000_000 });
    tools.answers["ps -axo pid=,ppid="] = table(40);
    expect(await observer.observeTick({ ...tick, nowMs: 1_015_000 })).toMatchObject({
      discoveredSessionPids: [],
      byProject: [],
      unattributedCoreSeconds: 30,
    });
  });

  it("observes nothing when ps does not answer", async () => {
    const observer = observerOnDarwin();
    tools.answers = { sysctl: null, ps: null };
    const tick = { activeSessions: [], sessionPids: [] };
    expect(await observer.observeTick({ ...tick, nowMs: 1_000_000 })).toBeNull();
    expect(await observer.observeTick({ ...tick, nowMs: 1_015_000 })).toBeNull();
  });

  describe("on a machine that keeps ps outside the four system folders", () => {
    const TOOL = "seorak-test-ps";
    const path = process.env.PATH;
    let folder: string;

    beforeEach(() => {
      folder = mkdtempSync(join(tmpdir(), "seorak-own-path-"));
      tools.answers = null;
      tools.named = TOOL;
    });

    afterEach(() => {
      process.env.PATH = path;
      vi.restoreAllMocks();
      rmSync(folder, { recursive: true, force: true });
    });

    it("finds it in a folder of the daemon's own PATH", async () => {
      writeFileSync(join(folder, TOOL), '#!/bin/sh\necho "$PATH"\n', { mode: 0o755 });
      expect(await readPs("pid=")).toBeNull();
      process.env.PATH = `relative:${folder}`;
      expect(await readPs("pid=")).toBe(`/usr/bin:/bin:/usr/sbin:/sbin:${folder}\n`);
    });

    it("says once that it is missing, and nothing when it is there and cannot run", async () => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.resetModules();
      const fresh = await import("../src/machine-sampling.ts");
      // Out of files: that says nothing about ps.
      const full = Object.assign(new EventEmitter(), { stdout: null, stdin: null });
      spawned.child = full;
      const answer = fresh.readPs("pid=");
      full.emit("error", Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" }));
      expect(await answer).toBeNull();
      expect(said).not.toHaveBeenCalled();
      spawned.child = null;
      await fresh.readPs("pid=");
      await fresh.readPs("pid=");
      expect(said.mock.calls).toEqual([[expect.stringMatching(/no ps that may be run.*no machine/)]]);
    });
  });

  it("lets the event loop turn while the real ps runs", async () => {
    tools.answers = null;
    let turns = 0;
    let running = true;
    const turn = () => {
      turns += 1;
      if (running) setImmediate(turn);
    };
    setImmediate(turn);
    await new MachineProcessObserver().observeTick({ activeSessions: [], sessionPids: [] });
    running = false;
    expect(turns).toBeGreaterThan(0);
  });
});

describe("MachineDaemonSampler with its own probes", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "seorak-machine-sampling-"));
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    rmSync(directory, { recursive: true, force: true });
  });

  let baseline: string[];

  /** A baseline tick, then the tick that observes; `stopAt` runs during the second. */
  const secondTick = async (stopAt: string | null) => {
    const sampler = new MachineDaemonSampler({ getDeviceId: async () => "dev-tools" });
    const tick = (nowMs: number) =>
      sampler.tick({
        directory,
        nowMs,
        settings: readLocalSettings(directory),
        signal: tools.stop.signal,
      });
    tools.answers = {
      "sysctl -n machdep.cpu.brand_string": printed("Apple M5 Max\n"),
      "sysctl -n hw.": printed("18\n18\n68719476736\n"),
      sysctl: null,
      "ps -axo pid=,ucomm=": printed("700 python3\n"),
      "ps -axo pid=,ppid=": printed("700 1 0:10.00 1000 10:00 pytest\n"),
      "lsof -n -P -a -d cwd": null,
      vm_stat: printed(VM_STAT),
    };
    await tick(1_000_000);
    baseline = calls().map((call) => call.command);
    tools.calls = [];
    tools.answers["ps -axo pid=,ppid="] = printed("700 1 0:40.00 1000 10:15 pytest\n");
    tools.stopAt = stopAt;
    return tick(1_015_000);
  };
  const hourState = () => readLocalMachineHourState("1970-01-01T00", directory);

  it("asks darwin's memory tools in the same tick", async () => {
    expect((await secondTick(null)).emittedEvents).toBeGreaterThan(0);
    expect(calls().map((call) => call.command)).toEqual([
      "sysctl -n vm.swapusage",
      "ps -axo pid=,ucomm=",
      "ps -axo pid=,ppid=,time=,rss=,etime=,args=",
      "lsof -n -P -a -d cwd -F0n -p 700",
      "vm_stat",
      "sysctl -n kern.memorystatus_vm_pressure_level",
    ]);
    expect(hourState()).not.toBeNull();
    // The hardware is a question to a tool too, and only the first tick asks it.
    expect(baseline).toContain("sysctl -n machdep.cpu.brand_string");
  });

  it.each([
    "ps -axo pid=,ppid=,time=,rss=,etime=,args=",
    "lsof -n -P -a -d cwd -F0n -p 700",
    "vm_stat",
    "sysctl -n kern.memorystatus_vm_pressure_level",
  ])("writes nothing when it is told to stop during %s", async (command) => {
    expect(await secondTick(command)).toEqual({
      emittedEvents: 0,
      firedInterventions: [],
      saturated: false,
    });
    expect(calls().at(-1)?.command).toBe(command);
    expect(hourState()).toBeNull();
  });
});
