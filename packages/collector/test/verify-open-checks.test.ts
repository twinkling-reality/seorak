/**
 * `seorak verify` names the checks behind a verdict: the ones that failed with no pass
 * recorded since, and the one whose pass is older than the last edits.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunVerificationReceipt, SessionEvent, VerificationCheckKind } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliVerifyResult } from "../src/cli-agent-tools.ts";
import { run } from "../src/cli.ts";
import { checkResult } from "../src/command-line/check-result.ts";
import { callResultFields } from "../src/command-line/held-check.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { repoIdentityOrCwd } from "../src/git.ts";

let root: string;
let folder: string;
let nowMs: number;

beforeEach(() => {
  // The temporary folder of a Mac lies behind a link, and verify looks up the real path.
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-verify-open-")));
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("SEORAK_DIR", join(root, "seorak"));
  vi.stubEnv("SEORAK_CONTROL_DIR", join(root, "control"));
  folder = join(root, "work");
  for (const dir of ["home", "seorak", "control", "work"]) mkdirSync(join(root, dir));
  nowMs = Date.now();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

type Step = "edit" | "read" | "lint && test | tail" | "failed test && push" | `${"pass" | "fail" | "unknown"} ${VerificationCheckKind}`;

/** Store one run whose steps are a second apart, the last one 30 s ago. */
function record(sessionId: string, steps: Step[], stored?: RunVerificationReceipt, agent = "claude-code"): void {
  const at = (index: number) => new Date(nowMs - (30 + steps.length - index) * 1_000).toISOString();
  const repo = repoIdentityOrCwd(folder)!;
  const events = [
    { kind: "session.start", eventId: `${sessionId}-start`, sessionId, at: at(0), ...repo, agent, agentVersion: "1" },
    ...steps.map((step, index) => {
      if (step === "failed test && push") {
        return {
          kind: "tool.call", eventId: `${sessionId}-${index}`, sessionId, at: at(index + 1), toolName: "Bash",
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
          ...callResultFields(checkResult("npm test && git push", 1), true),
        };
      }
      if (step === "read") {
        return {
          kind: "tool.call", eventId: `${sessionId}-${index}`, sessionId, at: at(index + 1), toolName: "Read",
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, errored: false,
        };
      }
      const isPiped = step === "lint && test | tail";
      const [result, verificationKind] = isPiped ? ["unknown", "test"] : step.split(" ");
      return {
        kind: "tool.call", eventId: `${sessionId}-${index}`, sessionId, at: at(index + 1),
        toolName: step === "edit" ? "Edit" : "Bash",
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
        ...(step === "edit" ? { fileId: index.toString(16).padStart(64, "0"), errored: false } : { verificationKind }),
        ...(result === "pass" || result === "fail"
          ? { errored: result === "fail", verificationPassed: result === "pass" }
          : {}),
        ...(isPiped ? { alsoPassedKinds: ["lint"] } : {}),
      };
    }),
    ...(stored ? [{ kind: "session.integrity", eventId: `${sessionId}-receipt`, sessionId, at: at(steps.length + 1), ...repo, receipt: stored }] : []),
  ] as SessionEvent[];
  expect(appendLocalEvents(events)).toBe(events.length);
}

let exitCode: number;
async function verify(...args: string[]): Promise<string[]> {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  exitCode = await run(["verify", "--cwd", folder, ...args]);
  const lines = log.mock.calls.flat().join("\n").split("\n");
  log.mockRestore();
  return lines;
}

const verifyJson = async (): Promise<CliVerifyResult> => JSON.parse((await verify("--json")).join("\n"));

const named = (lines: string[]) => lines.filter((line) => /^ {2}(failed, no|out of date)/.test(line));

