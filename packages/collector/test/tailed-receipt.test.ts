/**
 * tailed-receipt.test.ts: a session read from an agent's own log earns the receipt
 * that the same calls earn anywhere else, wherever the daemon stopped in between.
 *
 * Every history is a string of letters: `E` and `F` edit two files, `T` `B` `Y` `L`
 * are a passing test, build, typecheck and lint, and a small letter is that check
 * failing. `2` is one line that passed a lint and a test. Each agent's driver writes them the way that agent does.
 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionEvent, SessionIntegrityEvent, ToolCallEvent, VerificationCheckKind } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_WAITING_CALLS } from "../src/adapters/codex.ts";
import { pollAntigravityOnce } from "../src/antigravity-tailer.ts";
import { sweepCodexRollouts } from "../src/codex-tailer.ts";
import { computeRunVerificationReceipt } from "../src/integrity/receipt.ts";
import { buildCliVerify } from "../src/local-readings/cli-verify.ts";
import { pollOpenCodeOnce } from "../src/opencode-tailer.ts";
import { loadRegistry, registerRepoFromCwd } from "../src/registry.ts";

const START = Date.parse("2026-12-01T10:00:00.000Z");
const ACTIVATED = "2020-01-01T00:00:00.000Z";
const atStep = (step: number): string => new Date(START + step * 1000).toISOString();

const CHECKS: Record<string, { kind: VerificationCheckKind; command: string }> = {
  t: { kind: "test", command: "npm test" },
  b: { kind: "build", command: "npm run build" },
  y: { kind: "typecheck", command: "tsc --noEmit" },
  l: { kind: "lint", command: "eslint ." },
  "2": { kind: "test", command: "npm run lint && npm test" },
};

type Step = { file: string } | { command: string; kind: VerificationCheckKind; passed: boolean };

function stepOf(letter: string): Step {
  if (letter === "E" || letter === "F") return { file: letter === "E" ? "a.ts" : "b.ts" };
  const check = CHECKS[letter.toLowerCase()]!;
  return { ...check, passed: letter === letter.toUpperCase() };
}

/** The receipt that the rule itself gives these calls, with no tailer in between. */
function expectedReceipt(history: string) {
  const calls = [...history].map((letter, i) => {
    const step = stepOf(letter);
    return {
      kind: "tool.call",
      eventId: `e${String(i).padStart(4, "0")}`,
      sessionId: "s",
      at: atStep(i),
      ...("file" in step
        ? { toolName: "Edit", fileId: step.file }
        : { toolName: "Bash", verificationKind: step.kind, errored: !step.passed }),
      ...(letter === "2" ? { alsoPassedKinds: ["lint"] } : {}),
    } as unknown as SessionEvent;
  });
  return computeRunVerificationReceipt(calls);
}

interface Driver {
  statePath(): string;
  open(): void;
  append(letter: string, step: number): void;
  tick(nowIso: string): Promise<unknown>;
}

let sandbox: string;
const NAMES = [
  "SEORAK_DIR",
  "SEORAK_CODEX_DIR",
  "SEORAK_MOMENTUM",
  "SEORAK_OPENCODE",
  "SEORAK_ANTIGRAVITY",
] as const;
const saved = NAMES.map((name) => [name, process.env[name]] as const);

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-tailed-receipt-"));
  for (const name of NAMES) delete process.env[name];
  process.env.SEORAK_DIR = sandbox;
  process.env.SEORAK_CODEX_DIR = join(sandbox, "codex");
  process.env.SEORAK_MOMENTUM = "0";
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(sandbox, { recursive: true, force: true });
});

const CODEX_ID = "019f4ccd-0cea-7492-a137-e55d0be08fee";

function codexDriver(): Driver & {
  finish(callId: string, step: number, passed: boolean): void;
} {
  const file = join(sandbox, "codex", "2026", "12", "01", `rollout-2026-12-01T10-00-00-${CODEX_ID}.jsonl`);
  const write = (step: number, type: string, payload: Record<string, unknown>): void =>
    appendFileSync(file, `${JSON.stringify({ timestamp: atStep(step), type, payload })}\n`);
  return {
    statePath: () => join(sandbox, "codex-tail.json"),
    open() {
      mkdirSync(join(file, ".."), { recursive: true });
      write(0, "session_meta", { id: CODEX_ID, cwd: sandbox, cli_version: "0.142.5" });
    },
    append(letter, i) {
      const step = stepOf(letter);
      if ("file" in step) {
        write(i, "event_msg", {
          type: "patch_apply_end",
          call_id: `c${i}`,
          success: true,
          changes: { [join(sandbox, step.file)]: { type: "update", unified_diff: "-a\n+b" } },
        });
        return;
      }
      write(i, "response_item", {
        type: "function_call",
        name: "exec_command",
        call_id: `c${i}`,
        arguments: JSON.stringify({ cmd: step.command }),
      });
      write(i, "response_item", {
        type: "function_call_output",
        call_id: `c${i}`,
        output: `Wall time: 0.1 seconds\nProcess exited with code ${step.passed ? 0 : 1}\nOutput:\n`,
      });
    },
    finish: (callId, step, passed) =>
      write(step, "response_item", {
        type: "function_call_output",
        call_id: callId,
        output: `Process exited with code ${passed ? 0 : 1}\nOutput:\n`,
      }),
    tick: (nowIso) => sweepCodexRollouts(nowIso),
  };
}

