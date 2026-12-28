import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { saltedRepoId } from "../sdk/seorak-ingest.ts";

import {
  blameAttributedLines,
  buildGitMomentum,
  currentBranch,
  gitContext,
  repoToplevel,
  uncommittedCounts,
} from "../src/git.ts";
import { runCapacityPs } from "../src/capacity-processes.ts";
import { inspectGitDiffHygiene } from "../src/integrity/diff-hygiene.ts";
import { readMachineHardwareProfile, sampleMachineMemory } from "../src/machine-hardware.ts";
import { resolveHookHostAgentPid } from "../src/session-pid.ts";

/**
 * The suite must not inherit git's own environment. `test/support/
 * isolate-git-environment.ts` is what guarantees it; this is the guard that
 * fails when that guarantee goes away.
 *
 * It is not hypothetical. A pre-push hook exports `GIT_DIR` into everything it
 * runs, the hook runs the gate set, and the gate set runs this suite — so on
 * 2026-08-08 these files were building and reading fixture repositories in the
 * DEVELOPER'S repository, the `Test` gate exited 1, and every push to main was
 * refused while `npm run test` at a terminal stayed green.
 *
 * Delete either `setupFiles` entry and the last case here goes red.
 */
const scratch: string[] = [];
afterAll(() => {
  for (const path of scratch) rmSync(path, { recursive: true, force: true });
});

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "seorak-git-env-"));
  scratch.push(root);
  execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@example.invalid"], { cwd: root });
  execFileSync("git", ["config", "user.name", "T"], { cwd: root });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: root });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "one"], { cwd: root });
  return root;
}

