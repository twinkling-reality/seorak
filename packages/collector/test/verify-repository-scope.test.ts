/**
 * `seorak verify` without `--session` in a repository or folder that has no recorded
 * session: `--strict` never passes on another repository's run, and without it the
 * answer names the repository it is about.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.ts";
import { repoIdentityOrCwd } from "../src/git.ts";
import { appendLocalEvents } from "../src/local-store.ts";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-verify-scope-")));
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("SEORAK_DIR", join(root, "seorak"));
  vi.stubEnv("SEORAK_CONTROL_DIR", join(root, "control"));
  for (const dir of ["home", "seorak", "control"]) mkdirSync(join(root, dir));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function folder(name: string, repository = true): string {
  const path = join(root, name);
  mkdirSync(path);
  if (repository) {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args],
        { cwd: path, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } },
      );
    git("init", "--quiet", "-b", "main");
    git("commit", "--quiet", "--allow-empty", "-m", name);
  }
  return path;
}

/** One run in `cwd` with an edit and then a passing test: clean and ready. */
function recordVerifiedRun(cwd: string): void {
  recordRun(cwd, true);
}

function recordRun(cwd: string, tested: boolean, start: object = {}): void {
  const sessionId = `run-${cwd.split("/").at(-1)}${tested ? "" : "-untested"}`;
  const at = (seconds: number) => new Date(Date.now() - seconds * 1_000).toISOString();
  const call = (suffix: string, seconds: number, facts: object) =>
    ({
      kind: "tool.call",
      eventId: `${sessionId}-${suffix}`,
      sessionId,
      at: at(seconds),
      errored: false,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      ...facts,
    }) as SessionEvent;
  appendLocalEvents([
    {
      kind: "session.start",
      eventId: `${sessionId}-start`,
      sessionId,
      at: at(30),
      ...repoIdentityOrCwd(cwd),
      agent: "claude-code",
      agentVersion: "1.0.0",
      ...start,
    } as SessionEvent,
    call("edit", 20, { toolName: "Edit", fileId: "a".repeat(64) }),
    tested
      ? call("test", 10, { toolName: "Bash", verificationKind: "test", verificationPassed: true })
      : call("edit-2", 5, { toolName: "Edit", fileId: "a".repeat(64) }),
  ]);
}

async function verify(cwd: string, ...flags: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line) => void out.push(String(line)));
  vi.spyOn(console, "error").mockImplementation((line) => void err.push(String(line)));
  try {
    const code = await run(["verify", "--cwd", cwd, ...flags]);
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    vi.restoreAllMocks();
  }
}

describe.each([
  ["repository", true],
  ["folder outside any repository", false],
])("seorak verify in a %s without a recorded session", (_name, repository) => {
  it("fails --strict and says that no session is recorded there", async () => {
    recordVerifiedRun(folder("api"));
    const here = folder("web", repository);

    expect(await verify(here, "--strict")).toEqual({
      code: 1,
      out: "",
      err: "✘ no session is recorded in web",
    });
    const json = await verify(here, "--strict", "--json");
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toEqual({
      error: "session_not_found",
      sessionId: null,
      repoLabel: "web",
    });
  });

  it("does not call a run of the same name one of elsewhere", async () => {
    const before = folder("web");
    recordVerifiedRun(before);
    rmSync(before, { recursive: true });
    mkdirSync(join(root, "sub"));
    expect((await verify(folder("sub/web", repository))).out).toContain(
      "\n  no session is recorded for web as it is now, so this is the newest run recorded under that name\n",
    );
  });

  it("says without --strict that the answer is about another repository", async () => {
    recordVerifiedRun(folder("api"));
    const here = folder("web", repository);

    const human = await verify(here);
    expect(human.code).toBe(0);
    expect(human.out.split("\n").slice(0, 2)).toEqual([
      "seorak verify (api, claude-code): clean [handoff: caution]",
      "  no session is recorded in web, so this is the newest run recorded elsewhere, in api",
    ]);
    expect(JSON.parse((await verify(here, "--json")).out)).toMatchObject({
      repoLabel: "api",
      noSessionIn: "web",
    });
  });

  it("judges the run recorded there, although another repository has a newer one", async () => {
    const here = folder("web", repository);
    recordVerifiedRun(here);
    recordVerifiedRun(folder("api"));

    for (const [cwd, ...flags] of [[here], [here, "--strict"], [relative(process.cwd(), here)]]) {
      const { code, out } = await verify(cwd!, ...flags);
      expect(code).toBe(0);
      expect(out).toContain("seorak verify (web, claude-code): clean");
      expect(out).not.toContain("no session is recorded");
    }
    expect(JSON.parse((await verify(here, "--json")).out)).not.toHaveProperty("noSessionIn");
  });
});