function antigravityDriver(): Driver {
  const root = join(sandbox, "antigravity");
  const logs = join(
    root,
    "brain",
    "76000000-0000-4000-8000-000000000001",
    ".system_generated",
    "logs",
  );
  const write = (row: object): void =>
    appendFileSync(join(logs, "transcript.jsonl"), `${JSON.stringify(row)}\n`);
  return {
    statePath: () => join(sandbox, "antigravity-tail.json"),
    open() {
      mkdirSync(logs, { recursive: true });
      write({ type: "USER_INPUT", created_at: atStep(0) });
    },
    append(letter, i) {
      const step = stepOf(letter);
      const call =
        "file" in step
          ? {
              name: "edit_file",
              args: { Path: join(sandbox, step.file), Target: "a", Replacement: "b" },
            }
          : { name: "run_command", args: { CommandLine: step.command } };
      write({ type: "PLANNER_RESPONSE", created_at: atStep(i), tool_calls: [call] });
      write({
        type: "GENERIC",
        created_at: atStep(i),
        status: "DONE",
        content:
          "file" in step
            ? "Made 1 replacement"
            : `Command exited with code ${step.passed ? 0 : 1}.`,
      });
    },
    tick: (nowIso) =>
      pollAntigravityOnce({
        antigravityDirs: [root],
        collectorDirectory: sandbox,
        activatedAt: ACTIVATED,
        nowIso,
      }),
  };
}

function opencodeDriver(): Driver {
  const dbPath = join(sandbox, "opencode.db");
  const withDb = (use: (db: DatabaseSync) => void): void => {
    const db = new DatabaseSync(dbPath);
    try {
      use(db);
    } finally {
      db.close();
    }
  };
  return {
    statePath: () => join(sandbox, "opencode-tail.json"),
    open() {
      withDb((db) => {
        db.exec(`
          CREATE TABLE session_v2 (
            id TEXT PRIMARY KEY, directory TEXT, version TEXT, parent_id TEXT,
            fork_session_id TEXT, time_created INTEGER, time_updated INTEGER,
            time_idle INTEGER, idle_outcome TEXT
          );
          CREATE TABLE session_message (
            session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
            data TEXT, time_created INTEGER, PRIMARY KEY (session_id, seq)
          );
        `);
        db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, NULL)").run(
          "ses_1",
          sandbox,
          "2.1.0",
          START,
          START,
          START,
        );
      });
    },
    append(letter, i) {
      const step = stepOf(letter);
      const tool =
        "file" in step
          ? {
              tool: "edit",
              state: {
                status: "completed",
                input: { filePath: join(sandbox, step.file), oldString: "a", newString: "b" },
              },
            }
          : {
              tool: "bash",
              state: {
                status: "completed",
                input: { command: step.command },
                metadata: { exit: step.passed ? 0 : 1 },
              },
            };
      withDb((db) => {
        db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
          "ses_1",
          i + 1,
          "assistant",
          JSON.stringify({ content: [{ type: "tool", ...tool }] }),
          START + i * 1000,
        );
        db.prepare("UPDATE session_v2 SET time_updated = ?, time_idle = ?").run(
          START + i * 1000,
          START + i * 1000,
        );
      });
    },
    tick: (nowIso) =>
      pollOpenCodeOnce({ dbPath, collectorDirectory: sandbox, activatedAt: ACTIVATED, nowIso }),
  };
}

const IDLE_AT = "2026-12-01T14:00:00.000Z";

function storedReceipts(): SessionIntegrityEvent[] {
  return readFileSync(join(sandbox, "events.jsonl"), "utf8")
    .split("\n")
    .filter((row) => row.length > 0)
    .map((row) => JSON.parse(row) as SessionEvent)
    .filter((event): event is SessionIntegrityEvent => event.kind === "session.integrity");
}

