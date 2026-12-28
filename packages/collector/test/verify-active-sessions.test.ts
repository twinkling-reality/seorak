/**
 * `seorak verify` without `--session` when several agents share one checkout: the
 * verdict must not read ready while any active session there is blocked.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveCapabilities, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliVerifyResult } from "../src/cli-agent-tools.ts";
import { run } from "../src/cli.ts";
import { repoIdentity } from "../src/git.ts";
import { appendLocalEvents } from "../src/local-store.ts";

const CHECKOUT = "checkout-web";
const MINUTE_S = 60;

let root: string;
let checkout: string;
let repoId: string;
let nowMs: number;
let eventSeq = 0;
/** The time that git's log of HEAD gets, now when undefined. */
let committedAt: string | undefined;

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    "git",
    ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        ...(committedAt === undefined ? {} : { GIT_COMMITTER_DATE: committedAt }),
      },
    },
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-verify-active-"));
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("SEORAK_DIR", join(root, "seorak"));
  vi.stubEnv("SEORAK_CONTROL_DIR", join(root, "control"));
  checkout = join(root, CHECKOUT);
  for (const dir of ["home", "seorak", "control", CHECKOUT]) mkdirSync(join(root, dir));
  git(checkout, "init", "--quiet", "-b", "main");
  // Every session starts after the first commit and before the one that holds its edits.
  committedAt = new Date(Date.now() - 7 * 86_400_000).toISOString();
  git(checkout, "commit", "--quiet", "--allow-empty", "-m", "init");
  committedAt = undefined;
  writeFileSync(join(checkout, "app.ts"), "export const app = 1;\n");
  git(checkout, "add", "app.ts");
  git(checkout, "commit", "--quiet", "-m", "work");
  repoId = repoIdentity(checkout)!.repoId;
  nowMs = Date.now();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** A second checkout of the repository, so its sessions carry the same repo id. */
function addWorktree(label: string): void {
  git(checkout, "worktree", "add", "--quiet", join(root, label));
  expect(repoIdentity(join(root, label))).toEqual({ repoId, repoLabel: label });
}

const ago = (seconds: number): string => new Date(nowMs - seconds * 1_000).toISOString();

type Step = "edit" | "pass" | "fail" | "unknown" | "shell";

/** One session whose steps run a second apart, the last one `lastSeconds` ago. */
function session(
  sessionId: string,
  agent: string,
  lastSeconds: number,
  steps: Step[],
  options: { label?: string; ended?: boolean; asks?: boolean; showsChecks?: boolean } = {},
): SessionEvent[] {
  const events: SessionEvent[] = [
    {
      kind: "session.start",
      eventId: `${sessionId}-start`,
      sessionId,
      at: ago(lastSeconds + steps.length + 1),
      repoId,
      repoLabel: options.label ?? CHECKOUT,
      agent,
      agentVersion: "1.0.0",
      ...(options.showsChecks
        ? { capabilities: { ...resolveCapabilities(agent), verification: "both" as const } }
        : {}),
    },
  ];
  steps.forEach((step, index) => {
    eventSeq += 1;
    events.push({
      kind: "tool.call",
      eventId: `${sessionId}-${eventSeq}`,
      sessionId,
      at: ago(lastSeconds + steps.length - 1 - index),
      toolName: step === "edit" ? "Edit" : agent === "codex" ? "Shell" : "Bash",
      ...(step === "unknown" ? { verificationKind: "test" as const } : { errored: step === "fail" }),
      ...(step === "edit" ? { fileId: eventSeq.toString(16).padStart(64, "0") } : {}),
      ...(step === "pass" || step === "fail"
        ? { verificationKind: "test" as const, verificationPassed: step === "pass" }
        : {}),
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    });
  });
  if (options.asks) {
    events.push({
      kind: "session.notification",
      eventId: `${sessionId}-asks`,
      sessionId,
      at: ago(lastSeconds),
      notificationType: "permission_prompt",
    });
  }
  if (options.ended) {
    events.push({
      kind: "session.end",
      eventId: `${sessionId}-end`,
      sessionId,
      at: ago(lastSeconds),
      reason: "other",
    });
  }
  return events;
}

