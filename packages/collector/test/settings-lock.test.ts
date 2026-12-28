/**
 * settings-lock.test.ts: a lock that a killed process left behind. The system gives its
 * process id to another program one day, and that program would then hold every save up
 * for as long as it runs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withSettingsLock } from "../src/settings-lock.ts";

let root: string;
let directory: string;
let lock: string;
let other: ChildProcess | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "settings-lock-"));
  directory = join(root, "state");
  lock = join(directory, "settings.lock");
  mkdirSync(lock, { recursive: true });
});

afterEach(() => {
  other?.kill();
  rmSync(root, { recursive: true, force: true });
});

/** The lock as a process that has `other`'s id now left it, `ageMs` ago. */
function lockOf(program: string, args: string[], ageMs: number): void {
  other = spawn(program, args, { stdio: "ignore" });
  const owner = join(lock, `owner-${other.pid}.t.json`);
  writeFileSync(owner, JSON.stringify({ version: 1, pid: other.pid, token: "t", at: 0 }));
  const at = new Date(Date.now() - ageMs);
  utimesSync(owner, at, at);
}

it("lets a save through when another program has the id of the killed process now", async () => {
  lockOf("sleep", ["60"], 60 * 60_000);
  expect(await withSettingsLock(() => "saved", directory)).toBe("saved");
  expect(existsSync(lock)).toBe(false);
});

it.each([
  { what: "a Seorak process that stands still", program: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], ageMs: 60 * 60_000 },
  { what: "a lock that was only just made", program: "sleep", args: ["60"], ageMs: 0 },
])("waits for $what, and then names the lock", async ({ program, args, ageMs }) => {
  lockOf(program, args, ageMs);
  await expect(withSettingsLock(() => "saved", directory)).rejects.toThrow(
    `another save is not finished yet, so nothing was saved. Try again. If no Seorak command is running and this stays, delete ${lock}`,
  );
  expect(existsSync(lock)).toBe(true);
});
