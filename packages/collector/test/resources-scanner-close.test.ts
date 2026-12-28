/**
 * What closing the ResourceScanner does to a pass that waits for a tool: the daemon closes
 * it when it is told to stop, and has to be gone soon after. The scanner is the daemon's
 * own, with this machine's adapter and git, over a folder made here.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createDarwinAdapter } from "../src/resources/platform/darwin.ts";
import { liveToolGroupCount } from "../src/resources/platform/exec.ts";
import { ResourceScanner } from "../src/resources/scanner.ts";
import { openResourceStore } from "../src/resources/store.ts";

const tools = vi.hoisted(() => ({
  calls: [] as Array<{ file: string; asked: string; signal: AbortSignal | undefined }>,
  /** The program that does not answer. */
  hanging: "",
}));

vi.mock(import("../src/resources/platform/exec.ts"), async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    runCapture: (file, args, options) => {
      tools.calls.push({ file, asked: args.join(" "), signal: options.signal });
      return file === tools.hanging
        ? real.runCapture("sleep", ["30"], { ...options, timeoutMs: 30_000 })
        : real.runCapture(file, args, options);
    },
  };
});

let base = "";

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-scanner-close-")));
  const repo = join(base, "home", "repo");
  for (const folder of ["home/repo/node_modules/dep", "T", "seorak"]) mkdirSync(join(base, folder), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repo, "package.json"), "{}\n");
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "1;\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", repo, ...args]);
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "first");
  git("worktree", "add", "-q", join(base, "home", "other"));
  writeFileSync(
    join(base, "seorak", "repos.json"),
    JSON.stringify({ ["a".repeat(64)]: { toplevel: repo, repoLabel: "repo" } }),
  );
  vi.stubEnv("HOME", join(base, "home"));
  vi.stubEnv("TMPDIR", join(base, "T"));
  tools.calls.length = 0;
  tools.hanging = "";
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

// Two months on, when what lies here is old enough to be classified.
const now = () => Date.now() + 60 * 86_400_000;
const daemonScanner = () => new ResourceScanner({ directory: join(base, "seorak"), sessions: () => null, now });

test("hands each tool of a whole cycle the signal that closing it aborts", async () => {
  const scanner = daemonScanner();
  let result = await scanner.tick();
  for (let tick = 0; tick < 50 && result !== null && !result.cycleCompleted; tick += 1) result = await scanner.tick();
  expect(result?.cycleCompleted, String(scanner.disabledReason)).toBe(true);
  expect(tools.calls.map(({ file }) => file)).toEqual(expect.arrayContaining(["git", "ps"]));
  // Discovery asks git with one set of options, and the evidence for a row with another.
  expect(tools.calls.map(({ asked }) => asked)).toEqual(
    expect.arrayContaining([expect.stringContaining("worktree list"), expect.stringContaining("check-ignore")]),
  );
  expect(tools.calls.filter(({ signal }) => signal?.aborted !== false)).toEqual([]);
  scanner.close();
  expect(tools.calls.filter(({ signal }) => !signal!.aborted)).toEqual([]);
});

test.each(["git", "ps"])("ends a pass that waits for %s when it is closed, and calls that no fault", async (tool) => {
  tools.hanging = tool;
  const scanner = daemonScanner();
  const pass = (async () => {
    while ((await scanner.tick()) !== null);
  })();
  await vi.waitFor(() => expect(liveToolGroupCount()).toBeGreaterThan(0), { timeout: 5_000 });

  const closedAt = performance.now();
  scanner.close();
  await pass;

  expect(performance.now() - closedAt).toBeLessThan(1_000);
  expect(liveToolGroupCount()).toBe(0);
  expect(scanner.disabledReason).toBeNull();
  const reopened = openResourceStore({ directory: join(base, "seorak") });
  if (!reopened.ok) throw new Error(reopened.reason);
  expect(reopened.store.readState("scanner")).toBeNull();
  reopened.store.close();
});

test("hands the signal to each tool of macOS, and starts none once it has aborted", async () => {
  const stop = new AbortController();
  stop.abort();
  const { signal } = stop;
  const home = join(base, "home");
  const options = { home, signal, osascript: process.execPath, lsof: "lsof" };
  await createDarwinAdapter(options).processSnapshot({ timeoutMs: 1_000 });
  const adapter = createDarwinAdapter({ ...options, readTable: async () => [] });
  await adapter.processSnapshot({ timeoutMs: 1_000 });
  await adapter.listeningPorts({ timeoutMs: 1_000 });
  await adapter.measureMany([{ path: home }], { budgetMs: 1_000 });
  await adapter.syncState(join(home, "Desktop", "x"));
  expect(tools.calls.map(({ file }) => file)).toEqual(["ps", "ps", "lsof", "lsof", process.execPath, "/usr/bin/defaults"]);
  expect(tools.calls.filter((call) => call.signal !== signal)).toEqual([]);
});
