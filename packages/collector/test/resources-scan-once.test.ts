/*
 * The supervised scan script (scripts/resources-scan-once.mjs): one cycle of
 * the daemon's own scanner, a JSON line per pass and a summary, and exit codes
 * a person can act on. HOME, TMPDIR, and SEORAK_DIR all point into a fresh
 * temp dir this file removes, and the process snapshot is skipped, so nothing
 * real is read.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "resources-scan-once.mjs");

let base = "";
let home = "";
let temp = "";
let seorak = "";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

function touch(path: string, bytes = 100): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, 1));
}

function run(...args: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, HOME: home, TMPDIR: temp, SEORAK_DIR: seorak, SEORAK_RESOURCES: "" },
    encoding: "utf8",
    timeout: 50_000,
  });
  const lines = result.stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { status: result.status, lines, stderr: result.stderr };
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-once-")));
  home = join(base, "home");
  temp = join(base, "T");
  seorak = join(base, "seorak");
  const alpha = join(home, "dev", "alpha");
  mkdirSync(alpha, { recursive: true });
  mkdirSync(temp, { recursive: true });
  mkdirSync(seorak, { recursive: true });
  git(alpha, "init", "-q", "-b", "main");
  writeFileSync(join(alpha, ".gitignore"), "node_modules/\n");
  writeFileSync(join(alpha, "package.json"), "{}");
  git(alpha, "add", "-A");
  git(alpha, "commit", "-q", "-m", "init");
  touch(join(alpha, "node_modules", "a", "i.js"), 4_000);
  touch(join(temp, "live-git-1", "f"), 1_000);
  writeFileSync(
    join(seorak, "repos.json"),
    JSON.stringify({ "repo-alpha": { toplevel: alpha, repoLabel: "alpha", lastSeenAt: "2026-12-06T00:00:00.000Z" } }),
  );
});

afterAll(() => {
  if (base !== "") rmSync(base, { recursive: true, force: true });
});

describe("resources-scan-once", () => {
  test("runs one cycle into the Seorak folder's own store and summarizes what it holds", () => {
    const { status, lines, stderr } = run("--no-processes", "--budget-ms", "60000");
    expect(status, stderr).toBe(0);
    const passes = lines.filter((line) => "pass" in line);
    expect(passes.length).toBeGreaterThan(0);
    expect(passes.at(-1)).toMatchObject({ cycleCompleted: true });
    const summary = lines.at(-1)!.summary as {
      store: string;
      cycleCompleted: boolean;
      stoppedBy: string;
      disabled: unknown;
      wallMs: number;
      cpuMs: { user: number; system: number };
      maxRssMb: number;
      spawned: number;
      kinds: Array<{ kind: string; items: number }>;
      states: Array<{ kind: string; state: string; items: number }>;
      bytes: { measured: number | null; measuredItems: number; unmeasuredItems: number };
      groups: number;
      members: { present: number; measured: number; unmeasurable: number; backlog: number };
    };
    expect(summary.store).toBe(join(seorak, "resources.sqlite"));
    expect(summary.cycleCompleted).toBe(true);
    expect(summary.stoppedBy).toBe("cycle");
    expect(summary.disabled).toBeNull();
    expect(Object.fromEntries(summary.kinds.map((row) => [row.kind, row.items]))).toMatchObject({ dependencies: 1, temp_dir: 1 });
    // What it cost: wall time, this process's CPU time, and every child it spawned (git at least).
    expect(summary.wallMs).toBeGreaterThan(0);
    expect(summary.cpuMs.user + summary.cpuMs.system).toBeGreaterThan(0);
    expect(Number.isInteger(summary.spawned) && summary.spawned > 0).toBe(true);
    expect(Number.isInteger(summary.maxRssMb) && summary.maxRssMb > 0).toBe(true);
    // The temp dir's entries are members of a group row, each sized, none left waiting.
    expect(summary.groups).toBe(1);
    expect(summary.members).toEqual({ present: 1, measured: 1, unmeasurable: 0, backlog: 0 });
    // Items by kind and state, and bytes measured against items left unmeasured.
    const states = summary.states.filter((row) => row.kind === "dependencies");
    expect(states.reduce((sum, row) => sum + row.items, 0)).toBe(1);
    expect(states.every((row) => ["safe", "needs_review", "protected"].includes(row.state))).toBe(true);
    expect(summary.bytes.measuredItems + summary.bytes.unmeasuredItems).toBe(summary.kinds.reduce((sum, row) => sum + row.items, 0));
    // It wrote only its own store; what it scanned is untouched.
    expect(readdirSync(seorak).filter((name) => !name.startsWith("resources.sqlite"))).toEqual(["repos.json"]);
    expect(existsSync(join(home, "dev", "alpha", "node_modules", "a", "i.js"))).toBe(true);
    expect(readdirSync(temp)).toEqual(["live-git-1"]);
  });

  test("says when the passes ran out before a cycle completed, and refuses a bad argument", () => {
    for (const name of readdirSync(seorak)) if (name.startsWith("resources.sqlite")) rmSync(join(seorak, name), { force: true });
    const short = run("--no-processes", "--budget-ms", "1", "--max-passes", "1");
    expect(short.status).toBe(2);
    expect(short.lines.at(-1)!.summary).toMatchObject({ passes: 1, cycleCompleted: false, stoppedBy: "max_passes" });
    expect(run("--max-passes", "zero").status).toBe(64);
    expect(run("--max-minutes", "-1").status).toBe(64);
    expect(run("--max-minutes", "0").status).toBe(64);
  });

  test("stops once its time runs out, ten minutes unless told otherwise", () => {
    for (const name of readdirSync(seorak)) if (name.startsWith("resources.sqlite")) rmSync(join(seorak, name), { force: true });
    const timed = run("--no-processes", "--budget-ms", "1", "--max-minutes", "0.00001");
    expect(timed.status).toBe(2);
    expect(timed.lines.at(-1)!.summary).toMatchObject({ passes: 1, cycleCompleted: false, stoppedBy: "time" });
  });
});
