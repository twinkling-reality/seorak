import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPACITY_REASONS,
  INTEGRATION_API_VERSION,
  SIZE_UNIT_BYTES,
  type CapacityReading,
  type LocalCapacityDto,
} from "@seorak/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CAPACITY_REASON_WORDS,
  capacityExitCode,
  cmdCapacity,
  formatCapacity,
  parseRequestedSessions,
  type CapacityCliDeps,
} from "../src/capacity-cli.ts";
import { run } from "../src/cli.ts";

const GiB = SIZE_UNIT_BYTES.GB;
const MiB = SIZE_UNIT_BYTES.MB;

function sampleReading(overrides: Partial<CapacityReading> = {}): CapacityReading {
  return {
    verdict: "go",
    requested: 4,
    allowedNow: 4,
    binding: null,
    reasons: [],
    memory: {
      totalBytes: 32 * GiB,
      availableBytes: 18 * GiB,
      compressedBytes: 2 * GiB,
      pressure: "normal",
    },
    swap: {
      usedBytes: 512 * MiB,
      totalBytes: 4 * GiB,
      growthBytesPerMinute: 0,
    },
    cpu: {
      load1m: 2.5,
      logicalCores: 12,
      saturatedSecondsLast15m: 0,
    },
    disk: {
      volumeFreeBytes: 120 * GiB,
      volumeTotalBytes: 500 * GiB,
      reclaimableSafeBytes: 3 * GiB,
    },
    sessions: {
      live: 2,
      idle: 0,
      mcpServers: 2,
      perSessionMemoryBytes: 1.5 * GiB,
      idleHeldMemoryBytes: 0,
    },
    observedAt: "2026-12-15T19:00:00.000Z",
    stale: false,
    ...overrides,
  };
}

function sampleDto(
  reading: CapacityReading | null = sampleReading(),
  reason: LocalCapacityDto["availability"]["reason"] = null,
): LocalCapacityDto {
  return {
    apiVersion: INTEGRATION_API_VERSION,
    availability:
      reading === null
        ? { state: "unavailable", reason: reason ?? "temporarily-unavailable" }
        : { state: "available", reason: null },
    generatedAt: "2026-12-15T19:00:05.000Z",
    reading,
  };
}

