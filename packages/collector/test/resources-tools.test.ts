/*
 * Tool adapters and discovery (ADR 011 decisions 2 and 5): from declared roots
 * to candidate resources, reading directory listings and git's own ignored
 * list only. Everything runs against a fake home, a fake temp dir, and fixture
 * repositories in a fresh temp dir this file removes; nothing real is read.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { ignoredDirectories, listWorktrees } from "../src/resources/git.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";
import {
  claudeProjectFolderName,
  discoverMachine,
  discoverRepo,
  expandRoot,
  labelFor,
  type Candidate,
  type DiscoveryContext,
} from "../src/resources/tools/index.ts";
import { listTemp, tempMembers } from "../src/resources/tools/test-harness.ts";
import { CURSOR } from "../src/resources/tools/agents.ts";
import { CURSOR_PROCESSES } from "../src/resources/catalog.ts";

// Every directory discovery lists, so a test can prove a protected folder never is.
const listed = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: ((path: Parameters<typeof fs.readdirSync>[0], ...rest: unknown[]) => {
      listed.push(String(path));
      return (fs.readdirSync as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readdirSync,
  };
});

let base = "";
let home = "";
let temp = "";
let alpha = "";
let socketServer: Server | null = null;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

function touch(path: string, text = "x"): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function context(over: Partial<DiscoveryContext> = {}): DiscoveryContext {
  return {
    platform: "darwin",
    home,
    tempDir: temp,
    cacheDir: join(base, "C"),
    xDir: join(base, "X"),
    uid: process.getuid?.() ?? null,
    repos: [{ repoId: "repo-alpha", repoLabel: "alpha", toplevel: alpha }],
    learnedTempPatterns: [],
    isProtected: (path) => path === join(home, "Documents") || path.startsWith(join(home, "Documents") + "/"),
    git: {
      listWorktrees: (path) => listWorktrees(path, { timeoutMs: 10_000 }),
      ignoredDirectories: (path) => ignoredDirectories(path, { timeoutMs: 10_000 }),
    },
    ...over,
  };
}

const brief = (c: Candidate) => [c.kind, c.tool, c.scope, c.repoId, c.path, c.ruleId];

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "srt-")));
  home = join(base, "home");
  temp = join(base, "T");
  alpha = join(home, "dev", "alpha");
  mkdirSync(alpha, { recursive: true });
  mkdirSync(temp, { recursive: true });

  git(alpha, "init", "-q", "-b", "main");
  touch(join(alpha, ".gitignore"), "node_modules/\ndist/\ntarget/\n.next/\n.venv/\n.claude/worktrees/\ndata/\n");
  touch(join(alpha, "package.json"), "{}");
  touch(join(alpha, "pnpm-lock.yaml"), "lock");
  touch(join(alpha, "crates", "app", "Cargo.toml"), "[package]");
  touch(join(alpha, "web", "package.json"), "{}");
  touch(join(alpha, "py", "uv.lock"), "lock");
  git(alpha, "add", "-A");
  git(alpha, "commit", "-q", "-m", "init");
  touch(join(alpha, "node_modules", "a", "i.js"));
  touch(join(alpha, "dist", "a.js"));
  touch(join(alpha, "crates", "app", "target", "debug", "z"));
  touch(join(alpha, "web", ".next", "cache", "c"));
  touch(join(alpha, "py", ".venv", "bin", "python"));
  touch(join(alpha, "data", "keep.db"));
  git(alpha, "worktree", "add", "-q", join(alpha, ".claude", "worktrees", "wt1"), "-b", "wt1");
  touch(join(alpha, ".claude", "worktrees", "wt1", "node_modules", "q", "i.js"));
  git(alpha, "worktree", "add", "-q", join(home, ".codex", "worktrees", "t1", "alpha"), "-b", "codex-t1");

  // Agent data.
  touch(join(home, ".claude", "projects", claudeProjectFolderName(alpha), "s1.jsonl"));
  touch(join(home, ".claude", "projects", claudeProjectFolderName(join(alpha, ".claude", "worktrees", "wt1")), "s2.jsonl"));
  touch(join(home, ".claude", "projects", "-Users-someone-dev-deleted-repo", "s3.jsonl"));
  touch(join(home, ".codex", "sessions", "2026", "12", "01", "rollout-1.jsonl"));
  touch(join(home, ".gemini", "antigravity", "brain", "b-1", "x"));

  // Caches.
  touch(join(home, "Library", "Caches", "uv", "wheels", "w"));
  touch(join(home, ".cargo", "registry", "src", "idx", "c"));
  touch(join(home, "Library", "Caches", "com.example.App.ShipIt", "update.abc", "u"));
  touch(join(home, "Library", "Caches", "com.example.App.ShipIt", "other", "o"));
  touch(join(home, "Library", "Application Support", "Cursor", "Partitions", "p1", "Cache", "c"));
  touch(join(home, "Library", "Application Support", "Cursor", "Partitions", "p1", "Local Storage", "l"));
  touch(join(home, "Library", "Caches", "Google", "Chrome", "c"));
  touch(join(base, "X", "com.google.Chrome.code_sign_clone", "c"));
  touch(join(home, "Library", "Caches", "ms-playwright", "chromium-1", "c"));
  touch(join(home, ".local", "share", "claude", "versions", "2.0.1", "claude"));
  touch(join(home, ".local", "share", "claude", "versions", "2.0.2", "claude"));
  touch(join(home, ".cache", "uv", "x"));

  // A registered repo inside a privacy-protected folder.
  touch(join(home, "Documents", "beta", "node_modules", "a", "i.js"));

  // Temp entries.
  for (const name of ["live-git-1", "precise-load-2", "pytest-of-dev", "alpha-run-3", "cw12", "random-thing", "com.apple.launchd.x", ".hidden", "homed"]) {
    mkdirSync(join(temp, name));
  }
  touch(join(temp, "probe.txt"));
  // macOS caps a socket path at 104 bytes, hence the short fixture names.
  socketServer = createServer();
  await new Promise<void>((resolve) => socketServer!.listen(join(temp, "discord-ipc-0"), resolve));
});

afterAll(async () => {
  if (socketServer !== null) await new Promise<void>((resolve) => socketServer!.close(() => resolve()));
  if (base !== "") rmSync(base, { recursive: true, force: true });
});

describe("Cursor's processes", () => {
  test("the tool adapter names the catalog's list itself, so the two never drift apart", () => {
    expect(CURSOR.appProcesses).toBe(CURSOR_PROCESSES);
  });
});

describe("expandRoot", () => {
  test("resolves tokens, one-level globs and alternatives from listings", () => {
    const ctx = context();
    expect(expandRoot("~/Library/Caches/*.ShipIt/update.*", ctx)).toEqual([
      join(home, "Library", "Caches", "com.example.App.ShipIt", "update.abc"),
    ]);
    expect(expandRoot("~/Library/Application Support/Cursor/Partitions/*/{Cache,Code Cache,GPUCache}", ctx)).toEqual([
      join(home, "Library", "Application Support", "Cursor", "Partitions", "p1", "Cache"),
    ]);
    expect(expandRoot("$X/com.google.Chrome.code_sign_clone", ctx)).toEqual([
      join(base, "X", "com.google.Chrome.code_sign_clone"),
    ]);
    expect(expandRoot("$TMP/cw[0-9]*", ctx)).toEqual([join(temp, "cw12")]);
    expect(expandRoot("$CACHE/anything", context({ cacheDir: null }))).toEqual([]);
    listed.length = 0;
    expect(expandRoot("~/Documents/*", ctx)).toEqual([]);
    expect(listed).toEqual([]);
  });
});

