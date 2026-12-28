/**
 * reading-commands.test.ts: a command that only reads leaves no trace where nothing is recorded.
 *
 * After `seorak uninstall --purge` a state folder that is back holds nothing the developer
 * asked for, and with a custom `SEORAK_DIR` the next setup refuses it as somebody else's.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run } from "../src/cli.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { repoIdentity, repoIdentityForReading } from "../src/git.ts";
import { makeRepo } from "./support/temp-repos.ts";

let root: string;
let printed: string[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-reading-")));
  mkdirSync(join(root, "home", ".claude", "projects"), { recursive: true });
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("SEORAK_SETTINGS", undefined);
  vi.stubEnv("SEORAK_DIR", join(root, "state"));
  vi.stubEnv("SEORAK_CONTROL_DIR", join(root, "control"));
  vi.spyOn(process, "cwd").mockReturnValue(makeRepo(root, "project"));
  printed = [];
  const keep = (...line: unknown[]) => void printed.push(line.join(" "));
  for (const name of ["log", "error", "warn"] as const) vi.spyOn(console, name).mockImplementation(keep);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it.each([
  { command: "status", says: "no rejected records" },
  { command: "scoreboard", says: "seorak scoreboard (project, 30d)" },
  { command: "preflight", says: "seorak preflight (repo project)" },
  { command: "verify", says: "no recorded session found" },
  { command: "fleet --cwd .", says: "0 active sessions" },
  { command: "ask how many sessions did I run", says: "0 sessions" },
  { command: "local report", says: "sessions: 0" },
  { command: "local sessions", says: '{"sessions":[]}' },
  { command: "accounts discover", says: "[discovered] Claude Code" },
  { command: "--json", says: '"sessions": 0' },
])("seorak $command answers and makes no state folder", async ({ command, says }) => {
  await run(command.split(" "));
  expect(printed.join("\n")).toContain(says);
  expect(printed.join("\n")).not.toContain("repo salt");
  expect(existsSync(join(root, "state"))).toBe(false);
  expect(readdirSync(root).sort()).toEqual(["home", "project"]);
});

it("seorak accounts discover leaves an empty state folder empty", async () => {
  mkdirSync(join(root, "state"));
  await run(["accounts", "discover"]);
  expect(printed.join("\n")).toContain("[discovered] Claude Code");
  expect(readdirSync(join(root, "state"))).toEqual([]);
});

it.each([
  { command: "status", says: "local rejection checkpoint" },
  { command: "verify", says: "repo salt" },
  { command: "local report", says: "ENOTDIR" },
])("seorak $command says so when it cannot look at the state folder", async ({ command, says }) => {
  // Like a folder behind one that is closed to this user, also for a test that runs as root.
  writeFileSync(join(root, "file"), "");
  vi.stubEnv("SEORAK_DIR", join(root, "file", "state"));
  await run(command.split(" ")).catch((error: unknown) => printed.push(String(error)));
  expect(printed.join("\n")).toContain(says);
});

it("reads a history that is there, also with a command that would not make one", async () => {
  appendLocalEvent({ kind: "session.prompt", eventId: "prompt", sessionId: "run", at: new Date().toISOString() });
  await run(["local", "report"]);
  expect(printed.join("\n")).toContain("events: 1");
});

it("gives a reading command the recorded id once there is a state folder", () => {
  const { repoId } = repoIdentity(process.cwd())!;
  expect(repoIdentityForReading(process.cwd())).toEqual({ repoId, repoLabel: "project" });
  expect(repoIdentityForReading(root)).toBeNull();
});