/** Tail one history, with a tick of its own after each step that `cutAfter` names. */
async function tail(
  driver: Driver,
  history: string,
  cutAfter: (step: number) => boolean,
): Promise<SessionIntegrityEvent[]> {
  driver.open();
  for (const [i, letter] of [...history].entries()) {
    driver.append(letter, i);
    if (cutAfter(i)) await driver.tick(atStep(i));
  }
  await driver.tick(atStep(history.length));
  await driver.tick(IDLE_AT);
  return storedReceipts();
}

/** Drop what the saved state says the session earned, as a build that kept none leaves it. */
function loseCounts(driver: Driver, also: Record<string, unknown> = {}): void {
  const state = JSON.parse(readFileSync(driver.statePath(), "utf8")) as Record<string, unknown>;
  const entries = Object.values((state.files ?? state.sessions) as Record<string, object>);
  expect(entries).toHaveLength(1);
  delete (entries[0] as { receipt?: unknown }).receipt;
  Object.assign(entries[0]!, also);
  writeFileSync(driver.statePath(), JSON.stringify(state));
}

describe.each([
  ["codex", codexDriver],
  ["antigravity", antigravityDriver],
  ["opencode", opencodeDriver],
] as const)("the receipt of a tailed %s session", (_agent, driverOf) => {
  it.each(["ET", "EEET", "ETEt", "EFEFET", "ETFT", "EtL", "L", "El2", "E2El", ""])(
    "is the one its calls earn: %s",
    async (history) => {
      const [event, ...more] = await tail(driverOf(), history, () => false);
      expect(more).toEqual([]);
      expect(event?.receipt).toEqual(expectedReceipt(history));
    },
  );

  it("is the same wherever the daemon restarts between two calls", async () => {
    const history = "ElE2FEtEFTLEbFBEl2";
    const events = await tail(driverOf(), history, () => true);
    expect(events.map((event) => event.receipt)).toEqual([expectedReceipt(history)]);
  });

  it.each([
    ["TEEE", "L"],
    ["t", "L"],
    ["ET", "E"],
    ["", "Et"],
  ])("is earned again from the log when the state lost it: %s, then %s", async (before, after) => {
    const driver = driverOf();
    driver.open();
    for (const [i, letter] of [...before].entries()) driver.append(letter, i);
    await driver.tick(atStep(before.length));
    loseCounts(driver);

    // Alone, a pass that follows would read as a run that checked everything it had.
    for (const [i, letter] of [...after].entries()) driver.append(letter, before.length + i);
    await driver.tick(atStep(before.length + after.length));
    await driver.tick(IDLE_AT);
    expect(storedReceipts().map((event) => event.receipt)).toEqual([
      expectedReceipt(before + after),
    ]);
  });

  it("counts no call twice when the rows it was read from could not be stored", async () => {
    const driver = driverOf();
    driver.open();
    driver.append("E", 0);
    await driver.tick(atStep(1));
    for (const [i, letter] of [..."EFEt"].entries()) driver.append(letter, i + 1);

    const log = join(sandbox, "events.jsonl");
    renameSync(log, `${log}.kept`);
    mkdirSync(log);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await driver.tick(atStep(5));
    await driver.tick(atStep(6));
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
    rmSync(log, { recursive: true });
    renameSync(`${log}.kept`, log);

    await driver.tick(atStep(7));
    await driver.tick(IDLE_AT);
    expect(storedReceipts().map((event) => event.receipt)).toEqual([expectedReceipt("EEFEt")]);
  });

  it("covers the whole conversation again when it goes on after an idle end", async () => {
    const driver = driverOf();
    driver.open();
    for (const [i, letter] of [..."ETE"].entries()) driver.append(letter, i);
    await driver.tick(atStep(3));
    await driver.tick(IDLE_AT);
    driver.append("L", 5 * 3600);
    await driver.tick(atStep(5 * 3600));
    await driver.tick("2026-12-01T20:00:00.000Z");
    expect(storedReceipts().map((event) => event.receipt)).toEqual([
      expectedReceipt("ETE"),
      expectedReceipt("ETEL"),
    ]);
  });

  it("is earned again from every row of a log longer than one tick reads", async () => {
    const driver = driverOf();
    driver.open();
    const history = `T${"E".repeat(520)}t${"F".repeat(520)}`;
    for (const [i, letter] of [...history].entries()) driver.append(letter, i);
    for (let tick = 0; tick < 6; tick += 1) await driver.tick(atStep(history.length));
    loseCounts(driver);
    await driver.tick(IDLE_AT);
    expect(storedReceipts().map((event) => event.receipt)).toEqual([expectedReceipt(history)]);
  });

  it("gives the event loop turns while it is earned again from a long log", async () => {
    const driver = driverOf();
    driver.open();
    const history = "E".repeat(1_600);
    for (const [i, letter] of [...history].entries()) driver.append(letter, i);
    for (let tick = 0; tick < 8; tick += 1) await driver.tick(atStep(history.length));
    loseCounts(driver);
    const parse = vi.spyOn(JSON, "parse");
    const parsedByTurn = [0];
    let over = false;
    const done = driver.tick(IDLE_AT).finally(() => (over = true));
    while (!over) {
      parsedByTurn.push(parse.mock.calls.length);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await done;
    const total = parse.mock.calls.length;
    parse.mockRestore();
    expect(total).toBeGreaterThan(history.length);
    const steps = [...parsedByTurn.slice(1), total].map((count, i) => count - parsedByTurn[i]!);
    expect(Math.max(...steps)).toBeLessThan(total / 2);
    expect(storedReceipts().map((event) => event.receipt)).toEqual([expectedReceipt(history)]);
  });

  it("replaces a receipt that an earlier build stored before the session went on", async () => {
    const driver = driverOf();
    await tail(driver, "ET", () => false);
    loseCounts(driver);
    driver.append("E", 2);
    await driver.tick(IDLE_AT);
    await driver.tick("2026-12-01T15:00:00.000Z");
    expect(storedReceipts().map((event) => event.receipt.status)).toEqual([
      "clean",
      "stale_verification",
    ]);
  });
});

describe("a check that fails after the receipt was stored while it ran", () => {
  const minute = (at: number): number => at * 60;
  const verify = (at: number) =>
    buildCliVerify({
      sessionId: storedReceipts()[0]!.sessionId, directory: sandbox, nowMs: START + minute(at) * 1000, skipGit: true,
    });

  /** The test has passed, then runs again from minute 2 to minute 42. */
  const runs: Array<[string, () => { driver: Driver; begin(): void; fail(): void }]> = [
    // It waited for approval, which the duration leaves out.
    ["codex", () => {
      const file = join(sandbox, "codex", "2026", "12", "01", `rollout-2026-12-01T10-00-00-${CODEX_ID}.jsonl`);
      const write = (at: number, type: string, payload: object) =>
        appendFileSync(file, `${JSON.stringify({ timestamp: atStep(minute(at)), type, payload })}\n`);
      const item = (at: number, fields: object) => write(at, "event_msg", { type: "item_completed", item: fields });
      const driver = codexDriver();
      return {
        driver: {
          ...driver,
          open() {
            mkdirSync(join(file, ".."), { recursive: true });
            write(0, "session_meta", { id: CODEX_ID, cwd: sandbox, cli_version: "0.180.0" });
            item(0, { type: "UserMessage", id: "u" });
          },
        },
        begin() {
          write(2, "response_item", { type: "function_call", name: "exec_command", call_id: "long", arguments: '{"cmd":"npm test"}' });
        },
        fail: () =>
          item(42, {
            type: "CommandExecution", id: "long", command: ["/bin/bash", "-lc", "npm test"], status: "completed",
            exit_code: 1, duration: { secs: 20, nanos: 0 },
          }),
      };
    }],
    // Two calls in one response get no duration.
    ["antigravity", () => {
      const file = join(
        sandbox, "antigravity", "brain", "76000000-0000-4000-8000-000000000001", ".system_generated", "logs", "transcript.jsonl",
      );
      const write = (at: number, row: object) =>
        appendFileSync(file, `${JSON.stringify({ ...row, created_at: atStep(minute(at)) })}\n`);
      const test = { name: "run_command", args: { CommandLine: "npm test" } };
      return {
        driver: antigravityDriver(),
        begin() {
          write(2, { type: "PLANNER_RESPONSE", step_index: 5, tool_calls: [test, test] });
          write(2, { type: "GENERIC", step_index: 6, status: "RUNNING" });
        },
        fail() {
          for (const step_index of [6, 7]) {
            write(42, { type: "GENERIC", step_index, status: "DONE", content: "Command exited with code 1." });
          }
        },
      };
    }],
    // The call is dated by the reply, which began before the tool.
    ["opencode", () => {
      const store = (state: object, time: object, updated: number, sql: string) => {
        const db = new DatabaseSync(join(sandbox, "opencode.db"));
        try {
          const data = { time, content: [{ type: "tool", tool: "bash", state: { input: { command: "npm test" }, ...state } }] };
          db.prepare(sql).run(JSON.stringify(data));
          db.prepare("UPDATE session_v2 SET time_updated = ?").run(updated);
        } finally {
          db.close();
        }
      };
      const began = START + minute(2) * 1000;
      const ran = START + minute(7) * 1000;
      return {
        driver: opencodeDriver(),
        begin: () =>
          store(
            { status: "running", time: { start: ran } }, { created: began }, began,
            `INSERT INTO session_message (data, session_id, seq, type, time_created) VALUES (?, 'ses_1', 9, 'assistant', ${began})`,
          ),
        fail: () => {
          const end = START + minute(42) * 1000;
          store(
            { status: "completed", metadata: { exit: 1 }, time: { start: ran, end } }, { created: began, completed: end }, end,
            "UPDATE session_message SET data = ? WHERE seq = 9",
          );
        },
      };
    }],
  ];

  it.each(runs)("blocks the run at once: %s", async (_agent, start) => {
    const { driver, begin, fail } = start();
    driver.open();
    driver.append("E", 0);
    driver.append("T", 1);
    begin();
    await driver.tick(atStep(minute(3)));
    await driver.tick(atStep(minute(40)));
    expect(storedReceipts()).toMatchObject([{ receipt: { status: "clean", verificationRunsPassed: 1 } }]);
    expect(verify(41)?.readyToFinish).toBe(true);

    fail();
    await driver.tick(atStep(minute(43)));
    await driver.tick(atStep(minute(44)));
    expect(storedReceipts()).toHaveLength(1);
    expect(verify(45)).toMatchObject({ status: "unverified", readyToFinish: false, openFailures: ["test"] });
  });

  it.each(runs)("is named when it was the first check and no edit has lines or a file: %s", async (_agent, start) => {
    writeFileSync(join(sandbox, "capture.json"), '{"lineCounts":false,"fileSignals":false}');
    const { driver, begin, fail } = start();
    driver.open();
    driver.append("E", 0);
    begin();
    await driver.tick(atStep(minute(3)));
    await driver.tick(atStep(minute(40)));
    expect(storedReceipts()).toMatchObject([{ receipt: { status: "unverified", lastVerificationPassed: null } }]);

    fail();
    await driver.tick(atStep(minute(43)));
    await driver.tick(atStep(minute(44)));
    expect(verify(45)).toMatchObject({ blockingReasons: ["unverified_edits", "last_verification_failed"], openFailures: ["test"] });
  });
});

describe("a log that cannot be read when its receipt is owed again", () => {
  it.each([
    ["codex", codexDriver, CODEX_ID, "019f4ccd-0cea-7492-a137-e55d0be08fff"],
    [
      "antigravity",
      antigravityDriver,
      "76000000-0000-4000-8000-000000000001",
      "76000000-0000-4000-8000-000000000002",
    ],
  ] as const)("holds up no other %s session", async (agent, driverOf, id, other) => {
    const driver = driverOf();
    driver.open();
    driver.append("E", 0);
    await driver.tick(atStep(1));
    loseCounts(driver);
    const root = join(sandbox, agent);
    const name = readdirSync(root, { recursive: true, encoding: "utf8" }).find((path) =>
      path.endsWith(".jsonl"),
    )!;
    const otherLog = join(root, name.replaceAll(id, other));
    mkdirSync(join(otherLog, ".."), { recursive: true });
    writeFileSync(otherLog, readFileSync(join(root, name), "utf8").replaceAll(id, other));
    chmodSync(join(root, name), 0o000);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await driver.tick(IDLE_AT);
      await driver.tick("2026-12-01T15:00:00.000Z");
    } finally {
      errors.mockRestore();
    }
    expect(storedReceipts().map((event) => event.sessionId)).toContain(other);
  });
});

