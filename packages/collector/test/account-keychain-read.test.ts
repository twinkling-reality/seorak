import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as childProcess from "node:child_process";
import type * as exec from "../src/resources/platform/exec.ts";

/** What the Keychain tool does when it is asked, and how it was asked. */
const tool = vi.hoisted(() => ({
  answer: null as { status: number | null; stdout: string; stderr?: string } | null,
  missing: false,
  late: false,
  takesMs: 0,
  waited: [] as string[][],
  blocked: [] as string[][],
  signals: [] as (AbortSignal | undefined)[],
  limits: [] as (number | undefined)[],
}));

vi.mock("node:child_process", async (original) => {
  const real = await original<typeof childProcess>();
  return {
    ...real,
    execFileSync: ((file: string, args: string[], ...rest: unknown[]) => {
      if (file !== "/usr/bin/security") return (real.execFileSync as Function)(file, args, ...rest);
      tool.blocked.push(args);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, tool.takesMs);
      return tool.answer?.stdout ?? "";
    }) as unknown as typeof real.execFileSync,
  };
});
vi.mock("../src/resources/platform/exec.ts", async (original) => {
  const real = await original<typeof exec>();
  return {
    ...real,
    runCapture: async (file: string, args: readonly string[], options: exec.CaptureOptions) => {
      if (file !== "/usr/bin/security") return await real.runCapture(file, args, options);
      tool.waited.push([...args]);
      tool.signals.push(options.signal);
      tool.limits.push(options.timeoutMs);
      await delay(tool.takesMs, undefined, { signal: options.signal }).catch(() => {});
      if (options.signal?.aborted) return null;
      if (tool.missing) options.onMissing?.();
      if (tool.late) options.onLimit?.();
      if (tool.answer === null || options.withStderr) return tool.answer;
      return { status: tool.answer.status, stdout: tool.answer.stdout };
    },
  };
});

const { defaultReadClaudeAccessToken, pollConnectedAccountQuotas, readAccountQuotaCache } = await import("../src/account-quota-probe.ts");
const { cmdAccounts } = await import("../src/accounts-cli.ts");
const { addOrUpdateAccountProfile, readAccountProfiles } = await import("../src/accounts-registry.ts");

describe("the Keychain read of a connected Claude Code profile", () => {
  const platform = process.platform;
  let home: string;
  let directory: string;
  const usage = async () => Response.json({ five_hour: { utilization: 12 }, seven_day: { utilization: 3 } });
  const poll = (fetchImpl: typeof fetch = usage, signal?: AbortSignal) =>
    pollConnectedAccountQuotas({ directory, homeDir: home, fetchImpl, ...(signal ? { signal } : {}) });

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    home = mkdtempSync(join(tmpdir(), "seorak-keychain-"));
    directory = join(home, "state");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(directory);
    addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: join(home, ".claude"),
      label: "one",
      quotaPollingEnabled: true,
      installHooks: false,
      directory,
      homeDir: home,
    });
    Object.assign(tool, { answer: null, missing: false, late: false, takesMs: 0, waited: [], blocked: [], signals: [], limits: [] });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    rmSync(home, { recursive: true, force: true });
  });

  it("leaves the thread to others while it waits, and asks with the token it got", async () => {
    tool.answer = { status: 0, stdout: `${JSON.stringify({ claudeAiOauth: { accessToken: "from-keychain" } })}\n` };
    tool.takesMs = 150;
    let turns = 0;
    const others = setInterval(() => { turns += 1; }, 10);
    let asked: unknown;
    const [outcome] = await poll((async (_url: unknown, init: RequestInit) => {
      asked = (init.headers as Record<string, string>).Authorization;
      return await usage();
    }) as typeof fetch);
    clearInterval(others);
    expect(outcome).toMatchObject({ status: "ok", polled: true });
    expect(asked).toBe("Bearer from-keychain");
    expect(turns).toBeGreaterThan(3);
    expect(tool.waited).toEqual([["find-generic-password", "-s", "Claude Code-credentials", "-w"]]);
    expect(tool.limits).toEqual([2_000]);
    expect(tool.blocked).toEqual([]);
  });

  it.each([
    ["has no such item", { status: 44, stdout: "" }, "no_credentials"],
    ["is locked", { status: 36, stdout: "" }, "keychain_denied"],
    ["says only in words that it was refused", { status: 1, stdout: "", stderr: "User interaction is not allowed." }, "keychain_denied"],
    ["does not answer in time", null, "keychain_denied", true],
    ["was killed or never started", null, "no_credentials"],
  ])("tells apart a Keychain that %s", async (_title, answer, code, late = false) => {
    Object.assign(tool, { answer, late });
    await poll();
    expect(Object.values(readAccountQuotaCache(directory))).toMatchObject([{ lastErrorCode: code }]);
  });

  it("asks under the second name of a linked folder too, after the first was refused", async () => {
    symlinkSync(join(home, ".claude"), join(home, "linked"));
    const read: string[] = [];
    tool.answer = { status: 36, stdout: "" };
    const profile = readAccountProfiles(directory)[0]!;
    expect(await defaultReadClaudeAccessToken({ ...profile, configDir: join(home, "linked") }, { nowMs: Date.now(), homeDir: home }))
      .toEqual({ kind: "keychain-denied" });
    for (const args of tool.waited) read.push(args[2]!);
    expect(read).toEqual(["Claude Code-credentials", expect.stringMatching(/^Claude Code-credentials-[0-9a-f]{8}$/)]);
  });

  it("finds no login where there is no Keychain tool", async () => {
    tool.missing = true;
    await poll();
    expect(Object.values(readAccountQuotaCache(directory))).toMatchObject([{ lastErrorCode: "no_credentials" }]);
  });

  it("sends no token of a profile whose polling was switched off during the read", async () => {
    tool.answer = { status: 0, stdout: JSON.stringify({ claudeAiOauth: { accessToken: "from-keychain" } }) };
    tool.takesMs = 50;
    let asked = 0;
    const polled = poll(async () => { asked += 1; return await usage(); });
    await vi.waitFor(() => expect(tool.waited).toHaveLength(1));
    addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: join(home, ".claude"),
      label: "one",
      quotaPollingEnabled: false,
      installHooks: false,
      directory,
      homeDir: home,
    });
    expect(await polled).toMatchObject([{ status: "disabled", polled: false, skippedReason: "disabled" }]);
    expect(asked).toBe(0);
    expect(readAccountQuotaCache(directory)).toEqual({});
  });

  it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const)(
    "ends with %s in seorak accounts refresh, which does not reach the tool itself",
    async (name, code) => {
      tool.takesMs = 60_000;
      const others = process.listenerCount(name);
      const refreshed = cmdAccounts(["refresh"], {}, { directory, homeDir: home });
      await vi.waitFor(() => expect(tool.signals).toHaveLength(1));
      expect(process.listenerCount(name)).toBe(others + 1);
      process.emit(name, name);
      expect(tool.signals[0]?.aborted).toBe(true);
      expect(await refreshed).toBe(code);
      expect(process.listenerCount(name)).toBe(others);
    },
  );

  it("ends with the stop of the daemon, and stores nothing about it", async () => {
    tool.takesMs = 60_000;
    const stop = new AbortController();
    const polled = poll(usage, stop.signal);
    await vi.waitFor(() => expect(tool.signals).toHaveLength(1));
    stop.abort();
    expect(await polled).toEqual([]);
    expect(readAccountQuotaCache(directory)).toEqual({});
  });
});
