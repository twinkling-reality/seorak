/**
 * file-lock.test.ts: one process at a time, and never a process that waits for a dead one.
 */
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withFileLock } from "../src/file-lock.ts";

let root: string;
let path: string;
let holder: ChildProcess | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-file-lock-"));
  path = join(root, "state.json");
});

afterEach(async () => {
  if (holder !== undefined && holder.exitCode === null && holder.signalCode === null) {
    holder.kill("SIGKILL");
    await once(holder, "exit");
  }
  holder = undefined;
  rmSync(root, { recursive: true, force: true });
});

/** Another process that has the turn and keeps it for `forMs`, or until it is killed. */
async function anotherProcessHolds(forMs = 60_000): Promise<ChildProcess> {
  const script = join(root, "holder.mjs");
  const lock = JSON.stringify(new URL("../src/file-lock.ts", import.meta.url).href);
  writeFileSync(
    script,
    `import { withFileLock } from ${lock};
withFileLock(${JSON.stringify(path)}, () => {
  process.send("held");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${forMs});
});`,
  );
  holder = fork(script, [], { execArgv: ["--no-warnings", "--experimental-strip-types"], stdio: "ignore" });
  await once(holder, "message");
  return holder;
}

describe("withFileLock", () => {
  it("does not run the work while another process has the turn, and runs it once that one was killed", async () => {
    const other = await anotherProcessHolds();
    let ran = 0;
    expect(withFileLock(path, () => (ran += 1), 50)).toBeUndefined();
    expect(ran).toBe(0);
    other.kill("SIGKILL");
    await once(other, "exit");
    expect(withFileLock(path, () => (ran += 1), 50)).toBe(1);
  });

  it("waits for its turn, and runs the work as soon as the other process has finished", async () => {
    await anotherProcessHolds(300);
    // With the wait that callers get. It has to be longer than one write takes.
    expect(withFileLock(path, () => "ran")).toBe("ran");
  });

  it("waits for a process that stands still once, not at every call, and still notices its end", async () => {
    const other = await anotherProcessHolds();
    expect(withFileLock(path, () => "ran", 50)).toBeUndefined();
    const askedAt = performance.now();
    expect(withFileLock(path, () => "ran")).toBeUndefined();
    expect(performance.now() - askedAt).toBeLessThan(1_000);
    other.kill("SIGKILL");
    await once(other, "exit");
    expect(withFileLock(path, () => "ran")).toBe("ran");
  });

  it("gives the turn back when the work throws, and leaves one empty file", () => {
    expect(() => withFileLock(path, () => { throw new Error("work"); }, 50)).toThrow("work");
    expect(withFileLock(path, () => "next", 50)).toBe("next");
    expect(readdirSync(root)).toEqual(["state.json.lock"]);
    expect(statSync(`${path}.lock`).size).toBe(0);
  });

  it("lets the work ask for the turn it already has, and gives it back only at the end", () => {
    const turns = withFileLock(path, () => {
      const inner = withFileLock(path, () => "inner", 50);
      return [inner, withFileLock(path, () => "again", 50)];
    }, 50);
    expect(turns).toEqual(["inner", "again"]);
  });

  it.each([
    ["is a folder", () => mkdirSync(`${path}.lock`)],
    ["holds something else", () => writeFileSync(`${path}.lock`, "not a database, and far longer than nothing")],
    ["cannot be written", () => writeFileSync(`${path}.lock`, "", { mode: 0o444 })],
  ])("takes turns on a lock file of this user's own when the shared one %s", async (_what, spoil) => {
    spoil();
    await anotherProcessHolds();
    expect(withFileLock(path, () => "ran", 50)).toBeUndefined();
  });

  it("runs the work without a turn when no lock file can be used", () => {
    mkdirSync(`${path}.lock`);
    mkdirSync(`${path}.lock-${process.getuid?.()}`);
    expect(withFileLock(path, () => "ran", 50)).toBe("ran");
    expect(withFileLock(path, () => "ran again", 50)).toBe("ran again");
  });
});