async function cli(...argv: string[]): Promise<{ code: number; out: string }> {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const code = await run(argv);
    return { code, out: log.mock.calls.flat().join("\n") };
  } finally {
    log.mockRestore();
  }
}

async function record(...sessions: SessionEvent[][]): Promise<void> {
  const file = join(root, "events.jsonl");
  writeFileSync(file, sessions.flat().map((event) => JSON.stringify(event)).join("\n"));
  expect((await cli("emit", "--local", "--file", file)).code).toBe(0);
}

const verify = (...flags: string[]) => cli("verify", "--cwd", checkout, ...flags);

async function verifyJson(...flags: string[]): Promise<CliVerifyResult> {
  return JSON.parse((await verify("--json", ...flags)).out) as CliVerifyResult;
}

/** 46 edits, 4 of 5 test runs passed, 2 edits after the last passing one. */
const STALE_CLAUDE: Step[] = [
  ...Array<Step>(44).fill("edit"),
  "pass", "fail", "pass", "pass", "pass",
  "edit", "edit",
];

describe("seorak verify with several active sessions in one checkout", () => {
  it("reports the claude-code session with unverified edits over a newer codex session that only ran shell calls", async () => {
    await record(
      session("claude-1", "claude-code", 90, STALE_CLAUDE),
      session("codex-1", "codex", 30, ["shell", "shell", "shell"]),
    );

    const human = await verify();
    expect(human.code).toBe(0);
    expect(human.out.split("\n")).toEqual([
      "seorak verify (checkout-web, claude-code): stale_verification [handoff: blocked]",
      "  edits: 46, check runs passed: 4/5, unverified edits after check: 2",
      "  out of date: 2 edits that the last passing test did not see",
      "  verified kinds: test",
      "  blocking reasons: stale_verification_after_edit",
      "  active sessions in the same checkout: 2",
      "    codex codex-1: no edits or check results recorded, passing checks not observable",
      "    claude-code claude-1: stale_verification [handoff: blocked], blocking reasons: stale_verification_after_edit, out of date: test",
      "  to judge one run alone: --session ID",
    ]);
    expect((await verify("--strict")).code).toBe(1);

    const json = await verifyJson();
    expect(json).toMatchObject({
      sessionId: "claude-1",
      status: "stale_verification",
      readyToFinish: false,
      handoff: { verdict: "blocked" },
    });
    expect(json.activeSessions).toEqual([
      {
        sessionId: "codex-1",
        agent: "codex",
        status: null,
        verdict: null,
        blockingReasons: [],
        editCalls: 0,
        verificationRunsTotal: 0,
        passingChecksObservable: false,
      },
      {
        sessionId: "claude-1",
        agent: "claude-code",
        status: "stale_verification",
        verdict: "blocked",
        blockingReasons: ["stale_verification_after_edit"],
        editCalls: 46,
        verificationRunsTotal: 5,
        passingChecksObservable: true,
        staleCheck: "test",
      },
    ]);

    // Naming a session still judges that session alone.
    const named = await verify("--session", "codex-1", "--strict");
    expect(named.code).toBe(0);
    expect(named.out).not.toContain("active sessions");
    expect(await verifyJson("--session", "claude-1")).not.toHaveProperty("activeSessions");
  });

  it("is blocked by an older session even when the newest one edited and verified its work", async () => {
    await record(
      session("older", "claude-code", 120, ["edit"]),
      session("newer", "claude-code", 30, ["edit", "pass"]),
    );
    const { code, out } = await verify("--strict");
    expect(code).toBe(1);
    expect(out).toContain("(checkout-web, claude-code): unverified [handoff: blocked]");
    expect(out).toContain("claude-code newer: clean [handoff: ready]");
  });

  it("is about an older blocked session, not about a newest one that only has a warning", async () => {
    // A skipped test in the working tree, which warns about every session without a receipt of its own.
    writeFileSync(join(checkout, "a.test.ts"), "it.skip('x', () => {});\n");
    git(checkout, "add", ".");
    await record(
      session("claude-1", "claude-code", 90, ["edit"]),
      session("claude-2", "claude-code", 30, ["edit", "pass"]),
    );
    const result = await verifyJson();
    expect(result.activeSessions?.map(({ sessionId, status }) => [sessionId, status])).toEqual([
      ["claude-2", "hygiene_warning"],
      ["claude-1", "unverified"],
    ]);
    expect(result).toMatchObject({ sessionId: "claude-1", status: "unverified" });
  });

  it("does not say that nothing is recorded of a run that only ran a passing test", async () => {
    await record(session("claude-1", "claude-code", 90, ["pass"]));
    expect((await verify()).out).not.toContain("not verified");
    await record(session("claude-2", "claude-code", 30, ["edit", "pass"]));
    const { out } = await verify();
    expect(out).toContain("    claude-code claude-1: clean [handoff: ready]");
    expect(out).not.toContain("no edits or check results recorded");
  });

  it("is ready when nothing is blocked, and says so about the session that has edits", async () => {
    await record(
      session("claude-1", "claude-code", 90, ["edit", "pass"]),
      session("codex-1", "codex", 30, ["shell"]),
    );
    const { code, out } = await verify("--strict");
    expect(code).toBe(0);
    expect(out).toContain("(checkout-web, claude-code): clean [handoff: ready]");
    expect(out).toContain("codex codex-1: no edits or check results recorded, passing checks not observable");
    expect(out).not.toMatch(/codex.*(clean|ready)/);
  });

  it("blocks on a codex session that edited, and says why it cannot clear", async () => {
    await record(
      session("codex-1", "codex", 90, ["edit", "shell"]),
      session("claude-1", "claude-code", 30, ["edit", "pass"]),
    );
    const { code, out } = await verify("--strict");
    expect(code).toBe(1);
    expect(out).toContain("(checkout-web, codex): unverified [handoff: blocked]");
    expect(out).toContain(
      "codex codex-1: unverified [handoff: blocked], blocking reasons: unverified_edits, passing checks not observable",
    );
  });

  it("is blocked by an active session when the newest one has already ended", async () => {
    await record(
      session("active", "claude-code", 120, ["edit"]),
      session("ended", "claude-code", 30, ["edit", "pass"], { ended: true }),
    );
    const result = await verifyJson();
    expect(result.sessionId).toBe("active");
    expect(result.handoff.verdict).toBe("blocked");
    expect(result.activeSessions?.map((entry) => entry.sessionId)).toEqual(["active"]);
  });

  it("counts a session that was resumed after it ended, and not one that only reported a turn late", async () => {
    const later = (sessionId: string, seconds: number, step: Step) =>
      session(sessionId, "claude-code", seconds, [step]);
    await record(
      session("resumed", "claude-code", 200, ["edit", "pass"], { ended: true }),
      session("ended", "claude-code", 190, ["edit"], { ended: true }),
      [{ kind: "session.turn", eventId: "late-turn", sessionId: "ended", at: ago(180), outcome: "completed" }],
      session("claude-1", "claude-code", 30, ["edit", "pass"]),
    );
    expect((await verify("--strict")).code).toBe(0);

    await record(later("resumed", 60, "edit").map((event) => ({ ...event, eventId: `again-${event.eventId}` })));
    const result = await verifyJson();
    expect(result).toMatchObject({ sessionId: "resumed", handoff: { verdict: "blocked" } });
    expect(result.activeSessions?.map((entry) => entry.sessionId)).toEqual(["claude-1", "resumed"]);

    // The end of the run before the resume can also arrive after the resume's first call.
    await record([{ kind: "session.end", eventId: "late-end", sessionId: "resumed", at: ago(70), reason: "other" }]);
    expect((await verifyJson()).activeSessions?.map((entry) => entry.sessionId)).toEqual(["claude-1", "resumed"]);
  });

  it("counts a resumed session whose new rows an older build stored with an offset", async () => {
    await record(
      session("resumed", "claude-code", 200, ["edit", "pass"], { ended: true }),
      session("claude-1", "claude-code", 30, ["edit", "pass"]),
    );
    const again = session("resumed", "claude-code", 60, ["edit"])
      .map((event) => ({ ...event, eventId: `again-${event.eventId}` }));
    await record(again);
    const behindUtc = (at: string) => `${new Date(Date.parse(at) - 9 * 60 * MINUTE_S * 1_000).toISOString().slice(0, -1)}-09:00`;
    const database = new DatabaseSync(join(root, "seorak", "history.sqlite"));
    const respell = database.prepare("UPDATE local_event SET at = ? WHERE event_id = ?");
    for (const event of again) expect(respell.run(behindUtc(event.at), event.eventId).changes).toBe(1);
    database.prepare("UPDATE local_session SET ended_at = ? WHERE session_id = 'resumed'").run(ago(200));
    database.close();
    expect((await verifyJson()).activeSessions?.map((entry) => entry.sessionId)).toEqual(["claude-1", "resumed"]);
  });

  it("keeps the answer about one session when no other session is active in this checkout", async () => {
    addWorktree("checkout-web-b");
    await record(
      session("only", "codex", 30, ["shell"]),
      session("ended", "claude-code", 60, ["edit"], { ended: true }),
      session("silent", "claude-code", 31 * MINUTE_S, ["edit"]),
      session("worktree", "claude-code", 60, ["edit"], { label: "checkout-web-b" }),
    );
    const { code, out } = await verify("--strict");
    expect(code).toBe(0);
    expect(out.split("\n")).toEqual([
      "seorak verify (checkout-web, codex): clean [handoff: ready]",
      "  edits: 0, check runs passed: 0/0, unverified edits after check: 0",
      "  not verified: no edits or check results recorded, passing checks not observable",
    ]);
    expect(await verifyJson()).not.toHaveProperty("activeSessions");
  });

  it("counts a session that has waited for the developer for hours, and forgets it after a day", async () => {
    const HOUR_S = 60 * MINUTE_S;
    await record(
      session("forgotten", "claude-code", 25 * HOUR_S, ["edit"], { asks: true }),
      session("claude-1", "claude-code", 30, ["edit", "pass"]),
    );
    expect((await verify("--strict")).code).toBe(0);

    await record(session("waiting", "claude-code", 3 * HOUR_S, ["edit"], { asks: true }));
    const { code, out } = await verify("--strict");
    expect(code).toBe(1);
    expect(out).toContain("(checkout-web, claude-code): unverified [handoff: blocked]");
    expect(out).toContain("  active sessions in the same checkout: 1, 1 waiting for you\n");
    expect(out).toContain(
      "claude-code waiting (waiting for you): unverified [handoff: blocked], blocking reasons: unverified_edits",
    );
    expect((await verifyJson()).activeSessions).toMatchObject([
      { sessionId: "claude-1" },
      { sessionId: "waiting", awaitingInput: true },
    ]);
  });

  it.each([
    ["a denied one, once its turn ended", "session.turn", { outcome: "completed" }],
    ["one the developer typed an answer to", "session.prompt", {}],
  ] as const)("stops counting %s, as waiting", async (_name, kind, facts) => {
    const sessionId = "answered";
    await record(
      session(sessionId, "claude-code", 5 * 60 * MINUTE_S, ["edit"], { asks: true }),
      [
        { kind, eventId: "answer", sessionId, at: ago(4 * 60 * MINUTE_S), ...facts } as SessionEvent,
        { kind: "session.notification", eventId: "idle", sessionId, at: ago(3 * 60 * MINUTE_S), notificationType: "idle_prompt" },
      ],
      session("claude-1", "claude-code", 30, ["edit", "pass"]),
    );
    expect((await verify("--strict")).code).toBe(0);
    expect(await verifyJson()).not.toHaveProperty("activeSessions");
  });

  it("marks a resumed session that waits for the developer", async () => {
    await record(
      session("resumed", "claude-code", 6 * 60 * MINUTE_S, ["edit"], { ended: true }),
      session("claude-1", "claude-code", 30, ["edit", "pass"]),
    );
    await record(
      session("resumed", "claude-code", 5 * 60 * MINUTE_S, ["edit"], { asks: true })
        .map((event) => ({ ...event, eventId: `again-${event.eventId}` })),
    );
    expect((await verifyJson()).activeSessions).toMatchObject([
      { sessionId: "claude-1" },
      { sessionId: "resumed", awaitingInput: true },
    ]);
  });

  it("counts a silent session from the moment the developer types a prompt", async () => {
    await record(
      session("back", "claude-code", 50 * MINUTE_S, ["edit"]),
      session("claude-1", "claude-code", 30, ["edit", "pass"]),
    );
    expect((await verify("--strict")).code).toBe(0);
    await record([{ kind: "session.prompt", eventId: "prompt", sessionId: "back", at: ago(5) }]);
    expect(await verifyJson()).toMatchObject({ sessionId: "back", handoff: { verdict: "blocked" } });
    expect((await verify("--strict")).code).toBe(1);
  });

  it("does not call a check without a known result a verification", async () => {
    await record(session("unknown", "antigravity", 30, ["unknown"]));
    expect((await verify()).out).toContain("  not verified: no edits or check results recorded");
    await record(session("claude-1", "claude-code", 60, ["edit", "pass"]));
    expect((await verify()).out).toContain("    antigravity unknown: no edits or check results recorded");
  });

  it("says of a single codex session with edits why it is blocked, and of a verified run nothing new", async () => {
    await record(session("codex-1", "codex", 90, ["edit", "shell"]));
    expect((await verify()).out.split("\n")).toEqual([
      "seorak verify (checkout-web, codex): unverified [handoff: blocked]",
      "  edits: 1, check runs passed: 0/0, unverified edits after check: 0",
      "  not verified: passing checks not observable",
      "  blocking reasons: unverified_edits",
    ]);
    expect(await verifyJson()).toMatchObject({ passingChecksObservable: false });
    await record(session("codex-2", "codex", 60, ["edit", "fail"]));
    const failed = (await verify("--session", "codex-2")).out;
    expect(failed).toContain("  failed, no pass recorded since: test\n");
    expect(failed).not.toContain("to record a pass");

    await record(session("claude-1", "claude-code", 30, ["edit", "pass"], { ended: true }));
    expect((await verify("--session", "claude-1")).out.split("\n")).toEqual([
      "seorak verify (checkout-web, claude-code): clean [handoff: ready]",
      "  edits: 1, check runs passed: 1/1, unverified edits after check: 0",
      "  verified kinds: test",
    ]);
    expect(await verifyJson("--session", "claude-1")).not.toHaveProperty("passingChecksObservable");
  });

  it("judges a codex session that reports its checks like any other", async () => {
    await record(session("codex-1", "codex", 90, ["edit"], { showsChecks: true }));
    expect((await verify()).out.split("\n")).toEqual([
      "seorak verify (checkout-web, codex): unverified [handoff: blocked]",
      "  edits: 1, check runs passed: 0/0, unverified edits after check: 0",
      "  blocking reasons: unverified_edits",
    ]);
    expect((await verify("--strict")).code).toBe(1);

    await record(session("codex-2", "codex", 30, ["edit", "pass"], { showsChecks: true, ended: true }));
    expect((await verify("--session", "codex-2")).out).toContain("codex): clean [handoff: ready]");
    expect((await verify("--session", "codex-2", "--strict")).code).toBe(0);
  });

  it("counts a session recorded under a name that is no other checkout's", async () => {
    addWorktree("checkout-web-b");
    await record(
      session("before-a-rename", "claude-code", 90, ["edit"], { label: "checkout-old" }),
      session("here", "claude-code", 30, ["edit", "pass"]),
    );
    expect((await verify("--strict")).code).toBe(1);
    expect((await verifyJson()).activeSessions).toHaveLength(2);
  });

  it("takes a recorded pass as observed, whatever the agent declares", async () => {
    await record(session("ingest-1", "salidium", 30, ["edit", "pass"]));
    const { out } = await verify();
    expect(out).toContain("(checkout-web, salidium): clean [handoff: ready]");
    expect(out).not.toContain("not verified");
    expect(await verifyJson()).not.toHaveProperty("passingChecksObservable");
  });

  it("names the ended run that blocks above a list of active ones that do not", async () => {
    await record(
      session("active", "claude-code", 120, ["edit", "pass"]),
      session("ended", "claude-code", 30, ["edit"], { ended: true }),
    );
    const { code, out } = await verify("--strict");
    expect(code).toBe(1);
    expect(out.split("\n").slice(-4)).toEqual([
      "  this newest run is no longer active: ended",
      "  active sessions in the same checkout: 1",
      "    claude-code active: clean [handoff: ready]",
      "  to judge one run alone: --session ID",
    ]);
  });

  it("finds the blocked session in this worktree when the newest session is in another", async () => {
    addWorktree("checkout-web-b");
    await record(
      session("here", "claude-code", 90, ["edit"]),
      session("elsewhere", "claude-code", 30, ["edit", "pass"], { label: "checkout-web-b" }),
    );
    const result = await verifyJson();
    expect(result.sessionId).toBe("here");
    expect(result.handoff.verdict).toBe("blocked");
  });

  it("judges the checkout's own ended run, and no session of the worktree that has a newer one", async () => {
    addWorktree("checkout-web-b");
    await record(
      session("here", "claude-code", 90, ["edit", "pass"], { ended: true }),
      session("elsewhere", "claude-code", 60, ["edit"], { label: "checkout-web-b" }),
      session("elsewhere-newer", "claude-code", 30, ["edit"], { label: "checkout-web-b" }),
    );
    const result = await verifyJson();
    expect(result).toMatchObject({ sessionId: "here", repoLabel: CHECKOUT, readyToFinish: true });
    expect(result).not.toHaveProperty("activeSessions");
  });

  it("fails strict for an older session that is not blocked but would fail strict alone", async () => {
    const thrash = session("older", "claude-code", 120, ["edit", "fail", "edit", "fail", "edit", "pass"]).map(
      (event) => ("fileId" in event ? { ...event, fileId: "f".repeat(64) } : event),
    );
    await record(thrash, session("newer", "claude-code", 30, ["edit", "pass"]));
    expect((await verify("--session", "older", "--strict")).code).toBe(1);

    const { code, out } = await verify("--strict");
    expect(code).toBe(1);
    expect(out).toContain("(checkout-web, claude-code): hygiene_warning [handoff: caution]");
  });

  it("reads every session at one instant while another process keeps storing calls", async () => {
    await record(
      session("older", "claude-code", 120, ["edit", "pass"]),
      session("newer", "claude-code", 30, ["edit", "pass"]),
    );
    const late = session("older", "claude-code", 1, ["edit"]).slice(1);
    const { prepare } = DatabaseSync.prototype;
    const spy = vi
      .spyOn(DatabaseSync.prototype, "prepare")
      .mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql.includes("FROM local_event")) {
          spy.mockRestore();
          appendLocalEvents(late);
        }
        return prepare.call(this, sql);
      });
    const during = await verifyJson();
    expect(during.activeSessions?.map(({ status }) => status)).toEqual(["clean", "clean"]);
    expect((await verifyJson()).handoff.verdict).toBe("blocked");
  });
});
