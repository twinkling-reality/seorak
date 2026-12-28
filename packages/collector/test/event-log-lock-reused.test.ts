/**
 * event-log-lock-reused.test.ts: a writer that was killed left events.lock behind, and the
 * system gave its process id to another program. While that program counts as the owner,
 * every hook waits its whole time and its event is not written.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendEventLine, EventLogLockTimeoutError } from "../src/event-log.ts";
import { resolveEventLogPathContext } from "../src/paths.ts";

/** The runs of `ps` in this process. */
const asked = vi.hoisted(() => ({ times: 0, answers: true }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: (...args: Parameters<typeof actual.spawnSync>) => {
      asked.times += 1;
      return asked.answers ? actual.spawnSync(...args) : { status: 1, stdout: "" };
    },
  };
});

const EVENT_LOG = fileURLToPath(new URL("../src/event-log.ts", import.meta.url));

let directory: string;
let lock: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  // No "seorak" in the path, which would make a command that names it look like a writer.
  directory = mkdtempSync(join(tmpdir(), "event-lock-"));
  lock = join(directory, "events.lock");
  asked.times = 0;
  asked.answers = true;
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  rmSync(directory, { recursive: true, force: true });
});

function run(program: string, args: string[]): ChildProcess {
  const child = spawn(program, args, { stdio: "ignore" });
  children.push(child);
  return child;
}

/** The lock as a writer left it `ageMs` ago, whose id is the one of `now` today. */
function leaveLock(now: ChildProcess, ageMs: number): void {
  mkdirSync(lock);
  const owner = join(lock, `owner-${now.pid}.left.json`);
  writeFileSync(owner, JSON.stringify({ version: 1, pid: now.pid, token: "left", at: 0 }));
  const at = new Date(Date.now() - ageMs);
  utimesSync(owner, at, at);
}

const append = (waitMs: number) =>
  appendEventLine("one\n", resolveEventLogPathContext(directory), { waitMs });

it("is taken over when another program has the id now", async () => {
  leaveLock(run("sleep", ["60"]), 60_000);
  await append(1_000);
  expect(readFileSync(join(directory, "events.jsonl"), "utf8")).toBe("one\n");
  expect(existsSync(lock)).toBe(false);
  expect(asked.times).toBe(1);
});

it.each([
  { what: "a Node process has the id", program: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], ageMs: 60_000, answers: true, times: 1 },
  { what: "`ps` does not answer", program: "sleep", args: ["60"], ageMs: 60_000, answers: false, times: 1 },
  { what: "the lock is young", program: "sleep", args: ["60"], ageMs: 5_000, answers: true, times: 0 },
])("is left alone when $what, and `ps` runs $times times in a wait", async ({ program, args, ageMs, answers, times }) => {
  asked.answers = answers;
  leaveLock(run(program, args), ageMs);
  await expect(append(1_600)).rejects.toBeInstanceOf(EventLogLockTimeoutError);
  expect(existsSync(lock)).toBe(true);
  expect(asked.times).toBe(times);
});

it("is held by one writer at a time after many saw the same old lock at once", async () => {
  const WRITERS = 12;
  leaveLock(run("sleep", ["60"]), 60_000);
  const go = join(directory, "go");
  const script = `
    const { existsSync, openSync, closeSync, unlinkSync, appendFileSync } = await import("node:fs");
    const { setTimeout: delay } = await import("node:timers/promises");
    const { withEventLogLock } = await import(${JSON.stringify(EVENT_LOG)});
    const [directory, name] = process.argv.slice(1);
    const at = (file) => directory + "/" + file;
    appendFileSync(at("ready"), "x");
    while (!existsSync(at("go"))) await delay(1);
    await withEventLogLock({ directory, lock: at("events.lock") }, async () => {
      closeSync(openSync(at("inside"), "wx")); // throws when another one is inside
      await delay(5);
      unlinkSync(at("inside"));
      appendFileSync(at("done"), name + "\\n");
    }, { waitMs: 20_000 });
  `;
  const writers = Array.from({ length: WRITERS }, (_, n) =>
    run(process.execPath, ["--no-warnings", "--input-type=module", "-e", script, directory, `w${n}`]),
  );
  const codes = writers.map((child) => new Promise((resolve) => child.on("close", resolve)));
  await vi.waitFor(() => expect(readFileSync(join(directory, "ready"), "utf8")).toHaveLength(WRITERS), {
    timeout: 20_000,
  });
  writeFileSync(go, "");
  expect(await Promise.all(codes)).toEqual(Array(WRITERS).fill(0));
  expect(readFileSync(join(directory, "done"), "utf8").trim().split("\n")).toHaveLength(WRITERS);
  expect(existsSync(lock)).toBe(false);
});