describe("a Codex patch that changed no file", () => {
  it.each([
    ["was refused", { success: false, changes: { "a.ts": { type: "update" } } }],
    ["names no file", { success: true, changes: {} }],
  ])("is no edit in the receipt when it %s", async (_why, patch) => {
    const driver = codexDriver();
    driver.open();
    driver.append("E", 0);
    driver.append("T", 1);
    const file = join(sandbox, "codex", "2026", "12", "01", `rollout-2026-12-01T10-00-00-${CODEX_ID}.jsonl`);
    const payload = { type: "patch_apply_end", call_id: "refused", ...patch };
    appendFileSync(file, `${JSON.stringify({ timestamp: atStep(2), type: "event_msg", payload })}\n`);
    await driver.tick(atStep(3));
    await driver.tick(IDLE_AT);
    expect(storedReceipts().at(-1)?.receipt).toEqual(expectedReceipt("ET"));
  });
});

describe("a Codex patch that names its file from the working directory", () => {
  it("is the same file when the calls are counted again", async () => {
    const driver = codexDriver();
    driver.open();
    const file = join(sandbox, "codex", "2026", "12", "01", `rollout-2026-12-01T10-00-00-${CODEX_ID}.jsonl`);
    const payload = { type: "patch_apply_end", call_id: "p", success: true, changes: { "a.ts": { type: "update" } } };
    appendFileSync(file, `${JSON.stringify({ timestamp: atStep(0), type: "event_msg", payload })}\n`);
    const receipt = (): unknown =>
      Object.values(
        (JSON.parse(readFileSync(driver.statePath(), "utf8")) as { files: Record<string, { receipt: unknown }> })
          .files,
      )[0]!.receipt;
    await driver.tick(atStep(1));
    const first = receipt();
    loseCounts(driver);
    await driver.tick(IDLE_AT);
    expect(receipt()).toEqual(first);
  });
});

