/*
 * The run lock when something is in its place that cannot even be looked at
 * (ADR 011 decision 8c): the reader's answer is staged by replacing the
 * regular-file reader for the lock's path alone, since a real file system
 * gives that answer only in a race. Everything else is real, in a sandbox
 * this file removes.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runReclaim } from "../src/actions/runner.ts";
import { actionRunnerLockPath, actionsDirectory } from "../src/paths.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";

const staged = vi.hoisted(() => ({ lock: null as string | null }));

vi.mock("../src/actions/regular-file.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/actions/regular-file.ts")>();
  return {
    ...actual,
    readRegularFile: (...args: Parameters<typeof actual.readRegularFile>): ReturnType<typeof actual.readRegularFile> =>
      args[0] === staged.lock ? { kind: "other", stats: null, reason: "unreadable" } : actual.readRegularFile(...args),
  };
});

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => {
  staged.lock = null;
  sb.restore();
});

describe("the run lock", () => {
  it("treats a lock it cannot look at as held, and takes nothing", async () => {
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const lock = actionRunnerLockPath(sb.seorak);
    writeFileSync(lock, "held", { mode: 0o600 });
    staged.lock = lock;
    let asked = false;
    const result = await runReclaim({
      directory: sb.seorak,
      home: sb.home,
      tempRoot: sb.tmp,
      configuredRoots: [sb.tmp],
      registeredCheckouts: [],
      env: {},
      processTable: async () => [],
      processAlive: async () => {
        asked = true;
        return false;
      },
    });
    expect(result).toMatchObject({ refused: "locked", error: null });
    expect(asked).toBe(false);
    expect(existsSync(lock) && readFileSync(lock, "utf8")).toBe("held");
  });
});