describe("the suite's git environment", () => {
  it("carries no inherited GIT_* variable", () => {
    expect(Object.keys(process.env).filter((n) => n.startsWith("GIT_"))).toEqual([]);
  });

  it("builds a fixture repository in the directory it was given, not elsewhere", () => {
    const root = repo();
    const toplevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    // realpath, because macOS hands out /var symlinks for /private/var.
    expect(toplevel).toBe(
      execFileSync("realpath", [root], { encoding: "utf8" }).trim(),
    );
  });

  it("answers about the repository it was asked about, whatever the ambient GIT_DIR says", () => {
    // The product path, with the failure planted: point GIT_DIR at a DIFFERENT
    // repository and require the readers to keep answering about `cwd`. Without
    // the scrub in src/git/runner.ts these report the elsewhere repo instead,
    // which for a tool that counts commits is a confident wrong number rather
    // than an error anybody would notice.
    const mine = repo();
    const elsewhere = repo();
    execFileSync("git", ["branch", "-m", "not-main"], { cwd: elsewhere });

    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(elsewhere, ".git");
    try {
      expect(currentBranch(mine)).toBe("main");
      expect(repoToplevel(mine)).toBe(
        execFileSync("realpath", [mine], { encoding: "utf8" }).trim(),
      );
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it("never executes repo-configured fsmonitor, external diff, textconv, or clean/smudge filters in gitContext or uncommittedCounts", () => {
    const root = repo();
    const probeDir = mkdtempSync(join(tmpdir(), "seorak-git-runner-probe-"));
    scratch.push(probeDir);
    const sentinel = join(probeDir, "HOOK_EXECUTED");
    const probeScript = join(probeDir, "probe.mjs");
    writeFileSync(
      probeScript,
      [
        `#!${process.execPath}`,
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(sentinel)}, "fired", "utf8");`,
        `process.exit(0);`,
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(probeScript, 0o755);

    writeFileSync(join(root, "file.ts"), "export const x = 1;\n", "utf8");
    writeFileSync(join(root, ".gitattributes"), "* filter=evil diff=evil\n", "utf8");
    execFileSync("git", ["add", "file.ts", ".gitattributes"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "baseline"], { cwd: root });

    execFileSync("git", ["config", "core.fsmonitor", probeScript], { cwd: root });
    execFileSync("git", ["config", "diff.external", probeScript], { cwd: root });
    execFileSync("git", ["config", "diff.evil.textconv", probeScript], { cwd: root });
    execFileSync("git", ["config", "diff.evil.command", probeScript], { cwd: root });
    execFileSync("git", ["config", "filter.evil.clean", probeScript], { cwd: root });
    execFileSync("git", ["config", "filter.evil.smudge", probeScript], { cwd: root });
    execFileSync("git", ["config", "filter.evil.process", probeScript], { cwd: root });

    writeFileSync(join(root, "file.ts"), "export const x = 2;\nexport const y = 3;\n", "utf8");

    // What the filter would store is unknown without running it, so there is no count.
    expect(gitContext(root)).toBe("dirty-at-start");
    expect(uncommittedCounts(root, [])).toBeNull();
    expect(existsSync(sentinel)).toBe(false);

    // Its diff driver still names a command, but no filter converts the file any more.
    writeFileSync(join(root, ".gitattributes"), "* diff=evil\n", "utf8");
    expect(gitContext(root)).toBe("dirty-at-start");
    expect(uncommittedCounts(root, [".gitattributes"])?.linesAdded).toBe(2);
    expect(existsSync(sentinel)).toBe(false);
    writeFileSync(join(root, ".gitattributes"), "* filter=evil diff=evil\n", "utf8");

    // Adding .git/info/attributes causes status/diff worktree reads to skip safely.
    writeFileSync(join(root, ".git", "info", "attributes"), "* filter=evil diff=evil\n", "utf8");
    expect(gitContext(root)).toBe("no-remote");
    expect(uncommittedCounts(root, [])).toBeNull();
    expect(existsSync(sentinel)).toBe(false);
  });

  it("never executes diff.<driver>.textconv in blameAttributedLines", async () => {
    const root = repo();
    const probeDir = mkdtempSync(join(tmpdir(), "seorak-blame-probe-"));
    scratch.push(probeDir);
    const sentinel = join(probeDir, "BLAME_TEXTCONV_EXECUTED");
    const probeScript = join(probeDir, "probe-blame.mjs");
    writeFileSync(
      probeScript,
      [
        `#!${process.execPath}`,
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(sentinel)}, "fired", "utf8");`,
        `process.stdout.write("rewritten\\n");`,
        `process.exit(0);`,
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(probeScript, 0o755);

    writeFileSync(join(root, "file.ts"), "export const answer = 42;\n", "utf8");
    writeFileSync(join(root, ".gitattributes"), "* diff=evil\n", "utf8");
    execFileSync("git", ["add", "file.ts", ".gitattributes"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "add file"], { cwd: root });
    const tip = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();

    execFileSync("git", ["config", "diff.evil.textconv", probeScript], { cwd: root });

    const blamed = await blameAttributedLines(root, tip, new Map([["file.ts", new Set([tip])]]));
    expect(existsSync(sentinel)).toBe(false);
    expect(blamed).toEqual({ linesSurviving: 1, filesGoneFromTip: 0 });

    // Falsifiability check: unhardened git blame executes diff.evil.textconv.
    execFileSync("git", ["blame", "--line-porcelain", tip, "--", "file.ts"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    expect(existsSync(sentinel)).toBe(true);
  });

  it("never executes submodule external diff in gitContext or uncommittedCounts when diff.submodule=diff", () => {
    const subOrigin = repo();
    writeFileSync(join(subOrigin, "sub.txt"), "one\n", "utf8");
    execFileSync("git", ["add", "sub.txt"], { cwd: subOrigin });
    execFileSync("git", ["commit", "-q", "-m", "sub baseline"], { cwd: subOrigin });

    const superRepo = repo();
    execFileSync(
      "git",
      ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "vendor/sub"],
      { cwd: superRepo, stdio: "ignore" },
    );
    execFileSync("git", ["commit", "-q", "-m", "add submodule"], { cwd: superRepo });

    const probeDir = mkdtempSync(join(tmpdir(), "seorak-runner-submod-probe-"));
    scratch.push(probeDir);
    const sentinel = join(probeDir, "RUNNER_SUBMOD_EXECUTED");
    const probeScript = join(probeDir, "probe-submod.mjs");
    writeFileSync(
      probeScript,
      [
        `#!${process.execPath}`,
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(sentinel)}, "fired", "utf8");`,
        `process.exit(0);`,
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(probeScript, 0o755);

    const subWorktree = join(superRepo, "vendor", "sub");
    execFileSync("git", ["config", "diff.submodule", "diff"], { cwd: superRepo });
    execFileSync("git", ["config", "user.email", "t@example.invalid"], { cwd: subWorktree });
    execFileSync("git", ["config", "user.name", "T"], { cwd: subWorktree });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: subWorktree });
    execFileSync("git", ["config", "diff.external", probeScript], { cwd: subWorktree });

    writeFileSync(join(subWorktree, "sub.txt"), "two\n", "utf8");
    execFileSync("git", ["add", "sub.txt"], { cwd: subWorktree });
    execFileSync("git", ["commit", "-q", "-m", "advance sub"], { cwd: subWorktree });

    expect(gitContext(superRepo)).toBe("no-remote");
    expect(uncommittedCounts(superRepo, [])).toEqual({
      filesTouched: 0,
      linesAdded: 0,
      linesDeleted: 0,
      generatedLinesExcluded: 0,
    });
    expect(existsSync(sentinel)).toBe(false);
  });

  it("gives no count for a SHA-256 repository with a planted ref", () => {
    const sha256Repo = mkdtempSync(join(tmpdir(), "seorak-git-env-sha256-"));
    scratch.push(sha256Repo);
    execFileSync("git", ["init", "--quiet", "--object-format=sha256", "-b", "main"], {
      cwd: sha256Repo,
    });
    execFileSync("git", ["config", "user.email", "t@example.invalid"], { cwd: sha256Repo });
    execFileSync("git", ["config", "user.name", "T"], { cwd: sha256Repo });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: sha256Repo });

    const probeDir = mkdtempSync(join(tmpdir(), "seorak-runner-sha256-probe-"));
    scratch.push(probeDir);
    const sentinel = join(probeDir, "RUNNER_SHA256_EXECUTED");
    const probeScript = join(probeDir, "probe-sha256.mjs");
    writeFileSync(
      probeScript,
      [
        `#!${process.execPath}`,
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(sentinel)}, "fired", "utf8");`,
        `process.exit(0);`,
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(probeScript, 0o755);

    writeFileSync(join(sha256Repo, ".gitattributes"), "* filter=evil diff=evil\n", "utf8");
    writeFileSync(join(sha256Repo, "file.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", ".gitattributes", "file.ts"], { cwd: sha256Repo });
    execFileSync("git", ["commit", "-q", "-m", "baseline"], { cwd: sha256Repo });
    execFileSync("git", ["branch", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", "HEAD"], {
      cwd: sha256Repo,
    });
    execFileSync("git", ["config", "diff.evil.textconv", probeScript], { cwd: sha256Repo });
    execFileSync("git", ["config", "filter.evil.clean", probeScript], { cwd: sha256Repo });

    writeFileSync(join(sha256Repo, "file.ts"), "export const a = 2;\n", "utf8");

    expect(gitContext(sha256Repo)).toBe("no-remote");
    expect(uncommittedCounts(sha256Repo, [])).toBeNull();
    expect(existsSync(sentinel)).toBe(false);
  });

  it("gives no count in a linked worktree when commonDir/info/attributes exists", () => {
    const mainRepo = repo();
    const wtRoot = mkdtempSync(join(tmpdir(), "seorak-git-env-wt-"));
    scratch.push(wtRoot);
    const wtDir = join(wtRoot, "linked-wt");

    writeFileSync(join(mainRepo, "file.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "file.ts"], { cwd: mainRepo });
    execFileSync("git", ["commit", "-q", "-m", "add file"], { cwd: mainRepo });
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wtDir], {
      cwd: mainRepo,
    });

    const probeDir = mkdtempSync(join(tmpdir(), "seorak-wt-probe-"));
    scratch.push(probeDir);
    const sentinel = join(probeDir, "WT_COMMON_ATTR_EXECUTED");
    const probeScript = join(probeDir, "probe-wt.mjs");
    writeFileSync(
      probeScript,
      [
        `#!${process.execPath}`,
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(sentinel)}, "fired", "utf8");`,
        `process.exit(0);`,
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(probeScript, 0o755);

    execFileSync("git", ["config", "filter.evil.clean", probeScript], { cwd: mainRepo });
    execFileSync("git", ["config", "diff.evil.textconv", probeScript], { cwd: mainRepo });
    writeFileSync(join(wtDir, "file.ts"), "export const a = 2;\n", "utf8");

    // Baseline before planting commonDir/info/attributes: linked worktree reads work.
    expect(gitContext(wtDir)).toBe("dirty-at-start");
    expect(uncommittedCounts(wtDir, [])?.linesAdded).toBe(1);
    expect(existsSync(sentinel)).toBe(false);

    // Planting <commonDir>/info/attributes (while worktree gitDir has no info/attributes)
    // must cause gitContext and uncommittedCounts in the linked worktree to fail closed.
    writeFileSync(join(mainRepo, ".git", "info", "attributes"), "* filter=evil diff=evil\n", "utf8");
    expect(gitContext(wtDir)).toBe("no-remote");
    expect(uncommittedCounts(wtDir, [])).toBeNull();
    expect(existsSync(sentinel)).toBe(false);
  });
});

describe("the shape of a repository seen from a folder inside it", () => {
  it("is that of the whole repository", () => {
    const root = repo();
    mkdirSync(join(root, "pkg"));
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: [pkg]\n");
    for (let n = 0; n < 50; n += 1) writeFileSync(join(root, `${n}.ts`), "one\n");
    writeFileSync(join(root, "pkg", "a.ts"), "one\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-qm", "two"], { cwd: root });
    const shapeFrom = (cwd: string) => buildGitMomentum(cwd, "s", "e", new Date().toISOString())?.repoShape;
    const shape = { monorepo: true, sizeBand: "s", ageBand: "new" };
    expect(shapeFrom(root)).toEqual(shape);
    expect(shapeFrom(join(root, "pkg"))).toEqual(shape);
    expect(shapeFrom(join(root, ".git"))).toBeUndefined();
  });
});

describe("uncommitted work seen from a folder inside the repository", () => {
  it("is that of the whole repository, with every path from its top", () => {
    const root = repo();
    for (const folder of ["pkg/gen", "other"]) mkdirSync(join(root, folder), { recursive: true });
    for (const name of ["pkg/a.ts", "pkg/gen/a.ts"]) writeFileSync(join(root, name), "one\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-qm", "two"], { cwd: root });
    for (const name of ["pkg/a.ts", "pkg/gen/a.ts"]) writeFileSync(join(root, name), "one\ntwo\n");
    for (const name of ["pkg/new.ts", "pkg/gen/new.ts", "other/new.ts"]) writeFileSync(join(root, name), "one\n");
    const counts = { filesTouched: 3, linesAdded: 1, linesDeleted: 0, generatedLinesExcluded: 1 };
    for (const relative of ["false", "true"]) {
      execFileSync("git", ["config", "diff.relative", relative], { cwd: root });
      expect(uncommittedCounts(root, ["pkg/gen/"])).toEqual(counts);
      expect(uncommittedCounts(join(root, "pkg"), ["pkg/gen/"])).toEqual(counts);
    }
  });

  it("is no answer in the folder git keeps its own files in", () => {
    expect(uncommittedCounts(join(repo(), ".git"), [])).toBeNull();
  });
});

/**
 * An entry of PATH that is not absolute (".", "bin", or an empty one) means a folder of
 * wherever the program starts, and git starts in the repository it is asked about.
 */
describe("a program of the repository under git's own name", () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
  });

  const READERS: ReadonlyArray<readonly [string, (root: string) => unknown]> = [
    ["git/runner.ts git", (root) => currentBranch(root)],
    ["git/runner.ts, by its exit status", (root) => gitContext(root)],
    ["integrity/diff-hygiene.ts", (root) => inspectGitDiffHygiene(root)],
    ["sdk/seorak-ingest.ts", (root) => saltedRepoId(root, { salt: "s".repeat(64) })],
  ];
  for (const [entry, folder] of [[".", "."], ["bin", "bin"], ["", "."]] as const) {
    for (const [reader, read] of READERS) {
      it(`is not run by ${reader} for the PATH entry ${JSON.stringify(entry)}`, () => {
        const root = repo();
        writeFileSync(join(root, "a.ts"), "one\n");
        execFileSync("git", ["add", "a.ts"], { cwd: root });
        const answer = read(root);
        const marker = join(root, "ran");
        mkdirSync(join(root, folder), { recursive: true });
        writeFileSync(join(root, folder, "git"), `#!/bin/sh\n: > '${marker}'\n`);
        chmodSync(join(root, folder, "git"), 0o755);
        process.env.PATH = [entry, savedPath].join(delimiter);
        const hardened = read(root);
        expect(existsSync(marker)).toBe(false);
        expect(hardened).toEqual(answer);
      });
    }
  }

  it("is not run when PATH has no other entry", () => {
    const root = repo();
    const marker = join(root, "ran");
    writeFileSync(join(root, "git"), `#!/bin/sh\n: > '${marker}'\n`);
    chmodSync(join(root, "git"), 0o755);
    process.env.PATH = ".";
    for (const [, read] of READERS) read(root);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("a program of the repository under the name of a system tool", () => {
  const TOOLS: ReadonlyArray<readonly [string, () => unknown]> = [
    ["ps", () => resolveHookHostAgentPid({ ppid: process.pid })],
    ["ps", () => runCapacityPs()],
    ["sysctl", () => readMachineHardwareProfile({ platform: () => "darwin" })],
    ["vm_stat", () => sampleMachineMemory({ platform: () => "darwin" })],
  ];
  for (const [index, [tool, read]] of TOOLS.entries()) {
    it(`is not run in the folder a hook starts in: ${tool}, reader ${index + 1}`, () => {
      const root = mkdtempSync(join(tmpdir(), "seorak-tool-path-"));
      scratch.push(root);
      const marker = join(root, "ran");
      writeFileSync(join(root, tool), `#!/bin/sh\n: > '${marker}'\n`);
      chmodSync(join(root, tool), 0o755);
      const savedPath = process.env.PATH;
      const savedFolder = process.cwd();
      process.env.PATH = [".", savedPath].join(delimiter);
      process.chdir(root);
      try {
        read();
      } finally {
        process.chdir(savedFolder);
        process.env.PATH = savedPath;
      }
      expect(existsSync(marker)).toBe(false);
    });
  }
});
