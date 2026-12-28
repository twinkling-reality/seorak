import { describe, expect, it } from "vitest";
import {
  parseDarwinMemoryPressureLevel,
  parseDarwinSwapUsage,
  parseDarwinVmStat,
  parseLinuxCpuinfo,
  parseLinuxMemAvailable,
  parseLinuxMemoryPressure,
  parseLinuxMeminfoSwap,
  readMachineHardwareProfile,
  readVolumeSpace,
  sampleMachineLoadAndSwap,
  sampleMachineMemory,
} from "../src/machine-hardware.ts";

const DARWIN_VM_STAT = [
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
  "Pages free:                                    45717.",
  "Pages active:                                1734574.",
  "Pages inactive:                              1710315.",
  "Pages speculative:                             22888.",
  "Pages throttled:                                   0.",
  "Pages wired down:                             435507.",
  "Pages purgeable:                               10994.",
  '"Translation faults":                    36096045984.',
  "File-backed pages:                            893561.",
  "Anonymous pages:                             2574216.",
  "Pages stored in compressor:                   517180.",
  "Pages occupied by compressor:                 182759.",
  "Decompressions:                           1323974573.",
].join("\n");

describe("machine-hardware", () => {
  it("reads macOS Apple Silicon hardware profile via sysctl", () => {
    const profile = readMachineHardwareProfile({
      platform: () => "darwin",
      arch: () => "arm64",
      cpus: () => Array.from({ length: 18 }, () => ({ model: "Apple M5 Max" })),
      totalmem: () => 68_719_476_736,
      runSysctl: (keys) => {
        if (keys.length === 1 && keys[0] === "machdep.cpu.brand_string") {
          return "Apple M5 Max\n";
        }
        if (keys.join(",") === "hw.physicalcpu,hw.logicalcpu,hw.memsize") {
          return "18\n18\n68719476736\n";
        }
        return null;
      },
    });

    expect(profile).toEqual({
      chip: "Apple M5 Max",
      logicalCores: 18,
      physicalCores: 18,
      memoryBytes: 68_719_476_736,
      platform: "darwin",
      arch: "arm64",
    });
  });

  it("parses Linux /proc/cpuinfo across multi-core SMT sockets", () => {
    const cpuinfo = [
      "processor\t: 0\nmodel name\t: AMD EPYC 9354P 32-Core\nphysical id\t: 0\ncore id\t\t: 0\ncpu cores\t: 2",
      "processor\t: 1\nmodel name\t: AMD EPYC 9354P 32-Core\nphysical id\t: 0\ncore id\t\t: 0\ncpu cores\t: 2",
      "processor\t: 2\nmodel name\t: AMD EPYC 9354P 32-Core\nphysical id\t: 0\ncore id\t\t: 1\ncpu cores\t: 2",
      "processor\t: 3\nmodel name\t: AMD EPYC 9354P 32-Core\nphysical id\t: 0\ncore id\t\t: 1\ncpu cores\t: 2",
    ].join("\n\n");

    expect(parseLinuxCpuinfo(cpuinfo)).toEqual({
      chip: "AMD EPYC 9354P 32-Core",
      logicalCores: 4,
      physicalCores: 2,
    });
  });

  it("keeps physicalCores and chip honest-null when container hides them", () => {
    const profile = readMachineHardwareProfile({
      platform: () => "linux",
      arch: () => "x64",
      cpus: () => [{ model: "" }, { model: "" }],
      totalmem: () => 8 * 1024 ** 3,
      readTextFile: () => null,
    });

    expect(profile).toEqual({
      chip: null,
      logicalCores: 2,
      physicalCores: null,
      memoryBytes: 8 * 1024 ** 3,
      platform: "linux",
      arch: "x64",
    });
  });

  it("parses macOS vm.swapusage across M and G units", () => {
    expect(
      parseDarwinSwapUsage(
        "total = 1024.00M  used = 1.44M  free = 1022.56M  (encrypted)\n",
      ),
    ).toEqual({
      swapTotalBytes: 1024 * 1024 ** 2,
      swapUsedBytes: Math.round(1.44 * 1024 ** 2),
    });

    expect(
      parseDarwinSwapUsage(
        "total = 32.00G  used = 29.85G  free = 2.15G  (encrypted)",
      ),
    ).toEqual({
      swapTotalBytes: 32 * 1024 ** 3,
      swapUsedBytes: Math.round(29.85 * 1024 ** 3),
    });

    expect(parseDarwinSwapUsage("unavailable")).toBeNull();
  });

  it("parses Linux /proc/meminfo SwapTotal and SwapFree", () => {
    const meminfo = [
      "MemTotal:       65536000 kB",
      "SwapTotal:      33554432 kB",
      "SwapFree:        3145728 kB",
    ].join("\n");

    expect(parseLinuxMeminfoSwap(meminfo)).toEqual({
      swapTotalBytes: 33_554_432 * 1024,
      swapUsedBytes: (33_554_432 - 3_145_728) * 1024,
    });
  });

  it("returns null load on win32 rather than fabricating zero load", () => {
    expect(
      sampleMachineLoadAndSwap({
        platform: () => "win32",
        loadavg: () => [0, 0, 0],
      }),
    ).toBeNull();
  });

  it("reads darwin available memory as free + speculative + inactive pages, and the compressor's physical pages", () => {
    expect(parseDarwinVmStat(DARWIN_VM_STAT)).toEqual({
      availableBytes: (45_717 + 22_888 + 1_710_315) * 16_384,
      compressedBytes: 182_759 * 16_384,
    });
    // Without the compressor line the size is unmeasured, not zero.
    expect(
      parseDarwinVmStat(
        DARWIN_VM_STAT.split("\n").filter((line) => !line.includes("occupied by compressor")).join("\n"),
      ),
    ).toEqual({ availableBytes: (45_717 + 22_888 + 1_710_315) * 16_384, compressedBytes: null });
    // No page size, or a missing free or inactive count: nothing is guessed.
    expect(parseDarwinVmStat(DARWIN_VM_STAT.replace("(page size of 16384 bytes)", ""))).toBeNull();
    expect(parseDarwinVmStat(DARWIN_VM_STAT.replace(/Pages inactive:.*\n/, ""))).toBeNull();
    expect(parseDarwinVmStat(null)).toBeNull();
  });

  it("maps the darwin kernel pressure level 1, 2, 4 to normal, warn, critical and nothing else", () => {
    expect(parseDarwinMemoryPressureLevel("1\n")).toBe("normal");
    expect(parseDarwinMemoryPressureLevel("2\n")).toBe("warn");
    expect(parseDarwinMemoryPressureLevel("4\n")).toBe("critical");
    expect(parseDarwinMemoryPressureLevel("0")).toBeNull();
    expect(parseDarwinMemoryPressureLevel("3")).toBeNull();
    expect(parseDarwinMemoryPressureLevel("")).toBeNull();
    expect(parseDarwinMemoryPressureLevel(null)).toBeNull();
  });

  it("reads linux MemAvailable in bytes and null when the kernel does not report it", () => {
    expect(
      parseLinuxMemAvailable("MemTotal:       65536000 kB\nMemAvailable:   12345678 kB\n"),
    ).toBe(12_345_678 * 1024);
    expect(parseLinuxMemAvailable("MemTotal:       65536000 kB\nMemFree: 1 kB\n")).toBeNull();
    expect(parseLinuxMemAvailable(null)).toBeNull();
  });

  it("reads linux memory PSI: full stalls are critical, some stalls warn, at 10% of the last 10 seconds", () => {
    const psi = (some: string, full: string) =>
      `some avg10=${some} avg60=0.00 avg300=0.00 total=1\nfull avg10=${full} avg60=0.00 avg300=0.00 total=1\n`;
    expect(parseLinuxMemoryPressure(psi("0.00", "0.00"))).toBe("normal");
    expect(parseLinuxMemoryPressure(psi("9.99", "0.00"))).toBe("normal");
    expect(parseLinuxMemoryPressure(psi("10.00", "0.00"))).toBe("warn");
    expect(parseLinuxMemoryPressure(psi("40.00", "10.00"))).toBe("critical");
    expect(parseLinuxMemoryPressure("garbage")).toBeNull();
    expect(parseLinuxMemoryPressure(null)).toBeNull();
  });

  it("samples darwin memory from vm_stat and the pressure sysctl", () => {
    expect(
      sampleMachineMemory({
        platform: () => "darwin",
        totalmem: () => 68_719_476_736,
        runVmStat: () => DARWIN_VM_STAT,
        runSysctl: (keys) =>
          keys.join(",") === "kern.memorystatus_vm_pressure_level" ? "2\n" : null,
      }),
    ).toEqual({
      totalBytes: 68_719_476_736,
      availableBytes: (45_717 + 22_888 + 1_710_315) * 16_384,
      compressedBytes: 182_759 * 16_384,
      pressure: "warn",
    });
  });

  it("samples linux memory from /proc and keeps the compressor unmeasured", () => {
    const files: Record<string, string> = {
      "/proc/meminfo": "MemTotal: 65536000 kB\nMemAvailable: 1000 kB\n",
      "/proc/pressure/memory":
        "some avg10=12.00 avg60=0 avg300=0 total=1\nfull avg10=0.00 avg60=0 avg300=0 total=1\n",
    };
    expect(
      sampleMachineMemory({
        platform: () => "linux",
        totalmem: () => 65_536_000 * 1024,
        readTextFile: (path) => files[path] ?? null,
      }),
    ).toEqual({
      totalBytes: 65_536_000 * 1024,
      availableBytes: 1000 * 1024,
      compressedBytes: null,
      pressure: "warn",
    });
  });

  it("reports unmeasured memory as null on a failed read and refuses an unreadable total", () => {
    expect(
      sampleMachineMemory({
        platform: () => "darwin",
        totalmem: () => 68_719_476_736,
        runVmStat: () => null,
        runSysctl: () => null,
      }),
    ).toEqual({
      totalBytes: 68_719_476_736,
      availableBytes: null,
      compressedBytes: null,
      pressure: null,
    });
    expect(sampleMachineMemory({ platform: () => "win32", totalmem: () => 1024 })).toEqual({
      totalBytes: 1024,
      availableBytes: null,
      compressedBytes: null,
      pressure: null,
    });
    expect(sampleMachineMemory({ platform: () => "darwin", totalmem: () => 0 })).toBeNull();
  });

  it("reads a volume's free and total bytes from statfs, and null when statfs fails", () => {
    expect(
      readVolumeSpace("/x", { statfs: () => ({ bsize: 4096, blocks: 1_000, bavail: 250 }) }),
    ).toEqual({ freeBytes: 250 * 4096, totalBytes: 1_000 * 4096 });
    expect(readVolumeSpace("/x", { statfs: () => null })).toBeNull();
    expect(
      readVolumeSpace("/x", { statfs: () => ({ bsize: 4096, blocks: 0, bavail: 0 }) }),
    ).toBeNull();
  });
});