describe("seorak verify in one of several checkouts of a repository", () => {
  /** A checkout beside `of` that the collector has seen, as a linked worktree or a clone. */
  function checkoutOf(of: string, name: string, how: "worktree" | "clone"): string {
    const path = join(root, name);
    const { repoId } = repoIdentityOrCwd(of);
    const args = how === "clone" ? ["clone", "--quiet", of, path] : ["worktree", "add", "--quiet", path];
    execFileSync("git", args, { cwd: of, stdio: "ignore" });
    expect(repoIdentityOrCwd(path).repoId).toBe(repoId);
    return path;
  }

  it.each(["worktree", "clone"] as const)("does not pass a %s without a session on the run of another", async (how) => {
    const web = folder("web");
    const feat = checkoutOf(web, "feat", how);
    recordVerifiedRun(web);
    // Evidence of this folder, which says nothing about the run in the other one.
    writeFileSync(join(feat, "a.test.ts"), "it.skip('x', () => {});\n");
    execFileSync("git", ["add", "."], { cwd: feat });

    expect(await verify(feat, "--strict")).toEqual({
      code: 1,
      out: "",
      err: "✘ no session is recorded in feat",
    });
    const { code, out } = await verify(feat);
    expect(code).toBe(0);
    expect(out.split("\n").slice(0, 2)).toEqual([
      "seorak verify (web, claude-code): clean [handoff: caution]",
      "  no session is recorded in feat, so this is the newest run recorded elsewhere, in web",
    ]);
    expect((await verify(web, "--strict")).code).toBe(0);
  });

  it.each(["worktree", "clone"] as const)("does not pass on the run of a %s that was removed", async (how) => {
    const web = folder("web");
    recordVerifiedRun(checkoutOf(web, "feat", how));
    rmSync(join(root, "feat"), { recursive: true });
    expect((await verify(web, "--strict")).err).toBe("✘ no session is recorded in web");
    expect((await verify(web)).out).toContain("no session is recorded in web, so this is the newest run recorded elsewhere, in feat");
  });

  it("does not pass a new worktree on the run of one that was removed before it", async () => {
    const web = folder("web");
    recordVerifiedRun(checkoutOf(web, "old", "worktree"));
    execFileSync("git", ["worktree", "remove", "--force", join(root, "old")], { cwd: web });
    expect((await verify(checkoutOf(web, "new", "worktree"), "--strict")).err).toBe("✘ no session is recorded in new");
  });

  it("does not pass a checkout git cannot read on the run of another", async () => {
    const web = folder("web");
    const feat = checkoutOf(web, "feat", "clone");
    recordVerifiedRun(web);
    rmSync(join(feat, ".git"), { recursive: true });
    expect((await verify(feat, "--strict")).err).toBe("✘ no session is recorded in feat");
  });

  it("is blocked by a run that goes on after its folder was renamed and renamed back", async () => {
    const web = folder("web");
    recordVerifiedRun(web);
    renameSync(web, join(root, "app"));
    recordRun(join(root, "app"), false);
    renameSync(join(root, "app"), web);
    const { code, out } = await verify(web, "--strict");
    expect(code).toBe(1);
    expect(out).toMatch(/^seorak verify \(app, claude-code\): unverified .*\n  recorded under the name app, not web\n/);
    expect(out).toContain("active sessions in the same checkout: 2");
  });

  it("is blocked by a run that goes on after its worktree was moved", async () => {
    const web = folder("web");
    recordRun(checkoutOf(web, "old", "worktree"), false);
    execFileSync("git", ["worktree", "move", join(root, "old"), join(root, "new")], { cwd: web });
    recordVerifiedRun(join(root, "new"));
    expect((await verify(join(root, "new"), "--strict")).code).toBe(1);
    // Not by one in a worktree that is still there.
    recordRun(checkoutOf(web, "other", "worktree"), false);
    recordVerifiedRun(web);
    expect((await verify(join(root, "new"), "--json")).out).not.toContain("run-other-untested");
  });

  it("judges a newer run whose sender chose a label of its own before an older one", async () => {
    const web = folder("web");
    recordVerifiedRun(web);
    recordRun(web, false, { repoLabel: "Web App" });
    appendLocalEvents([{
      kind: "session.end", eventId: "end", sessionId: "run-web-untested", at: new Date().toISOString(), reason: "other",
    }]);
    const { code, out } = await verify(web, "--strict");
    expect(code).toBe(1);
    expect(out).toContain("seorak verify (Web App, claude-code): unverified");
  });

  it.each([
    ["a loop of links", (path: string) => symlinkSync(path, path), "loop"],
    ["a name longer than the system takes", () => {}, "n".repeat(300)],
  ])("answers about a folder it cannot open: %s", async (_label, make, name) => {
    recordVerifiedRun(folder("web"));
    make(join(root, name));
    expect(await verify(join(root, name), "--strict")).toEqual({
      code: 1, out: "", err: `✘ no session is recorded in ${name}`,
    });
  });

  it("names the other checkout above the sessions that are active there", async () => {
    const web = folder("web");
    recordVerifiedRun(web);
    recordRun(web, false);
    const { out } = await verify(checkoutOf(web, "feat", "worktree"));
    expect(out).toContain("  active sessions in web: 2\n");
  });

  it("counts the runs of a checkout with the same folder name as its own", async () => {
    const web = folder("web");
    mkdirSync(join(root, "other"));
    const twin = checkoutOf(web, "other/web", "clone");
    recordVerifiedRun(twin);
    const { code, out } = await verify(web, "--strict");
    expect(code).toBe(0);
    expect(out).not.toContain("recorded");
  });

  it("stays about the checkout's own run when a ready one goes on under a folder that is gone", async () => {
    const web = folder("web");
    recordVerifiedRun(checkoutOf(web, "old", "worktree"));
    execFileSync("git", ["worktree", "remove", "--force", join(root, "old")], { cwd: web });
    appendLocalEvents([{
      kind: "session.start", eventId: "own", sessionId: "own", at: new Date(Date.now() - 60_000).toISOString(),
      ...repoIdentityOrCwd(web), agent: "claude-code", agentVersion: "1.0.0",
    }]);
    const { out } = await verify(web);
    expect(out).toMatch(/^seorak verify \(web, claude-code\): clean .*\n  edits: 0, .*\n  not verified: no edits or check results recorded\n/);
    expect(out).toContain("active sessions in the same checkout: 2");
  });

  it("finds the runs of a renamed folder whose git directory lies elsewhere, as a submodule's does", async () => {
    const web = folder("web");
    execFileSync("git", ["init", "--quiet", "--separate-git-dir", join(root, "web.git")], { cwd: web });
    recordVerifiedRun(web);
    renameSync(web, join(root, "app"));
    const { code, out } = await verify(join(root, "app"), "--strict");
    expect(code).toBe(0);
    expect(out).toContain("recorded under the name web, not app");
  });

  it("still finds the runs of a folder that was renamed, also through its subfolders", async () => {
    recordVerifiedRun(folder("web"));
    renameSync(join(root, "web"), join(root, "app"));
    mkdirSync(join(root, "app", "src"));
    for (const cwd of [join(root, "app"), join(root, "app", "src")]) {
      const { code, out } = await verify(cwd, "--strict");
      expect(code).toBe(0);
      expect(out).toMatch(/^seorak verify \(web, claude-code\): clean .*\n  recorded under the name web, not app\n/);
    }
    expect(JSON.parse((await verify(join(root, "app"), "--json")).out)).toMatchObject({ repoLabel: "web", askedIn: "app" });
    expect((await verify(join(root, "app"), "--session", "run-web")).out).not.toContain("recorded under");

    recordVerifiedRun(join(root, "app"));
    expect((await verify(join(root, "app"))).out).toMatch(/^seorak verify \(app, claude-code\): clean .*\n  edits/);
  });
});

it("finds a folder outside any repository through a link to it, and records no folder it only asks about", async () => {
  const here = folder("web", false);
  recordVerifiedRun(here);
  symlinkSync(here, join(root, "link"));
  const ledger = readFileSync(join(root, "seorak", "repo-identity.json"), "utf8");

  expect((await verify(join(root, "link"), "--strict")).code).toBe(0);
  expect((await verify(folder("never", false), "--strict")).err).toBe("✘ no session is recorded in never");
  expect((await verify(join(root, "missing"), "--strict")).err).toBe("✘ no session is recorded in missing");
  expect(readFileSync(join(root, "seorak", "repo-identity.json"), "utf8")).toBe(ledger);
});

it("still judges a named session of another repository, and does not pass its diff unread", async () => {
  recordVerifiedRun(folder("api"));
  const { code, out } = await verify(folder("web"), "--session", "run-api", "--strict");
  expect(code).toBe(1);
  expect(out).toContain("clean [handoff: caution]");
  expect(out).toContain("diff not read: this folder is not the one the run is recorded in");
  expect(out).not.toContain("no session is recorded");
});