describe("a Codex check that runs while files are edited", () => {
  /** Rows as Codex writes them: `T1` and `t1` end the check that `(1` began, `L1` and `l1`
   *  a lint, `21` a lint and a test in one line, and `C1` a test behind an install. `<1` begins a line
   *  that hides the code of its test. */
  type Row = "E" | `${"(" | "<" | "T" | "t" | "L" | "l" | "2" | "C" | "c"}${number}`;

  async function receiptOf(rows: Row[], tickEach = false) {
    const file = join(
      sandbox,
      "codex",
      "2026",
      "12",
      "01",
      `rollout-2026-12-01T10-00-00-${CODEX_ID}.jsonl`,
    );
    const write = (step: number, type: string, payload: Record<string, unknown>): void =>
      appendFileSync(file, `${JSON.stringify({ timestamp: atStep(step), type, payload })}\n`);
    codexDriver().open();
    const commandOf = (id: string): string => {
      if (rows.includes(`<${id}` as Row)) return 'out=$(npm test 2>&1); echo "$out"';
      if (rows.includes(`2${id}` as Row)) return "npm run lint && npm test";
      if (rows.some((row) => row.toLowerCase() === `c${id}`)) return "npm ci && npm test";
      return rows.some((row) => row.toLowerCase() === `l${id}`) ? "eslint ." : "npm test";
    };
    for (const [i, row] of rows.entries()) {
      const id = row.slice(1);
      if (row === "E") {
        write(i, "event_msg", {
          type: "patch_apply_end",
          call_id: `p${i}`,
          success: true,
          changes: { [join(sandbox, "a.ts")]: { type: "update", unified_diff: "-a\n+b" } },
        });
      } else if (/^[(<]/.test(row)) {
        write(i, "response_item", {
          type: "function_call",
          name: "exec_command",
          call_id: id,
          arguments: JSON.stringify({ cmd: commandOf(id) }),
        });
      } else {
        write(i, "response_item", {
          type: "function_call_output",
          call_id: id,
          output: `Process exited with code ${/^[tlc]/.test(row) ? 1 : 0}\nOutput:\n`,
        });
      }
      if (tickEach) await sweepCodexRollouts(atStep(i));
    }
    await sweepCodexRollouts(atStep(rows.length));
    await sweepCodexRollouts(IDLE_AT);
    return storedReceipts().at(-1)?.receipt;
  }

  it.each([false, true])("did not see those edits (a restart after each row: %s)", async (cut) => {
    expect(await receiptOf(["E", "(1", "E", "E", "T1"], cut)).toMatchObject({
      status: "stale_verification",
      editCalls: 3,
      verificationRunsPassed: 1,
      unverifiedEditsAfterCheck: 2,
    });
  });

  it.each([false, true])("proves its other kinds from when it began (a restart after each row: %s)", async (cut) => {
    // Held behind the check that began first, then counted: the failed lint is closed.
    expect(await receiptOf(["E", "(1", "l1", "(3", "(4", "24", "T3"], cut)).toMatchObject({
      status: "clean",
      verifiedKinds: ["test", "lint"],
      verificationRunsTotal: 3,
      verificationRunsPassed: 2,
    });
    // An edit while it ran comes after what it proves.
    expect(await receiptOf(["E", "(1", "l1", "(4", "E", "24"], cut)).toMatchObject({
      status: "stale_verification",
      verifiedKinds: ["test", "lint"],
      unverifiedEditsAfterCheck: 1,
    });
  });

  it("is ordered with another check by when each began", async () => {
    expect(await receiptOf(["E", "(1", "(2", "T2", "t1"])).toEqual(expectedReceipt("EtT"));
  });

  it("is counted again from the log when the calls that waited for it did not survive", async () => {
    await receiptOf(["E", "(1", "E"]);
    const path = join(sandbox, "codex-tail.json");
    const state = JSON.parse(readFileSync(path, "utf8")) as {
      files: Record<string, { waitingCalls: unknown; inferredEndOffset?: number }>;
    };
    const entry = Object.values(state.files)[0]!;
    expect(entry.waitingCalls).toHaveLength(1);
    entry.waitingCalls = [{ toolName: "ApplyPatch" }];
    delete entry.inferredEndOffset;
    writeFileSync(path, JSON.stringify(state));
    rmSync(join(sandbox, "events.jsonl"));
    await sweepCodexRollouts(IDLE_AT);
    expect(storedReceipts().at(-1)?.receipt).toMatchObject({ status: "unverified", editCalls: 2 });
  });

  it("leaves the registered repository as it was when the calls are counted again", async () => {
    execFileSync("git", ["init", "-q", sandbox]);
    process.env.SEORAK_MOMENTUM = "1";
    await receiptOf(["E"]);
    const seen = "2026-12-20T00:00:00.000Z";
    registerRepoFromCwd(sandbox, seen);
    loseCounts(codexDriver(), { inferredEndOffset: 0 });
    await sweepCodexRollouts("2026-12-01T16:00:00.000Z");
    expect(storedReceipts()).toHaveLength(2);
    expect(Object.values(loadRegistry()).map((repo) => repo.lastSeenAt)).toEqual([seen]);
  });

  it("keeps its kind when the saved state did not say what the held call runs", async () => {
    const running: Row[] = ["E", "(1"];
    await receiptOf(running);
    const path = join(sandbox, "codex-tail.json");
    const state = JSON.parse(readFileSync(path, "utf8")) as {
      files: Record<string, Record<string, unknown>>;
    };
    const entry = Object.values(state.files)[0]!;
    delete entry.receipt;
    delete entry.inferredEndOffset;
    delete (entry.pendingCalls as Record<string, { check?: unknown }>)["1"]!.check;
    writeFileSync(path, JSON.stringify(state));
    await sweepCodexRollouts("2026-12-01T15:00:00.000Z");
    codexDriver().finish("1", 2, false);
    await sweepCodexRollouts("2026-12-01T16:00:00.000Z");
    await sweepCodexRollouts("2026-12-01T17:00:00.000Z");
    expect(storedReceipts().at(-1)?.receipt).toMatchObject({
      status: "unverified",
      verificationRunsTotal: 1,
      lastVerificationPassed: false,
    });
  });

  it.each([
    // The line may have been `npm test | tail`, so its pass proves nothing.
    [true, null],
    [false, false],
  ])("fails but never passes when an older build saved only its kind (passed: %s)", async (passed, known) => {
    await receiptOf(["E", "(1"]);
    const path = join(sandbox, "codex-tail.json");
    const state = JSON.parse(readFileSync(path, "utf8")) as {
      files: Record<string, { inferredEndOffset?: number; pendingCalls: Record<string, object> }>;
    };
    const entry = Object.values(state.files)[0]!;
    expect(JSON.stringify(entry.pendingCalls)).not.toContain("npm");
    const { check, ...held } = entry.pendingCalls["1"] as { check?: unknown };
    expect(check).toBeDefined();
    entry.pendingCalls["1"] = { ...held, verificationKind: "test" };
    delete entry.inferredEndOffset;
    writeFileSync(path, JSON.stringify(state));
    codexDriver().finish("1", 2, passed);
    await sweepCodexRollouts("2026-12-01T16:00:00.000Z");
    await sweepCodexRollouts("2026-12-01T17:00:00.000Z");
    expect(storedReceipts().at(-1)?.receipt).toMatchObject({
      status: "unverified",
      verificationRunsTotal: 1,
      lastVerificationPassed: known,
    });
  });

  it("stays given up on when the calls are counted again and it ends after all", async () => {
    const edits = Array.from({ length: MAX_WAITING_CALLS + 1 }, () => "E" as const);
    await receiptOf(["(1", ...edits]);
    // A build that kept no such state gave up on no check, so the held call still names one.
    const path = join(sandbox, "codex-tail.json");
    const state = JSON.parse(readFileSync(path, "utf8")) as {
      files: Record<string, { pendingCalls: Record<string, { check?: unknown; verificationKind?: string }> }>;
    };
    const held = Object.values(state.files)[0]!.pendingCalls["1"]!;
    delete held.check;
    held.verificationKind = "test";
    writeFileSync(path, JSON.stringify(state));
    loseCounts(codexDriver(), { inferredEndOffset: 0 });
    await sweepCodexRollouts("2026-12-01T15:00:00.000Z");
    codexDriver().finish("1", edits.length + 1, true);
    await sweepCodexRollouts("2026-12-01T16:00:00.000Z");
    await sweepCodexRollouts("2026-12-01T17:00:00.000Z");
    expect(storedReceipts().at(-1)?.receipt).toMatchObject({
      status: "unverified",
      verificationRunsTotal: 1,
      verificationRunsPassed: 0,
      lastVerificationPassed: null,
    });
  });

  it("counts the edits behind it when it never ends", async () => {
    expect(await receiptOf(["E", "(1", "T1", "(2", "E"])).toMatchObject({
      status: "stale_verification",
      editCalls: 2,
      verificationRunsTotal: 2, // the one that never ended was run as well
      unverifiedEditsAfterCheck: 1,
    });
  });

  it("still counts as a check when newer calls push it out of the map", async () => {
    const newer = Array.from({ length: 64 }, (_, i) => `(${i + 2}` as const);
    const receipt = await receiptOf(["E", "(1", ...newer, "E"]);
    expect(receipt).toMatchObject({ status: "unverified", lastVerificationPassed: null });
    expect(receipt?.verificationRunsTotal).toBeGreaterThan(0);
  });

  const manyEdits = Array.from({ length: MAX_WAITING_CALLS + 1 }, () => "E" as const);

  it.each([false, true])("stays open when it fails after it was given up on (recounted: %s)", async (recounted) => {
    const rows: Row[] = ["(1", ...manyEdits];
    if (recounted) {
      await receiptOf(rows);
      loseCounts(codexDriver(), { inferredEndOffset: 0 });
      await sweepCodexRollouts("2026-12-01T15:00:00.000Z");
      codexDriver().finish("1", rows.length, false);
      await sweepCodexRollouts("2026-12-01T16:00:00.000Z");
      await sweepCodexRollouts("2026-12-01T17:00:00.000Z");
    } else {
      await receiptOf([...rows, "t1", "(2", "L2"]);
    }
    expect(storedReceipts().at(-1)?.receipt).toMatchObject({
      status: "unverified",
      verificationRunsTotal: recounted ? 1 : 2,
      lastVerificationPassed: false,
    });
  });

  it("does not reopen what a later check of its kind closed when it fails after all", async () => {
    expect(await receiptOf(["(1", ...manyEdits, "(2", "T2", "t1"])).toMatchObject({
      status: "clean",
      verificationRunsTotal: 2,
      lastVerificationPassed: true,
    });
  });

  const checksStored = () =>
    readFileSync(join(sandbox, "events.jsonl"), "utf8")
      .split("\n")
      .filter((row) => row.includes('"toolName":"Shell"'))
      .map((row) => JSON.parse(row) as ToolCallEvent)
      .map((call) => [call.verificationKind, call.verificationPassed]);

  it("is still stored with its result when a later check of its kind came first", async () => {
    await receiptOf(["(1", ...manyEdits, "(2", "T2", "t1"]);
    expect(checksStored()).toEqual([["test", true], ["test", false]]);
  });

  it.each([
    ["C1" as const, [["test", true]], 1],
    ["c1" as const, [[undefined, undefined]], 0],
  ])("counts once it ended when it could have been no check: %s", async (end, calls, total) => {
    const receipt = await receiptOf(["(1", ...manyEdits, end]);
    expect(checksStored()).toEqual(calls);
    expect(receipt).toMatchObject({
      verificationRunsTotal: total,
      verificationRunsPassed: 0,
      lastVerificationPassed: null,
    });
  });

  it("keeps no edit back when no end of its line can say that it ran", async () => {
    expect(await receiptOf(["(1", "T1", "<2", ...manyEdits])).toMatchObject({ editCalls: manyEdits.length });
    const state = JSON.parse(readFileSync(join(sandbox, "codex-tail.json"), "utf8")) as {
      files: Record<string, { waitingCalls: unknown[] }>;
    };
    expect(Object.values(state.files)[0]?.waitingCalls).toEqual([]);
  });

  it("is given up on, with an unknown outcome, once too many calls wait for it", async () => {
    const rows: Row[] = ["E", "(1", ...Array.from({ length: MAX_WAITING_CALLS + 1 }, () => "E" as const)];
    const receipt = await receiptOf([...rows, "T1"]);
    expect(receipt).toMatchObject({
      status: "unverified",
      editCalls: MAX_WAITING_CALLS + 2,
      verificationRunsTotal: 1,
      verificationRunsPassed: 0,
      lastVerificationPassed: null,
    });
    const log = readFileSync(join(sandbox, "events.jsonl"), "utf8").trim().split("\n");
    const calls = log.map((row) => JSON.parse(row) as SessionEvent).filter((event) => event.kind === "tool.call");
    expect(calls.filter((call) => call.toolName === "Shell")).toMatchObject([
      { verificationKind: "test", verificationPassed: true },
    ]);
    const state = JSON.parse(readFileSync(join(sandbox, "codex-tail.json"), "utf8")) as {
      files: Record<string, { waitingCalls: unknown[] }>;
    };
    expect(Object.values(state.files)[0]?.waitingCalls).toEqual([]);
  });
});
