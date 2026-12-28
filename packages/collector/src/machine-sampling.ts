/**
 * machine-sampling.ts: the tools the machine tick and the local data plane read,
 * run without holding up the daemon's event loop.
 *
 * The two share a thread. Run synchronously, the tools stopped every request for
 * as long as they took, up to the sum of their deadlines, so here each runs
 * through `runCapture` and is awaited. A command has no loop to hold up: it keeps
 * the synchronous readers in machine-hardware.ts, whose parsing this module hands
 * its text to. A hook asks there for the load average only, which runs no tool.
 *
 * Null is a tool that did not start, ran past its deadline, printed past its cap
 * or was ended by `signal`: a question nobody answered, never an empty answer.
 */
import { platform as osPlatform } from "node:os";
import {
  type LocalHardwareProfile,
  type LocalLoadAndSwapSample,
  type LocalMemorySample,
  readMachineHardwareProfile,
  rememberedMachineHardwareProfile,
  rememberMachineHardwareProfile,
  sampleMachineLoadAndSwap,
  sampleMachineMemory,
} from "./machine-hardware.ts";
import { CAPACITY_PS_LIMITS } from "./capacity-processes.ts";
import { type CaptureResult, runCapture } from "./resources/platform/exec.ts";

const PS_LIMITS = { timeoutMs: CAPACITY_PS_LIMITS.timeoutMs, maxBytes: 8 * 1024 * 1024 };
const LSOF_TIMEOUT_MS = 2_000;
const COUNTER_TIMEOUT_MS = 2_000;
const COUNTER_MAX_BYTES = 64 * 1024;

let saidPsIsMissing = false;

/** Once in the life of the process: every tick asks, and none of them would store anything. */
function sayPsIsMissing(): void {
  if (saidPsIsMissing) return;
  saidPsIsMissing = true;
  console.error(
    "[seorak/collector] no ps that may be run is in the system folders or in this daemon's PATH, so no machine reading is taken",
  );
}

/** `ps -axo <columns>` over every process, or null when it failed. */
export async function readPs(
  columns: string,
  signal?: AbortSignal,
  limits: { readonly timeoutMs: number; readonly maxBytes: number } = PS_LIMITS,
): Promise<string | null> {
  const answer = await runCapture("ps", ["-axo", columns], {
    timeoutMs: limits.timeoutMs,
    maxBytes: limits.maxBytes,
    signal,
    searchOwnPath: true,
    onMissing: sayPsIsMissing,
  });
  return answer?.status === 0 ? answer.stdout : null;
}

/**
 * `lsof` with `args`. Its exit status says nothing here: it exits 1 when any
 * process or file it was asked about is missing, having answered for the rest.
 */
export async function readLsof(
  args: readonly string[],
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const answer = await runCapture("lsof", args, {
    timeoutMs: LSOF_TIMEOUT_MS,
    maxBytes,
    signal,
    searchOwnPath: true,
  });
  return answer?.stdout ?? null;
}

function readSysctl(keys: readonly string[], signal?: AbortSignal): Promise<CaptureResult | null> {
  return runCapture("sysctl", ["-n", ...keys], {
    timeoutMs: COUNTER_TIMEOUT_MS,
    maxBytes: COUNTER_MAX_BYTES,
    signal,
    searchOwnPath: true,
  });
}

async function sysctlText(key: string, signal?: AbortSignal): Promise<string | null> {
  const answer = await readSysctl([key], signal);
  return answer?.status === 0 ? answer.stdout : null;
}

async function readVmStat(signal?: AbortSignal): Promise<string | null> {
  const answer = await runCapture("vm_stat", [], {
    timeoutMs: COUNTER_TIMEOUT_MS,
    maxBytes: COUNTER_MAX_BYTES,
    signal,
    searchOwnPath: true,
  });
  return answer?.status === 0 ? answer.stdout : null;
}

/** `sampleMachineLoadAndSwap`, waiting for the tool darwin's swap needs. */
export async function sampleLoadAndSwap(
  signal?: AbortSignal,
  platform: NodeJS.Platform = osPlatform(),
): Promise<LocalLoadAndSwapSample | null> {
  const swap = platform === "darwin" ? await sysctlText("vm.swapusage", signal) : null;
  return sampleMachineLoadAndSwap({ platform: () => platform, runSysctl: () => swap });
}

/** `sampleMachineMemory`, waiting for the two tools darwin's memory needs. */
export async function sampleMemory(
  signal?: AbortSignal,
  platform: NodeJS.Platform = osPlatform(),
): Promise<LocalMemorySample | null> {
  const darwin = platform === "darwin";
  const vmStat = darwin ? await readVmStat(signal) : null;
  const pressure = darwin
    ? await sysctlText("kern.memorystatus_vm_pressure_level", signal)
    : null;
  return sampleMachineMemory({
    platform: () => platform,
    runVmStat: () => vmStat,
    runSysctl: () => pressure,
  });
}

/**
 * `getMachineHardwareProfile`, waiting for the tool darwin needs, and answering from
 * the same memory. Whatever the synchronous reader may ask is asked at once, so it
 * takes as long as one tool. A reading that a tool gave no answer to is not kept: the
 * figure missing from it would be missing for the life of the process. A tool that
 * refused has answered.
 */
export async function sampleHardware(
  signal?: AbortSignal,
  platform: NodeJS.Platform = osPlatform(),
): Promise<LocalHardwareProfile | null> {
  const known = rememberedMachineHardwareProfile();
  if (known !== undefined) return known;
  const answers = new Map<string, CaptureResult | null>();
  const profileFrom = (runSysctl: (keys: readonly string[]) => string | null) =>
    readMachineHardwareProfile({ platform: () => platform, runSysctl });

  const questions: (readonly string[])[] = [];
  profileFrom((keys) => {
    questions.push(keys);
    return null;
  });
  await Promise.all(
    questions.map(async (keys) => {
      answers.set(keys.join(" "), await readSysctl(keys, signal));
    }),
  );
  const profile = profileFrom((keys) => {
    const answer = answers.get(keys.join(" "));
    return answer?.status === 0 ? answer.stdout : null;
  });
  if (![...answers.values()].includes(null)) rememberMachineHardwareProfile(profile);
  return profile;
}