describe("discoverRepo", () => {
  test("finds linked worktrees by tool, and the dependencies and build outputs git ignores", async () => {
    const found = (await discoverRepo(context().repos[0]!, context()))!;
    const rows = found.map(brief).sort((a, b) => String(a[4]).localeCompare(String(b[4])));
    expect(rows).toEqual(
      [
        ["agent_data", "claude-code", "project", "repo-alpha", join(home, ".claude", "projects", claudeProjectFolderName(alpha)), null],
        ["agent_data", "claude-code", "project", "repo-alpha", join(home, ".claude", "projects", claudeProjectFolderName(join(alpha, ".claude", "worktrees", "wt1"))), null],
        ["worktree", "codex", "project", "repo-alpha", join(home, ".codex", "worktrees", "t1", "alpha"), null],
        ["worktree", "claude-code", "project", "repo-alpha", join(alpha, ".claude", "worktrees", "wt1"), null],
        ["dependencies", "pnpm", "project", "repo-alpha", join(alpha, ".claude", "worktrees", "wt1", "node_modules"), null],
        ["build_output", "cargo", "project", "repo-alpha", join(alpha, "crates", "app", "target"), "S3"],
        ["build_output", "unknown", "project", "repo-alpha", join(alpha, "dist"), null],
        ["dependencies", "pnpm", "project", "repo-alpha", join(alpha, "node_modules"), null],
        ["dependencies", "uv", "project", "repo-alpha", join(alpha, "py", ".venv"), null],
        ["build_output", "nextjs", "project", "repo-alpha", join(alpha, "web", ".next"), "S5"],
      ].sort((a, b) => String(a[4]).localeCompare(String(b[4]))),
    );
    // An ignored folder of no known kind (data/) is never a candidate, and the main checkout is bedrock.
    expect(found.some((c) => c.path === join(alpha, "data") || c.path === alpha)).toBe(false);
  });

  test("labels never carry a path outside the repository or the home folder", async () => {
    const found = (await discoverRepo(context().repos[0]!, context()))!;
    for (const candidate of found) {
      expect(candidate.label.length).toBeLessThanOrEqual(160);
      expect(candidate.label).not.toContain(base);
      expect(candidate.label).not.toContain("/Users/");
      expect(candidate.root.length).toBeGreaterThan(0);
    }
    const wt = found.find((c) => c.kind === "worktree" && c.tool === "claude-code")!;
    expect(wt.label).toBe("alpha/.claude/worktrees/wt1");
    const transcripts = found.find((c) => c.kind === "agent_data" && c.path.endsWith(claudeProjectFolderName(alpha)))!;
    expect(transcripts.label).toBe("alpha: claude-code transcripts");
  });

  test("a repository inside a privacy-protected folder is never read", async () => {
    const calls: string[] = [];
    const ctx = context({
      repos: [{ repoId: "repo-beta", repoLabel: "beta", toplevel: join(home, "Documents", "beta") }],
      git: {
        listWorktrees: async (path) => {
          calls.push(path);
          return null;
        },
        ignoredDirectories: async (path) => {
          calls.push(path);
          return null;
        },
      },
    });
    expect(await discoverRepo(ctx.repos[0]!, ctx)).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("with the one privacy guard, a repository reached through a symlink or another case of a protected folder is never read", async () => {
    const guard = createPrivacyGuard({ platform: "darwin", home });
    symlinkSync(join(home, "Documents", "beta"), join(home, "dev", "beta-link"));
    const calls: string[] = [];
    const ctx = context({
      isProtected: guard.isProtected,
      git: {
        listWorktrees: async (path) => {
          calls.push(path);
          return null;
        },
        ignoredDirectories: async (path) => {
          calls.push(path);
          return null;
        },
      },
    });
    listed.length = 0;
    for (const toplevel of [join(home, "dev", "beta-link"), join(home, "documents", "beta")]) {
      expect(await discoverRepo({ repoId: "repo-beta", repoLabel: "beta", toplevel }, ctx), toplevel).toEqual([]);
    }
    expect(calls).toEqual([]);
    expect(listed.filter((path) => path.toLowerCase().includes("/documents"))).toEqual([]);
  });

  test("a repository git cannot read is null, so the scanner keeps what it had", async () => {
    const ctx = context({ repos: [{ repoId: "repo-x", repoLabel: "x", toplevel: join(base, "not-a-repo") }] });
    mkdirSync(join(base, "not-a-repo"), { recursive: true });
    expect(await discoverRepo(ctx.repos[0]!, ctx)).toBeNull();
  });
});

describe("listTemp and tempMembers", () => {
  const members = (ctx = context()) => {
    const listing = listTemp(ctx)!;
    return tempMembers(ctx, listing, listing.names);
  };

  test("reads the temp dir one level deep: a pattern's entries name it, others name none, and system, hidden, and socket entries are never members", () => {
    const rows = members().map((member) => [member.name, member.pattern]);
    expect(rows).toEqual([
      ["alpha-run-3", "alpha-*"],
      ["cw12", "cw[0-9]*"],
      ["live-git-1", "live-*"],
      ["precise-load-2", "precise-*"],
      ["probe.txt", "probe*"],
      ["pytest-of-dev", "pytest-*"],
      ["random-thing", null],
    ]);
    for (const member of members()) {
      expect(member.inode).toBeGreaterThan(0);
      expect(member.topMtimeMs).toBeGreaterThan(0);
    }
  });

  test("learned prefixes join the seed list", () => {
    expect(members(context({ learnedTempPatterns: ["random-*"] })).find((member) => member.name === "random-thing")?.pattern).toBe("random-*");
  });

  test("lists the temp root once, names only, and any slice of the names gives the same members as the whole", () => {
    listed.length = 0;
    const listing = listTemp(context())!;
    expect(listed).toEqual([temp]);
    expect(listing.names).toEqual([...listing.names].sort());
    expect(listing.names).toContain(".hidden");
    const sliced = [0, 3, 6, 9, 12].flatMap((start) => tempMembers(context(), listing, listing.names.slice(start, start + 3)));
    expect(sliced).toEqual(tempMembers(context(), listing, listing.names));
    expect(listed).toEqual([temp]);
  });

  test("a link, another user's entry, or an entry on another volume is never a member", () => {
    symlinkSync(join(temp, "live-git-1"), join(temp, "live-link-1"));
    try {
      expect(members().map((member) => member.name)).not.toContain("live-link-1");
    } finally {
      rmSync(join(temp, "live-link-1"));
    }
    const uid = process.getuid?.();
    if (uid !== undefined) expect(members(context({ uid: uid + 1 }))).toEqual([]);
    const listing = listTemp(context())!;
    expect(tempMembers(context(), { ...listing, device: listing.device + 1 }, listing.names)).toEqual([]);
  });

  test("a protected entry is never a member, and a protected or missing temp dir lists nothing", () => {
    const ctx = context({ isProtected: (path) => path === join(temp, "live-git-1") });
    expect(members(ctx).map((member) => member.name)).not.toContain("live-git-1");
    expect(listTemp(context({ isProtected: (path) => path === temp }))).toBeNull();
    expect(listTemp(context({ tempDir: null }))).toBeNull();
    expect(listTemp(context({ tempDir: join(base, "missing") }))).toBeNull();
  });
});

describe("discoverMachine", () => {
  test("expands the enabled catalog rules and each tool's machine roots", () => {
    const rows = discoverMachine(context()).map((c) => [c.kind, c.tool, c.ruleId, c.path.replace(home, "~").replace(base, "<base>")]);
    expect(rows).toEqual(
      expect.arrayContaining([
        ["cache", "uv", "S6", "~/Library/Caches/uv"],
        ["cache", "uv", "S6", "~/.cache/uv"],
        ["cache", "cargo", "S6", "~/.cargo/registry/src"],
        ["cache", "electron", "S11", "~/Library/Caches/com.example.App.ShipIt/update.abc"],
        ["cache", "cursor", "S8", "~/Library/Application Support/Cursor/Partitions/p1/Cache"],
        ["cache", "chrome", "S2", "~/Library/Caches/Google/Chrome"],
        ["cache", "chrome", "S2", "<base>/X/com.google.Chrome.code_sign_clone"],
        ["cache", "claude-code", "S10", "~/.local/share/claude/versions/2.0.1"],
        ["cache", "claude-code", "S10", "~/.local/share/claude/versions/2.0.2"],
        ["cache", "playwright", null, "~/Library/Caches/ms-playwright"],
        ["agent_data", "codex", null, "~/.codex/sessions"],
        ["agent_data", "antigravity", null, "~/.gemini/antigravity/brain/b-1"],
        ["agent_data", "claude-code", null, "~/.claude/projects/-Users-someone-dev-deleted-repo"],
      ]),
    );
    // Nothing is found twice.
    const paths = rows.map((row) => row[3]);
    expect(new Set(paths).size).toBe(paths.length);
    // Transcripts of registered repos are project data, found by discoverRepo.
    expect(paths.some((path) => String(path).includes(claudeProjectFolderName(alpha)))).toBe(false);
    for (const candidate of discoverMachine(context())) {
      expect(candidate.scope).toBe("machine");
      expect(candidate.repoId).toBeNull();
      expect(candidate.label).not.toContain(base);
    }
  });

  test("never lists inside a privacy-protected folder", () => {
    const ctx = context({ isProtected: (path) => path.startsWith(join(home, "Library")) });
    listed.length = 0;
    const rows = discoverMachine(ctx);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.filter((path) => path.startsWith(join(home, "Library")))).toEqual([]);
    expect(rows.some((c) => c.path.startsWith(join(home, "Library")))).toBe(false);
    expect(rows.some((c) => c.path === join(home, ".cargo", "registry", "src"))).toBe(true);
  });
});

describe("labelFor", () => {
  test("labels write placeholders, never the home directory or a ~/ path", () => {
    const ctx = context();
    expect(labelFor(join(home, ".cargo", "registry", "src"), ctx)).toBe("<home>/.cargo/registry/src");
    expect(labelFor(join(home, ".claude", "projects", "-Users-someone-dev-x"), ctx)).toBe("<home>/.claude/projects/-~-dev-x");
    for (const path of [join(home, "a"), join(home, ".cache", "uv")]) {
      const label = labelFor(path, ctx);
      expect(label).not.toContain(home);
      expect(label).not.toContain("~/");
    }
  });
});

describe("claudeProjectFolderName", () => {
  test("encodes a path the way Claude Code names its per-project folder", () => {
    expect(claudeProjectFolderName("/Users/dev/code/my.repo/.claude/worktrees/x_y")).toBe(
      "-Users-dev-code-my-repo--claude-worktrees-x-y",
    );
  });
});
