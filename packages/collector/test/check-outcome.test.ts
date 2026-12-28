/**
 * How every reader takes the result of a check. The two ingest SDKs let a sender say it
 * with `errored`, with `verificationPassed`, or with both, and the receipt of the run
 * reads both, so a stat that read one of them would contradict it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@seorak/types";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildLocalDeveloperModel,
  buildLocalOverview,
  buildLocalReplay,
} from "../src/local-projection.ts";
import { buildCliScoreboard } from "../src/local-readings/cli-scoreboard.ts";
import { buildCliVerify } from "../src/local-readings/cli-verify.ts";
import { appendLocalEvents } from "../src/local-store.ts";

const T0 = Date.now() - 60 * 60_000;
const at = (minute: number): string => new Date(T0 + minute * 60_000).toISOString();

const call = (minute: number, fields: object) => ({
  kind: "tool.call" as const,
  eventId: `call-${minute}`,
  sessionId: "run",
  at: at(minute),
  toolName: "Bash",
  inputTokens: 100,
  outputTokens: 10,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  ...fields,
});
const edit = (minute: number) => call(minute, { toolName: "Edit", errored: false, fileId: "f".repeat(64) });

/** The test fails, then passes, and so does the typecheck; the lint is said to pass by a call that failed. */
const RUN = [
  {
    kind: "session.start",
    eventId: "start",
    sessionId: "run",
    at: at(0),
    repoId: "a".repeat(64),
    repoLabel: "atlas",
    agent: "claude-code",
    agentVersion: "1",
  },
  edit(1),
  call(2, { verificationKind: "test", errored: true }),
  edit(3),
  call(4, { verificationKind: "test", errored: false }),
  call(4.5, { verificationKind: "typecheck", errored: false }),
  call(5, { verificationKind: "lint", errored: true, verificationPassed: true }),
  call(6, { verificationKind: "build" }),
] as SessionEvent[];

describe("a check whose result only `errored` tells", () => {
  let directory: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "seorak-check-result-"));
    appendLocalEvents(RUN, directory);
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  const RATES = [
    { kind: "test", runs: 2, passed: 1 },
    { kind: "typecheck", runs: 1, passed: 1 },
    { kind: "lint", runs: 1, passed: 0 },
  ];

  it("counts in the pass rates of the overview, the Developer Model and the scoreboard", () => {
    const overview = buildLocalOverview({ directory, rangeDays: 7 });
    expect(overview.tools.verification).toMatchObject(RATES);
    expect(buildLocalDeveloperModel({ directory, rangeDays: 7 }).tools.verification).toMatchObject(RATES);
    expect(buildCliScoreboard({ directory, all: true }).verificationKindsObserved).toMatchObject(RATES);
  });

  it("closes the loop that the failure opened, in the cycles and in the recovery", () => {
    const { verificationLoops, contextDepth } = buildLocalOverview({ directory, rangeDays: 7 }).performance;
    expect(verificationLoops).toMatchObject({ resolvedCycles: 1, firstTryPasses: 1 });
    expect(verificationLoops.recovery).toMatchObject({ loops: 1, unresolved: 1 });
    expect(contextDepth.bands.map((b) => [b.verificationPassed, b.verificationRuns])).toContainEqual([2, 4]);
  });

  it("is in the replay what it is in the receipt", () => {
    const replay = buildLocalReplay("run", { directory });
    expect(replay!.moments.flatMap((m) => (m.verificationKind ? [m.verificationPassed] : []))).toEqual([
      false,
      true,
      true,
      false,
      undefined,
    ]);
    expect(replay!.keyframes.find((frame) => frame.kind === "verification-failed")?.at).toBe(at(2));
    expect(buildCliVerify({ sessionId: "run", skipGit: true, directory })?.receipt).toMatchObject({
      verificationRunsTotal: 5,
      verificationRunsPassed: 2,
      lastVerificationPassed: false,
    });
  });
});
