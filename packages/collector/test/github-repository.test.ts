/**
 * github-repository.test.ts: the default-OFF `githubRepository` opt-in.
 *
 * Contracts under test:
 *
 *   - `githubRepositoryFromOrigin` names a repository only for a literal
 *     github.com or ssh.github.com remote, in the https, ssh, scp, and git forms,
 *     lowercased, with userinfo dropped before anything is kept. Every other host,
 *     an SSH alias, and any path that is not exactly an owner and a name answer
 *     null;
 *   - session.start carries `githubRepository` only while the capture setting is
 *     on AND the session's repository has such a remote; off is the default;
 *   - the field passes the emit tripwire, and a credential in the remote never
 *     reaches the event.
 *
 * fs-sandboxed: SEORAK_DIR points at a temp dir (salt, ledger, capture.json), and
 * each repository is a fresh `git init` under the same sandbox.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseClaudeCodeHook } from "../src/adapters/claude-code.ts";
import { resetCaptureSettingsCache } from "../src/capture-settings.ts";
import { assertEmitSafe } from "../src/emit.ts";
import { githubRepositoryFromOrigin } from "../src/github-repository.ts";
import { toSessionStart } from "../src/hooks.ts";
import { captureSettingsPath } from "../src/paths.ts";

let sandbox: string;
const saved = {
  dir: process.env.SEORAK_DIR,
  momentum: process.env.SEORAK_MOMENTUM,
};

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-github-repository-"));
  process.env.SEORAK_DIR = sandbox;
  // Keep the start hook out of the branch read; only the origin matters here.
  process.env.SEORAK_MOMENTUM = "0";
});

afterEach(() => {
  rmSync(captureSettingsPath(), { force: true });
  resetCaptureSettingsCache();
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
  if (saved.dir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = saved.dir;
  if (saved.momentum === undefined) delete process.env.SEORAK_MOMENTUM;
  else process.env.SEORAK_MOMENTUM = saved.momentum;
});

function optIn(githubRepository: boolean): void {
  writeFileSync(captureSettingsPath(), JSON.stringify({ githubRepository }), "utf8");
  resetCaptureSettingsCache();
}

function repository(name: string, origin: string | null): string {
  const root = join(sandbox, name);
  mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: root });
  if (origin !== null) execFileSync("git", ["remote", "add", "origin", origin], { cwd: root });
  return root;
}

function start(cwd: string) {
  const input = parseClaudeCodeHook({
    hook_event_name: "SessionStart",
    session_id: `github-${Math.random().toString(16).slice(2)}`,
    cwd,
    source: "startup",
    transcript_path: join(sandbox, "missing-transcript.jsonl"),
  });
  if (!input) throw new Error("expected a valid Claude Code hook fixture");
  return toSessionStart(input) as unknown as Record<string, unknown>;
}

describe("githubRepositoryFromOrigin", () => {
  it("names the repository for every GitHub remote form, lowercased", () => {
    for (const [remote, expected] of [
      ["https://github.com/Twinkling-Reality/Seorak.git", "twinkling-reality/seorak"],
      ["https://github.com/owner/name", "owner/name"],
      ["https://github.com/owner/name/", "owner/name"],
      ["http://github.com/owner/name.git", "owner/name"],
      ["git@github.com:Owner/Name.git", "owner/name"],
      ["ssh://git@github.com/owner/name.git", "owner/name"],
      ["ssh://git@github.com:22/owner/name", "owner/name"],
      ["ssh://git@ssh.github.com:443/owner/name.git", "owner/name"],
      ["git://github.com/owner/name.git", "owner/name"],
      ["  https://GitHub.com/owner/name.with_dots-1.git  ", "owner/name.with_dots-1"],
    ] as const) {
      expect(githubRepositoryFromOrigin(remote), remote).toBe(expected);
    }
  });

  it("drops userinfo, so a token in a remote can never be kept", () => {
    const named = githubRepositoryFromOrigin(
      "https://x-access-token:ghp_secretsecret@github.com/owner/name.git",
    );
    expect(named).toBe("owner/name");
    expect(githubRepositoryFromOrigin("https://user@github.com/owner/name")).toBe("owner/name");
  });

  it("names nothing for another host, an alias, or a path that is not owner/name", () => {
    for (const remote of [
      "https://gitlab.com/owner/name.git",
      "https://github.example.com/owner/name.git",
      "https://octo.ghe.com/owner/name.git",
      "git@github-work:owner/name.git",
      "git@gitlab.com:owner/name.git",
      "https://github.com/owner",
      "https://github.com/owner/name/tree/main",
      "https://github.com/owner/name.git/extra",
      "https://github.com/own er/name",
      "https://github.com/owner/..",
      "file:///Users/someone/owner/name.git",
      "/Users/someone/owner/name",
      "../owner/name",
      "",
      "not a url",
    ]) {
      expect(githubRepositoryFromOrigin(remote), remote).toBeNull();
    }
  });
});

describe("session.start githubRepository opt-in", () => {
  it("is off by default and when the owner turns it off", () => {
    const repo = repository("off", "https://github.com/owner/default-off.git");
    expect(start(repo).githubRepository).toBeUndefined();
    optIn(false);
    expect(start(repo).githubRepository).toBeUndefined();
  });

  it("names the GitHub repository while the owner has opted in", () => {
    optIn(true);
    const event = start(repository("on", "git@github.com:Owner/Opted-In.git"));
    expect(event.githubRepository).toBe("owner/opted-in");
    expect(() => assertEmitSafe(event as never)).not.toThrow();
  });

  it("names nothing for a repository without a GitHub remote, even opted in", () => {
    optIn(true);
    expect(start(repository("gitlab", "https://gitlab.com/owner/name.git")).githubRepository)
      .toBeUndefined();
    expect(start(repository("no-remote", null)).githubRepository).toBeUndefined();
    const notRepo = join(sandbox, "not-a-repository");
    mkdirSync(notRepo, { recursive: true });
    expect(start(notRepo).githubRepository).toBeUndefined();
  });

  it("never carries the credential from an authenticated remote", () => {
    optIn(true);
    const event = start(repository(
      "token",
      "https://x-access-token:ghp_secretsecret@github.com/owner/tokened.git",
    ));
    expect(event.githubRepository).toBe("owner/tokened");
    expect(JSON.stringify(event)).not.toContain("ghp_secretsecret");
    expect(JSON.stringify(event)).not.toContain("x-access-token");
  });
});