function captureDeps(
  overrides: { [K in keyof CapacityCliDeps]?: CapacityCliDeps[K] | undefined } = {},
) {
  let stdout = "";
  let stderr = "";
  const queryCapacity = vi.fn((sessions: number) =>
    sampleDto(sampleReading({ requested: sessions, allowedNow: sessions })),
  );
  const resolveDirectory = vi.fn(() => "/tmp/seorak-capacity-fake");
  const effectiveResolveDirectory =
    "resolveDirectory" in overrides ? overrides.resolveDirectory : resolveDirectory;
  const deps: CapacityCliDeps = {
    ...(effectiveResolveDirectory !== undefined
      ? { resolveDirectory: effectiveResolveDirectory }
      : {}),
    queryCapacity: overrides.queryCapacity ?? queryCapacity,
    out:
      overrides.out ??
      ((text) => {
        stdout += text;
      }),
    err:
      overrides.err ??
      ((text) => {
        stderr += text;
      }),
  };
  return {
    deps,
    queryCapacity,
    resolveDirectory,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("parseRequestedSessions", () => {
  it("accepts decimal integers within 1..32", () => {
    expect(parseRequestedSessions("1")).toBe(1);
    expect(parseRequestedSessions("4")).toBe(4);
    expect(parseRequestedSessions("32")).toBe(32);
  });

  it.each([
    "",
    "0",
    "33",
    "999999",
    "-1",
    "+2",
    "1.5",
    "1e1",
    "0x2",
    " 2 ",
    "2 ",
    "abc",
  ])("rejects %j", (raw) => {
    expect(parseRequestedSessions(raw)).toBeNull();
  });
});

describe("CAPACITY_REASON_WORDS", () => {
  it("covers every CapacityReason with plain non-empty copy and no em dashes", () => {
    expect(Object.keys(CAPACITY_REASON_WORDS).sort()).toEqual([...CAPACITY_REASONS].sort());
    for (const reason of CAPACITY_REASONS) {
      const words = CAPACITY_REASON_WORDS[reason];
      expect(words.length).toBeGreaterThan(0);
      expect(words).not.toContain("\u2014");
      expect(words).not.toContain(reason);
    }
  });
});

describe("cmdCapacity argument and flag validation", () => {
  it("defaults to 1 requested session when --requested is omitted", () => {
    const cap = captureDeps();
    expect(cmdCapacity([], {}, cap.deps)).toBe(0);
    expect(cap.queryCapacity).toHaveBeenCalledWith(1, "/tmp/seorak-capacity-fake");
    expect(cap.stderr()).toBe("");
  });

  it("passes boundary and valid --requested counts straight to queryCapacity", () => {
    for (const [raw, expected] of [
      ["1", 1],
      ["4", 4],
      ["32", 32],
    ] as const) {
      const cap = captureDeps();
      expect(cmdCapacity([], { requested: raw }, cap.deps)).toBe(0);
      expect(cap.queryCapacity).toHaveBeenCalledWith(expected, "/tmp/seorak-capacity-fake");
      expect(cap.stderr()).toBe("");
    }
  });

  it("refuses extra positional arguments before reading directory or capacity", () => {
    const cap = captureDeps();
    expect(cmdCapacity(["extra"], {}, cap.deps)).toBe(1);
    expect(cap.stderr()).toBe("✘ unexpected capacity argument: extra\n");
    expect(cap.stdout()).toBe("");
    expect(cap.resolveDirectory).not.toHaveBeenCalled();
    expect(cap.queryCapacity).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown", { unknown: true }],
    ["sessions", { sessions: "2" }],
    ["dry-run", { "dry-run": true }],
  ])("refuses unknown flag --%s before reading", (flagName, flags) => {
    const cap = captureDeps();
    expect(cmdCapacity([], flags, cap.deps)).toBe(1);
    expect(cap.stderr()).toBe(`✘ unknown capacity flag: --${flagName}\n`);
    expect(cap.stdout()).toBe("");
    expect(cap.resolveDirectory).not.toHaveBeenCalled();
    expect(cap.queryCapacity).not.toHaveBeenCalled();
  });

  it("refuses --json with a value before reading", () => {
    for (const value of ["yes", ""]) {
      const cap = captureDeps();
      expect(cmdCapacity([], { json: value }, cap.deps)).toBe(1);
      expect(cap.stderr()).toBe("✘ --json does not take a value\n");
      expect(cap.stdout()).toBe("");
      expect(cap.resolveDirectory).not.toHaveBeenCalled();
      expect(cap.queryCapacity).not.toHaveBeenCalled();
    }
  });

  it("refuses --requested without a value before reading", () => {
    const cap = captureDeps();
    expect(cmdCapacity([], { requested: true }, cap.deps)).toBe(1);
    expect(cap.stderr()).toBe("✘ --requested requires a value\n");
    expect(cap.stdout()).toBe("");
    expect(cap.resolveDirectory).not.toHaveBeenCalled();
    expect(cap.queryCapacity).not.toHaveBeenCalled();
  });

  it.each(["", "0", "33", "-1", "+2", "1.5", "1e1", "0x2", " 2 ", "abc"])(
    "refuses invalid --requested=%j before reading",
    (raw) => {
      const cap = captureDeps();
      expect(cmdCapacity([], { requested: raw }, cap.deps)).toBe(1);
      expect(cap.stderr()).toBe("✘ --requested must be an integer from 1 to 32\n");
      expect(cap.stdout()).toBe("");
      expect(cap.resolveDirectory).not.toHaveBeenCalled();
      expect(cap.queryCapacity).not.toHaveBeenCalled();
    },
  );
});

describe("formatCapacity and capacityExitCode across verdicts", () => {
  it("formats go cleanly without a reasons section and exits 0", () => {
    const dto = sampleDto(sampleReading());
    const text = formatCapacity(dto);
    expect(text).toContain("seorak capacity: go (4 of 4 sessions fit now)");
    expect(text).not.toContain("binding:");
    expect(text).not.toContain("reasons:");
    expect(text).toContain("memory: 18 GB available of 32 GB (compressed 2 GB, pressure normal)");
    expect(text).toContain("swap: 512 MB of 4 GB (+0 MB/min)");
    expect(text).toContain("cpu: load 2.50 across 12 cores (saturated 0s in 15m)");
    expect(text).toContain("disk: 120 GB free of 500 GB (reclaimable safe 3 GB)");
    expect(text).toContain("sessions: 2 live, 0 idle (0 MB held), 2 stdio MCP, median 1.5 GB/session");
    expect(text).toContain("observed: 2026-12-15T19:00:00.000Z (fresh)");
    expect(text).not.toContain("\u2014");
    expect(capacityExitCode(dto)).toBe(0);
  });

  it("formats go_reduced with binding and plain reason copy and exits 0", () => {
    const dto = sampleDto(
      sampleReading({
        verdict: "go_reduced",
        requested: 4,
        allowedNow: 2,
        binding: "cpu",
        reasons: ["load_past_cores"],
      }),
    );
    const text = formatCapacity(dto);
    expect(text).toContain("seorak capacity: go_reduced (2 of 4 sessions fit now; binding: cpu)");
    expect(text).toContain("  reasons:\n    - 1-minute CPU load is past the core cap");
    expect(text).not.toContain("load_past_cores");
    expect(capacityExitCode(dto)).toBe(0);
  });

  it("formats wait with negative swap growth, idle memory hint, and exits 0", () => {
    const dto = sampleDto(
      sampleReading({
        verdict: "wait",
        requested: 1,
        allowedNow: 0,
        binding: "memory",
        reasons: [
          "memory_below_reserve",
          "idle_sessions_holding_memory",
          "mcp_servers_per_session",
        ],
        swap: {
          usedBytes: 3 * GiB,
          totalBytes: 4 * GiB,
          growthBytesPerMinute: -12 * MiB,
        },
        sessions: {
          live: 3,
          idle: 2,
          mcpServers: 6,
          perSessionMemoryBytes: 2 * GiB,
          idleHeldMemoryBytes: 2 * GiB,
        },
      }),
    );
    const text = formatCapacity(dto);
    expect(text).toContain("seorak capacity: wait (0 of 1 session fit now; binding: memory)");
    expect(text).toContain("available memory is below the reserve");
    expect(text).toContain("idle sessions are holding memory (close idle sessions in their host app) (2 GB held)");
    expect(text).toContain("stdio MCP servers are running per open session (move user-scope stdio MCP servers to project scope)");
    expect(text).toContain("swap: 3 GB of 4 GB (-12 MB/min)");
    expect(capacityExitCode(dto)).toBe(0);
  });

  it("formats unknown with unmeasured placeholders instead of zeros and exits 0", () => {
    const dto = sampleDto(
      sampleReading({
        verdict: "unknown",
        requested: 1,
        allowedNow: null,
        binding: null,
        reasons: ["unobserved"],
        memory: {
          totalBytes: 0,
          availableBytes: null,
          compressedBytes: null,
          pressure: null,
        },
        swap: {
          usedBytes: null,
          totalBytes: null,
          growthBytesPerMinute: null,
        },
        cpu: {
          load1m: null,
          logicalCores: 0,
          saturatedSecondsLast15m: null,
        },
        disk: {
          volumeFreeBytes: null,
          volumeTotalBytes: null,
          reclaimableSafeBytes: null,
        },
        sessions: {
          live: 0,
          idle: 0,
          mcpServers: 0,
          perSessionMemoryBytes: null,
          idleHeldMemoryBytes: null,
        },
        observedAt: null,
        stale: true,
      }),
    );
    const text = formatCapacity(dto);
    expect(text).toContain(
      "seorak capacity: unknown (asked about 1 session; observation is stale or incomplete)",
    );
    expect(text).toContain("memory: unmeasured available of unmeasured (compressed unmeasured, pressure unmeasured)");
    expect(text).toContain("swap: unmeasured of unmeasured (unmeasured)");
    expect(text).toContain("cpu: load unmeasured across unmeasured cores (saturated unmeasured)");
    expect(text).toContain("disk: unmeasured free of unmeasured (reclaimable safe unmeasured)");
    expect(text).toContain("sessions: 0 live, 0 idle (unmeasured held), unmeasured stdio MCP, median unmeasured/session");
    expect(text).toContain("observed: never (stale)");
    expect(text).not.toContain("0 MB");
    expect(text).not.toContain("NaN");
    expect(capacityExitCode(dto)).toBe(0);
  });

  it("formats unavailable reading and exits 1 in both human and --json modes", () => {
    const dto = sampleDto(null, "temporarily-unavailable");
    expect(formatCapacity(dto)).toBe("seorak capacity: unavailable (temporarily-unavailable)\n");
    expect(capacityExitCode(dto)).toBe(1);

    const human = captureDeps({ queryCapacity: () => dto });
    expect(cmdCapacity([], {}, human.deps)).toBe(1);
    expect(human.stdout()).toBe("seorak capacity: unavailable (temporarily-unavailable)\n");
    expect(human.stderr()).toBe("");

    const json = captureDeps({ queryCapacity: () => dto });
    expect(cmdCapacity([], { json: true }, json.deps)).toBe(1);
    expect(JSON.parse(json.stdout())).toEqual(dto);
    expect(json.stderr()).toBe("");
  });

  it("prints exact LocalCapacityDto JSON for --json on an available reading and exits 0", () => {
    const dto = sampleDto(sampleReading({ requested: 3, allowedNow: 3 }));
    const cap = captureDeps({ queryCapacity: () => dto });
    expect(cmdCapacity([], { requested: "3", json: true }, cap.deps)).toBe(0);
    expect(JSON.parse(cap.stdout())).toEqual(dto);
    expect(cap.stderr()).toBe("");
  });
});

describe("SEORAK_DIR safety and CLI wiring", () => {
  const originalEnv: Record<string, string | undefined> = {};
  const tempDirs: string[] = [];

  function saveEnv(keys: readonly string[]): void {
    for (const key of keys) {
      if (!(key in originalEnv)) originalEnv[key] = process.env[key];
    }
  }

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const key of Object.keys(originalEnv)) delete originalEnv[key];
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it("catches relative SEORAK_DIR cleanly without calling queryCapacity", () => {
    saveEnv(["SEORAK_DIR"]);
    process.env.SEORAK_DIR = "relative/seorak";
    const cap = captureDeps({ resolveDirectory: undefined });
    expect(cmdCapacity([], {}, cap.deps)).toBe(1);
    expect(cap.stderr()).toBe("✘ capacity: SEORAK_DIR must be an absolute path.\n");
    expect(cap.stdout()).toBe("");
    expect(cap.queryCapacity).not.toHaveBeenCalled();
  });

  it("catches symlinked SEORAK_DIR cleanly without calling queryCapacity", () => {
    saveEnv(["SEORAK_DIR"]);
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-capacity-symlink-"));
    tempDirs.push(sandbox);
    const target = join(sandbox, "real-dir");
    const link = join(sandbox, "link-dir");
    mkdirSync(target);
    symlinkSync(target, link);
    process.env.SEORAK_DIR = link;

    const cap = captureDeps({ resolveDirectory: undefined });
    expect(cmdCapacity([], {}, cap.deps)).toBe(1);
    expect(cap.stderr()).toBe("✘ capacity: SEORAK_DIR must not be a symbolic link.\n");
    expect(cap.stdout()).toBe("");
    expect(cap.queryCapacity).not.toHaveBeenCalled();
  });

  it("redacts filesystem paths when directory resolution fails with an errno error", () => {
    const secretPath = "/Users/dev/private/seorak-secret";
    const err = Object.assign(new Error(`EACCES: permission denied, lstat '${secretPath}'`), {
      code: "EACCES",
    });
    const cap = captureDeps({
      resolveDirectory: () => {
        throw err;
      },
    });
    expect(cmdCapacity([], {}, cap.deps)).toBe(1);
    expect(cap.stderr()).toBe("✘ capacity: SEORAK_DIR could not be read (EACCES)\n");
    expect(cap.stderr()).not.toContain(secretPath);
    expect(cap.stdout()).toBe("");
    expect(cap.queryCapacity).not.toHaveBeenCalled();
  });

  it("runs read-only through cli run() under agent env vars and creates nothing when SEORAK_DIR is absent", async () => {
    saveEnv(["HOME", "SEORAK_DIR", "CLAUDECODE", "AI_AGENT", "GEMINI_CLI", "SEORAK_ACTIONS"]);
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-capacity-absent-"));
    tempDirs.push(sandbox);
    const absentDir = join(sandbox, "never-created-seorak");
    process.env.HOME = sandbox; // Hooks of a Seorak on this machine would refuse the command.
    process.env.SEORAK_DIR = absentDir;
    process.env.CLAUDECODE = "1";
    process.env.AI_AGENT = "1";
    process.env.GEMINI_CLI = "1";
    process.env.SEORAK_ACTIONS = "0";

    let out = "";
    let err = "";
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      err += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write);

    await expect(run(["capacity", "--json"])).resolves.toBe(0);
    expect(err).toBe("");
    const parsed = JSON.parse(out) as LocalCapacityDto;
    expect(parsed.apiVersion).toBe(INTEGRATION_API_VERSION);
    expect(parsed.availability).toEqual({ state: "available", reason: null });
    expect(parsed.reading).not.toBeNull();
    expect(parsed.reading?.requested).toBe(1);
    expect(parsed.reading?.verdict).toBe("unknown");
    expect(existsSync(absentDir)).toBe(false);

    out = "";
    err = "";
    await expect(run(["capacity", "--requested=4"])).resolves.toBe(0);
    expect(err).toBe("");
    expect(out).toContain("seorak capacity: unknown (asked about 4 sessions;");
    expect(existsSync(absentDir)).toBe(false);
  });

  it("routes invalid flags and invalid SEORAK_DIR cleanly through cli run()", async () => {
    saveEnv(["HOME", "SEORAK_DIR"]);
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-capacity-err-"));
    tempDirs.push(sandbox);
    const absentDir = join(sandbox, "never-created-seorak");
    process.env.HOME = sandbox; // Hooks of a Seorak on this machine would refuse the command.
    process.env.SEORAK_DIR = absentDir;

    let out = "";
    let err = "";
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      err += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write);

    await expect(run(["capacity", "--requested", "0"])).resolves.toBe(1);
    expect(out).toBe("");
    expect(err).toBe("✘ --requested must be an integer from 1 to 32\n");
    expect(existsSync(absentDir)).toBe(false);

    out = "";
    err = "";
    process.env.SEORAK_DIR = "relative/path";
    await expect(run(["capacity", "--requested", "2"])).resolves.toBe(1);
    expect(out).toBe("");
    expect(err).toBe("✘ capacity: SEORAK_DIR must be an absolute path.\n");
  });
});