describe("the checks behind a seorak verify verdict", () => {
  it.each<[string, Step[], string[], Partial<CliVerifyResult>]>([
    ["a failed check that a later pass of another kind does not close",
      ["edit", "fail test", "pass lint"],
      ["  failed, no pass recorded since: test"], { openFailures: ["test"] }],
    ["every failure that is open, strongest first",
      ["edit", "fail lint", "fail test", "pass build"],
      ["  failed, no pass recorded since: test, lint"], { openFailures: ["test", "lint"] }],
    ["the strongest pass when only a weaker check saw the last edits",
      ["edit", "pass test", "edit", "edit", "pass lint"],
      ["  out of date: 2 edits that the last passing test did not see"], { staleCheck: "test" }],
    ["one edit after a pass", ["pass build", "edit"],
      ["  out of date: 1 edit that the last passing build did not see"], { staleCheck: "build" }],
    ["an open failure beside an older pass of another kind",
      ["pass test", "edit", "fail lint"],
      ["  failed, no pass recorded since: lint", "  out of date: 1 edit that the last passing test did not see"],
      { openFailures: ["lint"], staleCheck: "test" }],
    ["a check that passed once and failed since, only as failed",
      ["pass test", "edit", "fail test"],
      ["  failed, no pass recorded since: test"], { openFailures: ["test"] }],
  ])("names %s", async (_name, steps, lines, fields) => {
    record("run", steps);
    expect(named(await verify())).toEqual(lines);
    const { openFailures, staleCheck } = await verifyJson();
    expect({ openFailures, staleCheck }).toEqual({ openFailures: undefined, staleCheck: undefined, ...fields });
  });

  it.each<[Step[], string[]]>([
    [["edit", "fail lint", "pass test"], ["  to record a pass, run lint in a command of its own, without a pipe"]],
    [["edit", "fail test", "fail lint"], ["  to record a pass, run each in a command of its own, without a pipe"]],
    [["edit", "fail test", "pass test"], []],
  ])("says how to record a pass after %j", async (steps, hint) => {
    record("run", steps);
    expect((await verify()).filter((line) => line.includes("to record a pass"))).toEqual(hint);
  });

  it.each<[string, Step[]]>([
    ["passed after the last edit", ["edit", "fail test", "pass test"]],
    ["was never run", ["edit"]],
    ["has no known result", ["edit", "unknown test"]],
  ])("names no check that %s", async (_name, steps) => {
    record("run", steps);
    expect(named(await verify())).toEqual([]);
    const result = await verifyJson();
    expect(result).not.toHaveProperty("openFailures");
    expect(result).not.toHaveProperty("staleCheck");
  });

  it.each<[Step[], string, string[]]>([
    [["edit", "lint && test | tail"], "clean [handoff: caution]", ["test"]],
    [["edit", "pass test", "unknown test"], "clean [handoff: caution]", ["test"]],
    [["edit", "pass test", "unknown lint", "unknown build"], "clean [handoff: caution]", ["build", "lint"]],
    [["edit", "unknown test"], "unverified [handoff: blocked]", ["test"]],
  ])("names the checks that ran last without a known result after %j", async (steps, verdict, unknown) => {
    record("run", steps);
    const lines = await verify("--strict");
    expect(exitCode).toBe(1);
    expect(lines[0]).toContain(verdict);
    expect(lines).toContain(`  last result not known: ${unknown.join(", ")}`);
    const rerun = unknown.length === 1 ? unknown[0] : "each";
    expect(lines).toContain(`  to record a result, run ${rerun} in the foreground, in a command of its own that fails when it finds nothing to check, without a pipe or a filter`);
    expect(await verifyJson()).toMatchObject({
      readyToFinish: false, unknownChecks: unknown, advisoryReasons: expect.arrayContaining(["check_result_unknown"]),
    });
  });

  it.each<[string, Step[]]>([
    ["the last call", []],
    ["followed by a call that proves nothing", ["read"]],
  ])("names the check of a line of which something failed, %s", async (_name, after) => {
    record("run", ["edit", "pass test", "failed test && push", ...after]);
    expect(await verify("--strict")).toContain("  last result not known: test");
    expect(exitCode).toBe(1);
    expect(await verifyJson()).toMatchObject({
      unknownChecks: ["test"], receipt: { status: "clean", verificationRunsTotal: 1, verificationRunsPassed: 1 },
    });
  });

  it.each(["cursor", "claude-code"])("says of %s alone that a check has to print something", async (agent) => {
    record("run", ["edit", "pass test", "unknown typecheck"], undefined, agent);
    const advice = "  Cursor does not tell a check that prints nothing from a declined one, so add && echo ok to it";
    expect((await verify()).includes(advice)).toBe(agent === "cursor");
  });

  it.each<[string, Step[]]>([
    ["that passed since", ["edit", "unknown test", "pass test"]],
    ["that never ran", ["edit", "pass lint"]],
    ["whose failure is open", ["edit", "fail test", "unknown test"]],
  ])("does not say so of a check %s", async (_name, steps) => {
    record("run", steps);
    expect((await verify()).join()).not.toContain("known result");
    expect(await verifyJson()).not.toHaveProperty("unknownChecks");
  });

  it("puts a session with such a check in front of a newer one that is ready", async () => {
    record("piped", ["edit", "lint && test | tail"]);
    record("fine", ["pass test"]);
    const lines = await verify();
    expect(lines[0]).toContain("[handoff: caution]");
    expect(lines).toContain("  last result not known: test");
    expect(lines.join("\n")).toMatch(/^ {4}claude-code piped: .*, last result not known: test$/m);
  });

  it("names nothing that a receipt stored under an older rule does not say", async () => {
    const hygiene = {
      diffInspected: false, testFilesDeleted: 0, testCasesDeleted: 0, skipsAdded: 0,
      suppressionsAdded: 0, editThrashFiles: 0, // and none of the counts that came later
    } as RunVerificationReceipt["hygiene"];
    record("run", ["edit", "pass test", "edit", "fail build", "pass lint"], {
      status: "clean", editCalls: 2, verifiedKinds: ["lint"], verificationRunsTotal: 3,
      verificationRunsPassed: 2, lastVerificationPassed: true, unverifiedEditsAfterCheck: 0, hygiene,
    });
    expect((await verify())[0]).toContain(": clean [");
    expect(named(await verify())).toEqual([]);
  });

  it("names them for each active session in the checkout", async () => {
    record("stale", ["edit", "pass test", "edit"]);
    record("failed", ["edit", "fail typecheck"]);
    const lines = await verify();
    expect(lines).toContainEqual(expect.stringMatching(/^ {4}claude-code stale: stale_verification .*, out of date: test$/));
    expect(lines).toContainEqual(expect.stringMatching(/^ {4}claude-code failed: unverified .*, failed, no pass recorded since: typecheck$/));
    expect((await verifyJson()).activeSessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: "stale", staleCheck: "test" }),
      expect.objectContaining({ sessionId: "failed", openFailures: ["typecheck"] }),
    ]));
  });
});
