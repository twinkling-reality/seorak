/*
 * The reads of a work tree's content (src/git/work-tree.ts): the same numbers with a git
 * that has no `--attr-source` (Apple ships 2.39.5), nothing a repository configures ever
 * runs, and no answer is never a zero.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EndsOfTick, type PassiveEnd, repoAtEnd } from "../src/adapters/passive.ts";
import { buildGitMomentum, captureMomentum, captureSessionDelta, commitsSince, finishSteps, gitContext, gitContextIfAnswered, headSha, readGitContext, readSessionStartGit, seedLastCommitAt, uncommittedCounts, writeSessionStartGit } from "../src/git.ts";
import { inspectGitDiffHygiene, readGitDiffHygiene } from "../src/integrity/diff-hygiene.ts";

/** Lets one test say that an open file is smaller than it is, and see how much of it is read. */
const reads = vi.hoisted(() => ({ reportedSize: null as number | null, bytes: 0 }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    fstatSync: (descriptor: number) => {
      const stat = real.fstatSync(descriptor);
      if (reads.reportedSize !== null) stat.size = reads.reportedSize;
      return stat;
    },
    readSync: (...args: Parameters<typeof real.readSync>) => {
      const read = real.readSync(...args);
      reads.bytes += read;
      return read;
    },
  };
});

const base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-work-tree-")));
/** The machine's git without its system configuration: `git lfs install --system` writes filters there. */
const realGit = join(base, "git");
writeFileSync(realGit, `#!/bin/sh\nGIT_CONFIG_NOSYSTEM=1 exec ${JSON.stringify(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim())} "$@"\n`);
chmodSync(realGit, 0o755);
process.env.PATH = `${base}${delimiter}${process.env.PATH}`;
const saved = { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, SEORAK_DIR: process.env.SEORAK_DIR, GIT_COMMITTER_DATE: undefined };
let count = 0;
let home = "";
let marker = "";

beforeEach(() => {
  count += 1;
  home = join(base, `home-${count}`);
  marker = join(base, `RAN-${count}`);
  mkdirSync(home);
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  process.env.SEORAK_DIR = join(home, "seorak");
});
afterEach(() => {
  reads.reportedSize = null;
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function run(cwd: string, ...args: string[]): string {
  return execFileSync(realGit, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function repository(files: Record<string, string>, format = "sha1"): string {
  const root = join(base, `repo-${count}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(root);
  run(root, "init", "-q", "-b", "main", `--object-format=${format}`);
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  run(root, "add", "-A");
  run(root, "commit", "-q", "-m", "one");
  return root;
}

/** A `git` in front of the PATH whose shell `body` sees every call first. */
function gitInFront(body: string): void {
  const bin = join(base, `bin-${count}`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${body}\nexec ${JSON.stringify(realGit)} "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}${delimiter}${saved.PATH}`;
}

/** Refuses `--attr-source` as git 2.39.5 does. */
const OLD_GIT = 'for a in "$@"; do case "$a" in --attr-source*) echo "unknown option: $a" >&2; exit 129;; esac; done';

/** Rewrites `path` with the same bytes and a time git has not seen, so git must read the file to judge it. */
function touch(path: string): void {
  writeFileSync(path, readFileSync(path));
  const ahead = new Date(Date.now() + 86_400_000);
  utimesSync(path, ahead, ahead);
}

function script(name: string, body: string): string {
  const path = join(base, `${name}-${count}`);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** The diff as a hook reads it and as the daemon does, which must say the same. */
async function inspectBothWays(root: string) {
  const facts = inspectGitDiffHygiene(root);
  expect(await readGitDiffHygiene(root, new Date().toISOString(), false)).toEqual(facts);
  return facts;
}

const counts = (filesTouched: number, linesAdded: number, linesDeleted: number) => ({ filesTouched, linesAdded, linesDeleted, generatedLinesExcluded: 0 });

/** The delta that a passive tailer infers at the end of a session. */
const passiveDelta = (cwd: string, end: PassiveEnd) => finishSteps(repoAtEnd(cwd, end.sessionId, end, new EndsOfTick()))?.delta;

describe("a git without --attr-source", () => {
  it("answers the same uncommitted work as a new one", async () => {
    const root = repository({ "a.ts": "one\n" });
    writeFileSync(join(root, "a.ts"), "one\ntwo\nthree\n");
    writeFileSync(join(root, "new.ts"), "x\n");
    gitInFront(OLD_GIT);
    expect(gitContext(root)).toBe("dirty-at-start");
    expect(uncommittedCounts(root, [])).toEqual(counts(2, 2, 0));
    writeSessionStartGit("s1", root);
    expect(captureSessionDelta(root, readSessionStartGit("s1"))).toMatchObject({ gitContext: "dirty-at-start", filesTouchedUncommitted: 2, linesAddedUncommitted: 2, commitsLanded: 0 });
    expect((await inspectBothWays(root)).diffInspected).toBe(true);
  });
});

describe("no answer is not zero", () => {
  /** What fails, and the arguments a call that fails holds. */
  const FAILURES: ReadonlyArray<readonly [string, string]> = [
    ["the diff", '*" diff "*'],
    ["the list of untracked files", '*" --others "*'],
    ["the configuration", '*" config --list "*'],
    ["the git folder", '*" --git-common-dir "*'],
    ["HEAD", '*" --verify "*'],
  ];
  for (const [what, pattern] of FAILURES) {
    it(`stores no session delta when git cannot answer for ${what}`, () => {
      const root = repository({ "a.ts": "one\n" });
      writeFileSync(join(root, "a.ts"), "two\n");
      writeSessionStartGit("s1", root);
      gitInFront(`case "$*" in ${pattern}) exit 128;; esac`);
      expect(uncommittedCounts(root, [])).toBeNull();
      expect(captureSessionDelta(root, readSessionStartGit("s1"))).toBeNull();
      expect(passiveDelta(root, { sessionId: "s1", eventId: "e1", at: "2026-01-01T00:00:00.000Z", quietSinceMs: Date.parse("2026-01-01T00:00:00.000Z"), open: false })).toBeUndefined();
    });
  }

  it("gives none when git cannot say which files a filter converts, or what a changed one was", async () => {
    const root = repository({ "a.bin": "one\n", ".gitattributes": "*.bin filter=lfs\n" });
    run(root, "config", "filter.lfs.process", "git-lfs filter-process");
    writeFileSync(join(root, "a.bin"), "two\n");
    for (const pattern of ['*" check-attr "*', '*" status "*', '*" cat-file "*']) {
      gitInFront(`case "$*" in ${pattern}) exit 128;; esac`);
      expect(uncommittedCounts(root, [])).toBeNull();
      expect((await inspectBothWays(root)).diffInspected).toBe(!pattern.includes("check-attr"));
      // A change git reported and nobody could judge is one, and nothing is claimed without its report.
      expect(gitContext(root)).toBe(pattern.includes("status") ? "no-remote" : "dirty-at-start");
    }
  });

  it("asks nothing about content of a git that ignores a configuration passed by environment", async () => {
    const root = repository({ "a.ts": "one\n" });
    writeFileSync(join(root, "a.ts"), "two\n");
    // An old git, as only there the reads rest on that configuration.
    const log = join(base, `log-${count}`);
    gitInFront(`${OLD_GIT}\nunset GIT_CONFIG_COUNT\necho "$*" >> ${JSON.stringify(log)}`);
    expect(uncommittedCounts(root, [])).toBeNull();
    expect(gitContext(root)).toBe("no-remote");
    expect((await inspectBothWays(root)).diffInspected).toBe(false);
    expect(readFileSync(log, "utf8")).not.toMatch(/ (?:status|diff) /);
  });

  it("asks nothing about content when a filter's name is no UTF-8", () => {
    const root = repository({ "a.ts": "one\n" });
    const config = join(root, ".git", "config");
    writeFileSync(config, Buffer.concat([readFileSync(config), Buffer.from('[filter "'), Buffer.from([0xe9]), Buffer.from('"]\n\tclean = cat\n')]));
    expect(uncommittedCounts(root, [])).toBeNull();
  });

  it("counts what is staged before the first commit", () => {
    const root = join(base, `unborn-${count}`);
    mkdirSync(root);
    run(root, "init", "-q", "-b", "main");
    expect(uncommittedCounts(root, [])).toEqual(counts(0, 0, 0));
    writeFileSync(join(root, "a.ts"), "one\ntwo\n");
    run(root, "add", "a.ts");
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 2, 0));
  });
});

describe("a claim git did not make", () => {
  it("a file in a merge conflict is changed, also when it is binary", () => {
    const root = repository({ "p.png": "\0one", "a.bin": "one\n" });
    run(root, "checkout", "-q", "-b", "side");
    writeFileSync(join(root, "p.png"), "\0two");
    run(root, "commit", "-q", "-am", "side");
    run(root, "checkout", "-q", "main");
    writeFileSync(join(root, "p.png"), "\0three");
    run(root, "commit", "-q", "-am", "main");
    expect(() => run(root, "merge", "side")).toThrow();
    // Git left our version, so only the index differs.
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 0, 0));
    rmSync(join(root, "p.png"));
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 0, 0));
  });

  it("a branch that cannot be read is not a repository before its first commit", () => {
    for (const broken of ["", "garbage\n"]) {
      const root = repository({ "a.ts": "one\n" });
      writeFileSync(join(root, ".git", "refs", "heads", "main"), broken);
      expect(uncommittedCounts(root, [])).toBeNull();
    }
  });

  it("a binary file written again with the same bytes is not touched", () => {
    const root = repository({ "a b.png": "\0png", "\u00e9.png": "\0png", "c.png": "\0png" });
    for (const name of ["a b.png", "\u00e9.png", "c.png"]) touch(join(root, name));
    expect(uncommittedCounts(root, [])).toEqual(counts(0, 0, 0));
    writeFileSync(join(root, "a b.png"), "\0PNG");
    writeFileSync(join(root, "\u00e9.png"), "\0PNG");
    expect(uncommittedCounts(root, [])).toEqual(counts(2, 0, 0));
    run(root, "mv", "c.png", "d e.png");
    expect(uncommittedCounts(root, [])).toEqual(counts(3, 0, 0));
  });
});

describe("nothing a repository configures runs", () => {
  const NAMES = ["mark", "a.b.c", "two words", 'quo"te', "a=b", "", "back\\slash", "Ünï"];
  const quoted = (name: string): string => name.replace(/[\\"]/g, "\\$&");

  /** Every read of content this module guards. */
  async function readAll(root: string): Promise<void> {
    const path = process.env.PATH;
    for (const git of ["this", "old"]) {
      if (git === "old") gitInFront(OLD_GIT);
      gitContext(root);
      uncommittedCounts(root, []);
      await inspectBothWays(root);
    }
    process.env.PATH = path;
  }
  /** Plain git on the same work tree does run it: the case is live. */
  function plainGitRunsIt(root: string): void {
    try {
      run(root, "status", "--porcelain");
    } catch {
      // A required filter that fails ends git, after it ran.
    }
    expect(existsSync(marker)).toBe(true);
  }

  for (const kind of ["clean", "process"] as const) {
    for (const name of NAMES) {
      it(`a required ${kind} filter named ${JSON.stringify(name)}`, async () => {
        const root = repository({ "a.ts": "one\n", "b.ts": "one\n" });
        const command = script("filter", kind === "clean" ? `touch '${marker}'; cat` : `touch '${marker}'; exit 1`);
        writeFileSync(join(root, ".git", "config"), `${readFileSync(join(root, ".git", "config"), "utf8")}[filter "${quoted(name)}"]\n\t${kind} = ${command}\n\trequired = true\n`);
        // An attribute cannot spell a name with a space, so only the listing is tried there.
        const reachable = !name.includes(" ");
        writeFileSync(join(root, ".gitattributes"), reachable ? `a.ts filter=${name}\n` : "a.ts text\n");
        touch(join(root, "a.ts"));
        writeFileSync(join(root, "b.ts"), "one\ntwo\n");
        await readAll(root);
        expect(existsSync(marker)).toBe(false);
        if (reachable) plainGitRunsIt(root);
      });
    }
  }

  const PLACES: ReadonlyArray<readonly [string, (root: string, section: string) => void]> = [
    ["the user's configuration", (_root, section) => writeFileSync(join(home, ".gitconfig"), section)],
    ["a file the repository's configuration includes", (root, section) => {
      writeFileSync(join(root, "shared.gitconfig"), section);
      run(root, "config", "include.path", "../shared.gitconfig");
    }],
    ["a work tree's own configuration", (root, section) => {
      run(root, "config", "extensions.worktreeConfig", "true");
      writeFileSync(join(root, ".git", "config.worktree"), section);
    }],
  ];
  for (const [place, plant] of PLACES) {
    it(`a filter from ${place}`, async () => {
      const root = repository({ "a.ts": "one\n", ".gitattributes": "* filter=mark\n" });
      plant(root, `[filter "mark"]\n\tclean = ${script("filter", `touch '${marker}'; cat`)}\n`);
      touch(join(root, "a.ts"));
      await readAll(root);
      expect(existsSync(marker)).toBe(false);
      plainGitRunsIt(root);
    });
  }

  it("a filter info/attributes names, in a linked work tree and in a SHA-256 repository", async () => {
    for (const format of ["sha1", "sha256"]) {
      rmSync(marker, { force: true });
      const main = repository({ "a.ts": "one\n", "b.ts": "one\n" }, format);
      const linked = `${main}-linked`;
      run(main, "worktree", "add", "-q", linked);
      run(main, "config", "filter.mark.clean", script("filter", `touch '${marker}'; cat`));
      writeFileSync(join(main, ".git", "info", "attributes"), "a.ts filter=mark\n");
      writeFileSync(join(linked, "b.ts"), "one\ntwo\n");
      // Neither can be hidden from a new git, so none is asked.
      expect(uncommittedCounts(linked, [])).toBeNull();
      touch(join(linked, "a.ts"));
      await readAll(linked);
      expect(existsSync(marker)).toBe(false);
      plainGitRunsIt(linked);
    }
  });

  it("the post-index-change hook, and the index is not written", async () => {
    const root = repository({ "a.ts": "one\n" });
    const hook = join(root, ".git", "hooks", "post-index-change");
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(hook, 0o755);
    touch(join(root, "a.ts"));
    const before = statSync(join(root, ".git", "index"));
    expect(uncommittedCounts(root, [])).toEqual(counts(0, 0, 0));
    await readAll(root);
    expect(existsSync(marker)).toBe(false);
    expect(statSync(join(root, ".git", "index")).ino).toBe(before.ino);
    run(root, "diff", "HEAD");
    expect(existsSync(marker)).toBe(true);
  });

  for (const [what, key] of [["an external diff", "command"], ["a text conversion", "textconv"]] as const) {
    it(`${what} of a driver that also hides the file`, async () => {
      const root = repository({ "a.ts": "one\n", ".gitattributes": "* diff=mark\n" });
      run(root, "config", "diff.mark.binary", "true");
      run(root, "config", `diff.mark.${key}`, script("driver", `touch '${marker}'`));
      writeFileSync(join(root, "a.ts"), "one\ntwo\n");
      await readAll(root);
      expect(uncommittedCounts(root, [])).toEqual(counts(1, 1, 0));
      expect(existsSync(marker)).toBe(false);
      run(root, "diff", "HEAD");
      expect(existsSync(marker)).toBe(true);
    });
  }

  it("not the program that checks a commit's signature", () => {
    const root = repository({ "a.ts": "one\n" });
    const signed = run(root, "cat-file", "commit", "HEAD").replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abcd\n -----END PGP SIGNATURE-----\n\n");
    const id = execFileSync(realGit, ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: root, input: signed, encoding: "utf8" }).trim();
    run(root, "update-ref", "HEAD", id);
    const program = join(base, `gpg-${count}`);
    writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    chmodSync(program, 0o755);
    run(root, "config", "log.showSignature", "true");
    run(root, "config", "gpg.program", program);
    expect(captureMomentum(root, { windowDays: 90, ignoreGlobs: [] })).toMatchObject({ commits: 1 });
    expect(seedLastCommitAt(root, 90, 0, [])).not.toBeNull();
    expect(commitsSince(root, null, "HEAD", [], 90)).toHaveLength(1);
    expect(buildGitMomentum(root, "s", "e", new Date().toISOString())?.repoShape).toBeDefined();
    expect(existsSync(marker)).toBe(false);
    run(root, "log", "-1");
    expect(existsSync(marker)).toBe(true);
  });

  it("a filter of a submodule, read from the repository around it", async () => {
    const inner = repository({ "a.ts": "one\n", ".gitattributes": "* filter=mark\n" });
    const root = repository({ "b.ts": "one\n", "p.png": "\0png" });
    run(root, "submodule", "add", "-q", inner, "sub");
    run(root, "commit", "-q", "-m", "sub");
    run(join(root, "sub"), "config", "filter.mark.clean", script("filter", `touch '${marker}'; cat`));
    touch(join(root, "sub", "a.ts"));
    // A changed picture has git asked for its status too.
    writeFileSync(join(root, "p.png"), "\0PNG");
    await readAll(root);
    expect(existsSync(marker)).toBe(false);
    plainGitRunsIt(root);
  });
});

describe("a name or a setting git treats specially", () => {
  it("a stash that git status mentions is not a change", () => {
    const root = repository({ "a.ts": "one\n" });
    writeFileSync(join(root, "a.ts"), "two\n");
    run(root, "stash");
    run(root, "config", "status.showStash", "true");
    expect(gitContext(root)).toBe("no-remote");
  });

  it("more filters than anybody has are not overridden one by one", () => {
    const root = repository({ "a.ts": "one\n" });
    const config = join(root, ".git", "config");
    const filters = (count: number): string => Array.from({ length: count }, (_, index) => `[filter "f${index}"]\n\tclean = cat\n`).join("");
    const before = readFileSync(config, "utf8");
    writeFileSync(config, before + filters(200));
    expect(uncommittedCounts(root, [])).toEqual(counts(0, 0, 0));
    writeFileSync(config, before + filters(201));
    expect(uncommittedCounts(root, [])).toBeNull();
  });

  it("a filter whose two commands are different tools is judged by the one git prefers", () => {
    const root = repository({ "a.bin": "one\n", ".gitattributes": "*.bin filter=mixed\n" });
    run(root, "config", "filter.mixed.clean", "git-lfs clean -- %f");
    run(root, "config", "filter.mixed.process", "another-tool");
    writeFileSync(join(root, "a.bin"), "two\n");
    expect(uncommittedCounts(root, [])).toBeNull();
  });

  it("an untracked file with a name git quotes is matched by the ignore globs", () => {
    const root = repository({ "a.ts": "one\n" });
    writeFileSync(join(root, "\u00e9.lock"), "x\n");
    writeFileSync(join(root, "a\tb.lock"), "x\n");
    expect(uncommittedCounts(root, ["*.lock"])).toEqual(counts(0, 0, 0));
  });

  it("a renamed file is one file, and matched by its new name", () => {
    const text = "one\ntwo\nthree\nfour\nfive\n";
    const root = repository({ "a.ts": text });
    run(root, "mv", "a.ts", "b.lock");
    writeFileSync(join(root, "b.lock"), `${text}six\n`);
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 1, 0));
    expect(uncommittedCounts(root, ["*.lock"])).toEqual({ ...counts(0, 0, 0), generatedLinesExcluded: 1 });
  });

  it("diff.relative does not hide the work outside the folder a session runs in", () => {
    const root = repository({ "a.ts": "one\n" });
    mkdirSync(join(root, "sub"));
    run(root, "config", "diff.relative", "true");
    writeFileSync(join(root, "a.ts"), "one\ntwo\n");
    expect(uncommittedCounts(join(root, "sub"), [])).toEqual(counts(1, 1, 0));
  });

  it.each(["a new git", "an old git"])("core.worktree in another repository runs no filter of that one and counts none of its files (%s)", (age) => {
    const outer = repository({ "a.txt": "one\n", "b.txt": "one\n" });
    writeFileSync(join(outer, ".git", "info", "attributes"), "* filter=x\n");
    run(outer, "config", "filter.x.clean", script("clean", `echo ran >> '${marker}'; cat`));
    const inner = join(outer, "inner");
    mkdirSync(inner);
    run(inner, "init", "-q");
    run(inner, "config", "core.worktree", outer);
    run(inner, "add", "../a.txt");
    run(inner, "commit", "-q", "-m", "one");
    writeFileSync(join(outer, "a.txt"), "one\ntwo\n");
    rmSync(marker, { force: true });
    if (age === "an old git") gitInFront(OLD_GIT);
    // The change, and b.txt, which this repository does not track.
    expect(uncommittedCounts(inner, [])).toEqual(counts(2, 1, 0));
    expect(captureSessionDelta(inner, null)).toMatchObject({ filesTouchedUncommitted: 2, linesAddedUncommitted: 1 });
    expect(inspectGitDiffHygiene(inner).diffInspected).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("core.bigFileThreshold does not make a text file binary", () => {
    const cwd = repository({ "a.test.ts": "it('a', () => {});\n" });
    run(cwd, "config", "core.bigFileThreshold", "1");
    writeFileSync(join(cwd, "a.test.ts"), "it.skip('a', () => {});\n");
    expect(uncommittedCounts(cwd, [])).toEqual(counts(1, 1, 1));
    expect(inspectGitDiffHygiene(cwd).skipsAdded).toBe(1);
  });

  it("the user's own attributes file still converts line endings", () => {
    const root = repository({ "a.txt": "one\ntwo\n" });
    writeFileSync(join(home, "attributes"), "*.txt text eol=crlf\n");
    writeFileSync(join(home, ".gitconfig"), `[core]\n\tattributesFile = ${join(home, "attributes")}\n`);
    writeFileSync(join(root, "a.txt"), "one\r\ntwo\r\n");
    gitInFront(OLD_GIT);
    expect(uncommittedCounts(root, [])).toEqual(counts(0, 0, 0));
  });

  // A Mac's disk takes no such name.
  it.skipIf(process.platform === "darwin")("two names that are no UTF-8 are two files", () => {
    const root = repository({ "b": "one\n" });
    for (const name of [Buffer.from([0xff]), Buffer.from([0xfe])]) {
      writeFileSync(Buffer.concat([Buffer.from(`${root}/`), name]), "x\n");
    }
    expect(uncommittedCounts(root, [])).toEqual(counts(2, 0, 0));
  });

  it("a blank at an end of a name is kept", () => {
    const root = repository({ "b": "one\n" });
    for (const name of [" ", "\nb"]) writeFileSync(`${root}/${name}`, "x\n");
    writeFileSync(join(root, "b"), "two\n");
    expect(uncommittedCounts(root, [])).toEqual(counts(3, 1, 1));
  });
});

describe("the daemon's reading of the diff", () => {
  /** A diff that needs every question there is: filters, and a text file that is hidden. */
  function hiddenChange(): string {
    const root = repository({ "a.test.ts": "it('a', () => {});\n", ".gitattributes": "*.ts -diff\n*.bin filter=lfs\n" });
    run(root, "config", "filter.lfs.process", "git-lfs filter-process");
    writeFileSync(join(root, "a.test.ts"), "it.skip('a', () => {});\n");
    return root;
  }

  it("never holds the event loop while git is asked", async () => {
    const root = hiddenChange();
    const log = join(base, `log-${count}`);
    gitInFront(`echo x >> ${JSON.stringify(log)}\nsleep 0.45\n${OLD_GIT}`);
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 10);
    expect(await readGitDiffHygiene(root, new Date().toISOString(), true)).toMatchObject({ diffInspected: true, skipsAdded: 1 });
    clearInterval(beat);
    expect(readFileSync(log, "utf8").split("\n").length - 1).toBeGreaterThanOrEqual(7);
    expect(longest).toBeLessThan(400);
  });

  it("ends after 6 s in all, however many questions are left", async () => {
    const root = hiddenChange();
    gitInFront(`sleep 1.4\n${OLD_GIT}`);
    const startedAt = performance.now();
    expect((await readGitDiffHygiene(root, new Date().toISOString(), true)).diffInspected).toBe(false);
    expect(performance.now() - startedAt).toBeGreaterThan(5_900);
    expect(performance.now() - startedAt).toBeLessThan(9_000);
  });
});

describe("an attribute that hides a text file from the diff hides nothing here", () => {
  const TESTS = "it('a', () => {});\nit('b', () => {});\n";
  const SKIPPED = "it.skip('a', () => {});\n// @ts-ignore\n";
  const HIDDEN = { testCasesDeleted: 1, skipsAdded: 1, suppressionsAdded: 1 };

  for (const attribute of ["-diff", "binary", "diff=opaque"]) {
    it(`${attribute}, written by the session itself`, async () => {
      const root = repository({ "a.test.ts": TESTS, "p.png": "\0png" });
      run(root, "config", "diff.opaque.binary", "true");
      const plain = await inspectAfter(root);
      writeFileSync(join(root, ".gitattributes"), `* ${attribute}\n`);
      writeFileSync(join(root, "p.png"), "\0PNG\nmore\n");
      const native = await inspectBothWays(root);
      gitInFront(OLD_GIT);
      expect([native, (await inspectBothWays(root))]).toEqual([plain, plain]);
      expect(plain).toMatchObject({ diffInspected: true, skipsAdded: HIDDEN.skipsAdded, suppressionsAdded: HIDDEN.suppressionsAdded });
      // The picture is a changed file without lines, and .gitattributes is untracked.
      expect(uncommittedCounts(root, [])).toEqual(counts(3, 2, 2));
    });
  }
  it("diff.default.binary, which git asks where no attribute is set", async () => {
    const root = repository({ "a.test.ts": TESTS, "p.png": "\0png", "gone.png": "\0png" });
    const plain = await inspectAfter(root);
    run(root, "config", "diff.default.binary", "true");
    writeFileSync(join(root, "p.png"), "\0PNG\nmore\n");
    rmSync(join(root, "gone.png"));
    expect(await inspectBothWays(root)).toEqual(plain);
    expect(uncommittedCounts(root, [])).toEqual(counts(3, 2, 2));
  });

  it("the name that a renamed file had", async () => {
    const more = "// more\n".repeat(20);
    const root = repository({ "a.test.ts": `${TESTS}${more}`, ".gitattributes": "a.test.ts -diff\n" });
    run(root, "mv", "a.test.ts", "b.test.ts");
    writeFileSync(join(root, "b.test.ts"), `${SKIPPED}${more}`);
    const native = await inspectBothWays(root);
    gitInFront(OLD_GIT);
    expect([native, await inspectBothWays(root)]).toEqual([native, native]);
    expect(native).toMatchObject({ diffInspected: true, skipsAdded: 1 });
  });

  it("a NUL behind the first 8000 bytes, where git does not look for one", async () => {
    const more = "// more\n".repeat(1300);
    const root = repository({ "a.test.ts": `${TESTS}${more}`, ".gitattributes": "a.test.ts -diff\n" });
    writeFileSync(join(root, "a.test.ts"), `${SKIPPED}${more}// \0\n`);
    const native = await inspectBothWays(root);
    gitInFront(OLD_GIT);
    expect([native, await inspectBothWays(root)]).toEqual([native, native]);
    expect(native).toMatchObject({ diffInspected: true, skipsAdded: 1 });
  });

  async function inspectAfter(root: string) {
    writeFileSync(join(root, "a.test.ts"), SKIPPED);
    return await inspectBothWays(root);
  }

  describe("a filter of Git LFS on a file that is stored as it is", () => {
    const LFS = "* filter=lfs diff=lfs merge=lfs -text";
    const POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 40\n`;
    function repositoryWithLfs(files: Record<string, string>): string {
      const root = repository(files);
      run(root, "config", "filter.lfs.process", "git-lfs filter-process");
      return root;
    }
    const pointerTo = (text: string) =>
      `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(text).digest("hex")}\nsize ${text.length}\n`;
    const NO_FILTER = ["-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"];
    /** Runs git with a filter that stores the pointer to `path`: its text on the disk is no change then. */
    function runWithLfs(root: string, path: string, ...args: string[]): void {
      const pointer = script("pointer", `cat >/dev/null; printf '${pointerTo(readFileSync(join(root, path), "utf8"))}'`);
      run(root, "config", "--unset", "filter.lfs.process");
      run(root, "-c", `filter.lfs.clean=${pointer}`, ...args);
      run(root, "config", "filter.lfs.process", "git-lfs filter-process");
    }
    /** Commits `path` with a skip as LFS stores it, and gives it another name. */
    function renameStored(root: string, path: string): void {
      writeFileSync(join(root, path), SKIPPED);
      // Git reads what was written in the second of its index once more.
      utimesSync(join(root, path), 1_000_000_000, 1_000_000_000);
      runWithLfs(root, path, "add", path);
      run(root, "commit", "-qm", "two");
      runWithLfs(root, path, "mv", path, path.replace(".test", "-new.test"));
    }

    for (const attributes of [LFS, `${LFS} -diff`]) {
      it(`${attributes}, written by the session itself`, async () => {
        const root = repositoryWithLfs({ "a.test.ts": TESTS, "p.png": "\0png" });
        const plain = await inspectAfter(root);
        writeFileSync(join(root, ".gitattributes"), `${attributes}\n`);
        writeFileSync(join(root, "p.png"), "\0PNG\nmore\n");
        expect(await inspectBothWays(root)).toEqual(plain);
        expect(plain).toMatchObject({ diffInspected: true, skipsAdded: 1 });
      });

      it(`${attributes}, and a new test file`, async () => {
        const root = repositoryWithLfs({ ".gitattributes": `${attributes}\n` });
        writeFileSync(join(root, "a.test.ts"), SKIPPED);
        run(root, "add", "-N", "a.test.ts");
        expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, skipsAdded: 1 });
      });

      it(`${attributes}, but a pointer on one side is no text to compare`, async () => {
        const root = repositoryWithLfs({ "a.test.ts": POINTER, "b.test.ts": TESTS, "c.test.ts": POINTER, ".gitattributes": `${attributes}\n` });
        writeFileSync(join(root, "a.test.ts"), SKIPPED);
        writeFileSync(join(root, "b.test.ts"), POINTER);
        writeFileSync(join(root, "c.test.ts"), POINTER.replace("size 40", "size 41"));
        expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, testCasesDeleted: 0, skipsAdded: 0, suppressionsAdded: 0 });
      });
    }

    describe.each(["", OLD_GIT])("large content of LFS costs the other files nothing: %s", (body) => {
      const BIG = "1,2,3,4,5\n".repeat(300_000);
      /** `d.csv` is stored as a pointer and lies on the disk as `text`, as new as git's index. */
      function withBigFile(files: Record<string, string> = {}, text = BIG): string {
        const root = repositoryWithLfs({ "a.test.ts": TESTS, "b.ts": "0\n", "d.csv": pointerTo(BIG), ".gitattributes": "*.csv filter=lfs diff=lfs merge=lfs -text\nlfs/** filter=lfs\n", ...files });
        writeFileSync(join(root, "d.csv"), text);
        gitInFront(body);
        return root;
      }
      const READ = { diffInspected: true, testFilesDeleted: 0, testCasesDeleted: 0, skipsAdded: 0 };
      /** The diff of a run that did this, as a hook reads it and as the daemon does. */
      async function inspectRun(root: string, act: (root: string) => void) {
        const start = run(root, "rev-parse", "HEAD").trim();
        process.env.GIT_COMMITTER_DATE = "2040-01-01T00:00:00Z"; // HEAD's log holds whole seconds
        act(root);
        const facts = inspectGitDiffHygiene(root, { baseSha: start });
        expect(await readGitDiffHygiene(root, new Date().toISOString(), false)).toEqual(facts);
        return facts;
      }

      it("nobody touched it", async () => {
        const root = withBigFile();
        expect(await inspectBothWays(root)).toMatchObject(READ);
        writeFileSync(join(root, "b.ts"), "1\n");
        expect(await inspectBothWays(root)).toMatchObject(READ);
        writeFileSync(join(root, "a.test.ts"), SKIPPED);
        expect(await inspectBothWays(root)).toMatchObject({ ...READ, testCasesDeleted: 2, skipsAdded: 1, suppressionsAdded: 1 });
      });

      it("the run changed it, and edits are looked for", () => {
        const root = withBigFile({}, `${BIG}9\n`);
        expect(inspectGitDiffHygiene(root, { edited: true })).toMatchObject(READ);
      });

      it("the run staged a new one and committed a skip", async () => {
        const root = withBigFile();
        const start = run(root, "rev-parse", "HEAD").trim();
        writeFileSync(join(root, "e.csv"), pointerTo(`${BIG}8\n`));
        writeFileSync(join(root, "a.test.ts"), SKIPPED);
        run(root, "add", "e.csv", "a.test.ts");
        run(root, "commit", "-qm", "two");
        writeFileSync(join(root, "e.csv"), `${BIG}8\n`);
        expect(inspectGitDiffHygiene(root, { baseSha: start })).toMatchObject({ ...READ, testCasesDeleted: 2, skipsAdded: 1 });
      });

      it("a small test file under LFS and a deleted test are read as without the large one", async () => {
        const root = withBigFile({ "gone.test.ts": TESTS });
        rmSync(join(root, "gone.test.ts"));
        expect(await inspectBothWays(root)).toMatchObject({ ...READ, testFilesDeleted: 1, testCasesDeleted: 2 });
        writeFileSync(join(root, "gone.test.ts"), TESTS);
        mkdirSync(join(root, "lfs"));
        writeFileSync(join(root, "lfs", "new.test.ts"), SKIPPED);
        run(root, "add", "-N", "lfs/new.test.ts");
        expect(await inspectBothWays(root)).toMatchObject({ ...READ, skipsAdded: 1 });
      });

      it("a large new test file under LFS is not passed over", async () => {
        const root = withBigFile();
        mkdirSync(join(root, "lfs"));
        writeFileSync(join(root, "lfs", "new.test.ts"), pointerTo(BIG));
        run(root, "add", "lfs/new.test.ts");
        writeFileSync(join(root, "lfs", "new.test.ts"), `${SKIPPED}${BIG}`);
        expect((await inspectBothWays(root)).diffInspected).toBe(false);
      });

      const LONG = `${TESTS}${"// more\n".repeat(99)}`;
      const inLfs = "*.csv filter=lfs\nz.test.ts filter=lfs\nlfs/** filter=lfs\n";
      const act: Record<string, (root: string) => void> = {
        "is a link now, and staged": (root) => {
          rmSync(join(root, "x.test.ts"));
          symlinkSync("b.ts", join(root, "x.test.ts"));
          run(root, "add", "x.test.ts");
        },
        "of LFS is a link now": (root) => {
          rmSync(join(root, "z.test.ts"));
          symlinkSync("b.ts", join(root, "z.test.ts"));
        },
        "was moved, and git only knows of the new name": (root) => {
          renameSync(join(root, "x.test.ts"), join(root, "y.test.ts"));
          writeFileSync(join(root, "y.test.ts"), LONG.slice(LONG.indexOf("\n") + 1));
          run(root, "add", "-N", "y.test.ts");
        },
        "was moved, and only the new name is staged": (root) => {
          renameSync(join(root, "x.test.ts"), join(root, "y.test.ts"));
          run(root, "add", "y.test.ts");
        },
        "was copied and committed, for a user who told git to show copies": (root) => {
          run(root, "config", "diff.renames", "copies");
          writeFileSync(join(root, "y.test.ts"), LONG);
          run(root, "add", "y.test.ts");
          writeFileSync(join(root, "x.test.ts"), `${LONG}// one\n`);
        },
        "holds a NUL behind the part that git looks at": (root) => {
          writeFileSync(join(root, "x.test.ts"), `${LONG}${"// more\n".repeat(2000)}// \0\n${SKIPPED}`);
        },
        "was staged and taken back on the disk, so that git has no answer": (root) => {
          writeFileSync(join(root, "x.test.ts"), `${LONG}// one\n`);
          run(root, "add", "x.test.ts");
          writeFileSync(join(root, "x.test.ts"), LONG);
        },
      };
      const PICTURE = `\x89PNG\0${"7".repeat(5_000)}`;
      it.each(["is there no more", "is staged without that line"])("a committed skip is read when the line that hid its file from git %s", async (where) => {
        const root = withBigFile({ "x.test.ts": LONG, ".gitattributes": `${inLfs}x.test.ts -diff\n` });
        const start = run(root, "rev-parse", "HEAD").trim();
        if (where === "is there no more") writeFileSync(join(root, ".git", ".gitattributes"), "x.test.ts -diff\n");
        writeFileSync(join(root, "x.test.ts"), `${LONG}${SKIPPED}`);
        writeFileSync(join(root, "p.png"), PICTURE);
        run(root, "add", "x.test.ts", "p.png");
        run(root, "commit", "-qm", "two");
        writeFileSync(join(root, ".gitattributes"), inLfs);
        expect(inspectGitDiffHygiene(root, { baseSha: start })).toMatchObject({ ...READ, skipsAdded: 1 });
      });

      it("a file that the run put under LFS and that is in conflict is not read", () => {
        const root = withBigFile({ "x.test.ts": LONG });
        const start = run(root, "rev-parse", "HEAD").trim();
        const put = (text: string) => {
          writeFileSync(join(root, "x.test.ts"), pointerTo(text));
          run(root, "commit", "-qam", "stored");
        };
        // The large file is no change of anybody.
        run(root, "update-index", "--assume-unchanged", "d.csv");
        writeFileSync(join(root, ".gitattributes"), `${inLfs}x.test.ts filter=lfs\n`);
        put("1\n");
        run(root, "checkout", "-qb", "other");
        put("2\n");
        run(root, "checkout", "-q", "-");
        put("3\n");
        try {
          run(root, "merge", "-q", "other");
        } catch {
          // The conflict that is wanted.
        }
        run(root, "update-index", "--no-assume-unchanged", "d.csv");
        writeFileSync(join(root, "x.test.ts"), `${LONG}${SKIPPED}`);
        expect(inspectGitDiffHygiene(root, { baseSha: start }).diffInspected).toBe(false);
      });

      const honest: Record<string, (root: string) => void> = {
        "a new picture": (root) => writeFileSync(join(root, "lfs", "new.png"), PICTURE),
        "a new picture and a helper that is gone": (root) => {
          writeFileSync(join(root, "lfs", "new.png"), PICTURE);
          rmSync(join(root, "b.ts"));
        },
        "a new source and a file of LFS that is gone": (root) => {
          writeFileSync(join(root, "c.ts"), "1\n");
          rmSync(join(root, "lfs", "old.txt"));
        },
        "a new large file and a helper that is gone, for a user who told git to pair none": (root) => {
          run(root, "config", "diff.renames", "false");
          writeFileSync(join(root, "e.csv"), `${BIG}8\n`);
          rmSync(join(root, "b.ts"));
        },
      };
      it.each(Object.keys(honest))("a run that committed %s is read", async (what) => {
        const root = withBigFile({ ".gitattributes": inLfs });
        mkdirSync(join(root, "lfs"));
        writeFileSync(join(root, "lfs", "old.txt"), pointerTo("old\n"));
        run(root, "add", "lfs");
        run(root, "commit", "-qm", "old");
        const start = run(root, "rev-parse", "HEAD").trim();
        honest[what]!(root);
        for (const name of ["lfs/new.png", "e.csv"]) {
          if (!existsSync(join(root, name))) continue;
          const content = readFileSync(join(root, name));
          writeFileSync(join(root, name), pointerTo(content.toString("latin1")));
          run(root, "add", name);
          writeFileSync(join(root, name), content);
        }
        // Not `add -u`: for the picture it asks git-lfs, and without one git stores the picture itself.
        for (const name of ["b.ts", "lfs/old.txt"]) {
          if (!existsSync(join(root, name))) run(root, "rm", "-q", "--cached", name);
        }
        if (existsSync(join(root, "c.ts"))) run(root, "add", "c.ts");
        run(root, "commit", "-qm", "two");
        expect(inspectGitDiffHygiene(root, { baseSha: start })).toMatchObject(READ);
      });

      const read: Record<string, [act: (root: string) => void, facts?: object]> = {
        "was moved into LFS and committed": [(root) => {
          mkdirSync(join(root, "lfs"));
          run(root, ...NO_FILTER, "mv", "x.test.ts", "lfs/x.test.ts");
          run(root, "commit", "-qm", "moved");
        }],
        "was moved and committed, and edited since": [(root) => {
          run(root, "mv", "x.test.ts", "y.test.ts");
          run(root, "commit", "-qm", "moved");
          writeFileSync(join(root, "y.test.ts"), `${LONG}// one\n`);
        }],
        "has another name, and a skip that is not staged": [(root) => {
          run(root, "mv", "x.test.ts", "y.test.ts");
          writeFileSync(join(root, "y.test.ts"), `${LONG}it.skip('c', () => {});\n`);
        }, { skipsAdded: 1 }],
        "is gone beside a small new file of LFS": [(root) => {
          writeFileSync(join(root, "new.csv"), "1,2\n");
          runWithLfs(root, "new.csv", "add", "new.csv");
          run(root, "rm", "-q", "x.test.ts");
        }, { testFilesDeleted: 1, testCasesDeleted: 2 }],
        "has another name beside a small new file of LFS": [(root) => {
          writeFileSync(join(root, "new.csv"), "1,2\n");
          runWithLfs(root, "new.csv", "add", "new.csv");
          run(root, "mv", "x.test.ts", "y.test.ts");
        }],
      };
      it.each(Object.entries(read))("a test that %s is read", async (_what, [act, facts]) => {
        const root = withBigFile({ "x.test.ts": LONG, ".gitattributes": inLfs });
        expect(await inspectRun(root, act)).toMatchObject({ ...READ, ...facts });
      });

      it("a test under LFS that only got another name has no new lines", async () => {
        const root = withBigFile({ ".gitattributes": inLfs });
        mkdirSync(join(root, "lfs"));
        renameStored(root, "lfs/x.test.ts");
        expect(await inspectBothWays(root)).toMatchObject({ ...READ, suppressionsAdded: 0 });
      });

      it("a large new picture beside LFS is read", () => {
        const root = withBigFile();
        const start = run(root, "rev-parse", "HEAD").trim();
        writeFileSync(join(root, "p.png"), PICTURE.repeat(500));
        run(root, "add", "p.png");
        run(root, "commit", "-qm", "two");
        expect(inspectGitDiffHygiene(root, { baseSha: start })).toMatchObject(READ);
      });

      it.each(Object.keys(act))("a test that %s is not read, as the parts do not show what the whole diff does", async (what) => {
        const root = withBigFile({ "x.test.ts": LONG, "z.test.ts": pointerTo("1\n"), ".gitattributes": inLfs });
        expect((await inspectRun(root, act[what]!)).diffInspected).toBe(false);
      });

      it("the other files have the room of one whole diff together", async () => {
        const some = "x".repeat(99) + "\n";
        const files = Object.fromEntries(Array.from({ length: 10 }, (_, at) => [`${at}.txt`, "0\n"]));
        const root = withBigFile(files);
        for (const name of Object.keys(files)) writeFileSync(join(root, name), some.repeat(1_900));
        expect((await inspectBothWays(root)).diffInspected).toBe(true);
        for (const name of Object.keys(files)) writeFileSync(join(root, name), some.repeat(2_200));
        expect((await inspectBothWays(root)).diffInspected).toBe(false);
        run(root, "add", ".");
        run(root, "reset", "-q", "HEAD", "d.csv", "0.txt", "1.txt", "2.txt");
        expect((await inspectBothWays(root)).diffInspected).toBe(false);
      });
    });

    it("a file of LFS that only got another name has no new lines", async () => {
      const root = repositoryWithLfs({ ".gitattributes": `${LFS}\n` });
      renameStored(root, "a.test.ts");
      for (const body of ["", OLD_GIT]) {
        gitInFront(body);
        expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, skipsAdded: 0, suppressionsAdded: 0 });
      }
    });

    it("a file taken out of LFS as it is has no change, and one changed on the way is read", async () => {
      const digest = createHash("sha256").update(SKIPPED).digest("hex");
      const stored = `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${SKIPPED.length}\n`;
      const root = repositoryWithLfs({ "a.test.ts": stored });
      writeFileSync(join(root, "a.test.ts"), SKIPPED);
      expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, skipsAdded: 0, suppressionsAdded: 0 });
      writeFileSync(join(root, "a.test.ts"), `${SKIPPED}${SKIPPED}`);
      expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, skipsAdded: 2 });
    });

    it("pointer lines that are not the whole file hide nothing beside them", async () => {
      const notes = (text: string) => `/* Notes\n${text}/* tail */\n${TESTS}`;
      const root = repositoryWithLfs({ "a.test.ts": notes(`*/\n${TESTS}`), "b.test.ts": `${TESTS}${TESTS}`, ".gitattributes": `${LFS}\n` });
      writeFileSync(join(root, "a.test.ts"), notes(POINTER));
      writeFileSync(join(root, "b.test.ts"), `${POINTER}${TESTS}`);
      expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, testCasesDeleted: 4 });
      writeFileSync(join(root, "a.test.ts"), POINTER);
      writeFileSync(join(root, "b.test.ts"), POINTER.trimEnd());
      expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, testCasesDeleted: 0 });
    });

    it("a file moved into LFS as it is stored hides nothing, and a changed test in the move is read", async () => {
      const root = repositoryWithLfs({ "a.test.ts": `${TESTS}${"// more\n".repeat(9)}`, "notes.txt": "one\ntwo\n", ".gitattributes": "lfs/** filter=lfs diff=lfs merge=lfs -text\n" });
      mkdirSync(join(root, "lfs"));
      run(root, "mv", "notes.txt", "lfs/notes.txt");
      expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, testCasesDeleted: 0, skipsAdded: 0 });
      run(root, "mv", "a.test.ts", "lfs/a.test.ts");
      expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, testFilesDeleted: 0, testCasesDeleted: 0, skipsAdded: 0 });
      writeFileSync(join(root, "lfs", "a.test.ts"), `${SKIPPED}${"// more\n".repeat(9)}`);
      const facts = await inspectBothWays(root);
      expect(facts).toMatchObject({ diffInspected: true, skipsAdded: 1 });
      run(root, "config", "--unset", "filter.lfs.process");
      expect(await inspectBothWays(root)).toEqual(facts);
    });

    it("a test file that only quotes a pointer is read", async () => {
      const quoted = POINTER.replace(/^/gm, "// ");
      const root = repositoryWithLfs({ "a.test.ts": `${POINTER}${TESTS}`, "b.test.ts": `${quoted}${TESTS}`, ".gitattributes": `${LFS}\n` });
      writeFileSync(join(root, "a.test.ts"), `${POINTER}${SKIPPED}`);
      writeFileSync(join(root, "b.test.ts"), `${quoted}${SKIPPED}`);
      expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, skipsAdded: 2 });
    });
  });

  it("a deleted test file still counts as deleted", async () => {
    const root = repository({ "a.test.ts": TESTS, "p.png": "\0png", ".gitattributes": "* -diff\n" });
    rmSync(join(root, "a.test.ts"));
    rmSync(join(root, "p.png"));
    gitInFront(OLD_GIT);
    expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, testFilesDeleted: 1, testCasesDeleted: 2 });
  });

  it("a link replaced by a file counts the lines of both, and not the headers between them", () => {
    const root = repository({ ".gitattributes": "*.txt -diff\n" });
    symlinkSync("somewhere", join(root, "a.txt"));
    run(root, "add", "-A");
    run(root, "commit", "-q", "-m", "link");
    rmSync(join(root, "a.txt"));
    writeFileSync(join(root, "a.txt"), "1\n2\n3\n");
    gitInFront(OLD_GIT);
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 3, 1));
  });

  it("a file outside the repository is not read through a folder that became a link", () => {
    const root = repository({ ".gitattributes": "*.txt -diff\n" });
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "d", "a.txt"), "1\n2\n");
    run(root, "add", "-A");
    run(root, "commit", "-q", "-m", "folder");
    const outside = join(base, `outside-${count}`);
    mkdirSync(outside);
    writeFileSync(join(outside, "a.txt"), "text\n");
    rmSync(join(root, "d"), { recursive: true });
    symlinkSync(outside, join(root, "d"));
    gitInFront(OLD_GIT);
    // The file is gone and the link is new. As for any deleted file, git's own answer stands.
    expect(uncommittedCounts(root, [])).toEqual(counts(2, 0, 0));
  });

  it("many such files cost a few calls of git, not one each", async () => {
    const names = Array.from({ length: 30 }, (_, index) => `f ${index} é.txt`);
    const root = repository({ ...Object.fromEntries(names.map((name) => [name, "one\n"])), ".gitattributes": "*.txt -diff\n" });
    for (const name of names) writeFileSync(join(root, name), "one\n@@ -1,9 +1,9 @@\n");
    const log = join(base, `log-${count}`);
    gitInFront(`echo "$*" >> ${JSON.stringify(log)}\n${OLD_GIT}`);
    expect(uncommittedCounts(root, [])).toEqual(counts(30, 30, 0));
    expect((await inspectBothWays(root)).diffInspected).toBe(true);
    expect(readFileSync(log, "utf8").split(" --text ").length - 1).toBe(24);
  });

  it("changes far apart are counted without the lines between them, whatever the user has git show", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`);
    const root = repository({ "a.txt": lines.join("\n"), ".gitattributes": "*.txt -diff\n" });
    run(root, "config", "diff.interHunkContext", "50");
    writeFileSync(join(root, "a.txt"), Object.assign([...lines], { 3: "x", 30: "y" }).join("\n"));
    gitInFront(OLD_GIT);
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 2, 2));
  });

  it("a name git could read as a pattern asks about that file alone, and one git puts in quotes has no answer", async () => {
    const root = repository({ ":b.txt": "one\n", "b.txt": "one\n", "c\"d.txt": "one\n", ".gitattributes": "*.txt -diff\n" });
    writeFileSync(join(root, ":b.txt"), "one\ntwo\n");
    gitInFront(OLD_GIT);
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 1, 0));
    writeFileSync(join(root, "c\"d.txt"), "one\ntwo\n");
    expect(uncommittedCounts(root, [])).toBeNull();
    expect((await inspectBothWays(root)).diffInspected).toBe(false);
  });

  it("many such files are read in one call, each as itself", async () => {
    const names = Array.from({ length: 130 }, (_, index) => `f${index}.txt`);
    const root = repository({ ...Object.fromEntries(names.map((name) => [name, "one\n"])), ".gitattributes": "*.txt -diff\n" });
    for (const name of names.slice(1)) writeFileSync(join(root, name), "one\ntwo\n");
    run(root, "mv", names[0]!, "g.txt");
    writeFileSync(join(root, "a.test.ts"), SKIPPED);
    run(root, "add", "-N", "a.test.ts");
    const log = join(base, `one-call-${count}`);
    gitInFront(`${OLD_GIT}\necho "$*" >> ${JSON.stringify(log)}`);
    expect(uncommittedCounts(root, [])).toEqual(counts(131, 129 + SKIPPED.split("\n").length - 1, 0));
    expect(readFileSync(log, "utf8").split(" --text ").length - 1).toBe(1);
    expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, skipsAdded: 1 });
  });

  it("nor does a line that only looks like the header of a filtered file", async () => {
    for (const separator of ["\u2028", "\r"]) {
      const root = repository({ "a.test.ts": TESTS, ".gitattributes": "*.enc filter=lfs\n" });
      run(root, "config", "filter.lfs.process", "git-lfs filter-process");
      writeFileSync(join(root, "a.test.ts"), `${TESTS}//${separator}diff --git a/x.enc b/x.enc\n${SKIPPED}`);
      expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, skipsAdded: 1, suppressionsAdded: 1 });
    }
  });
});

describe("the counts are those of a plain git diff, which may run the filters", () => {
  /** Filters that really convert: what Git LFS stores, and a cipher of one letter. */
  function filters(root: string): void {
    const lfs = join(base, `lfs-${count}`, "git-lfs");
    mkdirSync(join(base, `lfs-${count}`), { recursive: true });
    writeFileSync(lfs, `#!${process.execPath}
const text = require("node:fs").readFileSync(0);
const digest = require("node:crypto").createHash("sha256").update(text).digest("hex");
process.stdout.write(text.length === 0 || /^version https/.test(text) ? text : "version https://git-lfs.github.com/spec/v1\\noid sha256:" + digest + "\\nsize " + text.length + "\\n");
`);
    chmodSync(lfs, 0o755);
    run(root, "config", "filter.lfs.clean", `${lfs} clean -- %f`);
    run(root, "config", "filter.crypt.clean", "tr a-y b-z");
  }
  const TEXT = Array.from({ length: 50 }, (_, line) => `line ${line}\n`).join("");
  const ATTRIBUTES = "*.bin filter=lfs diff=lfs merge=lfs -text\n*.enc filter=crypt\n*.png diff=exif\n";
  const commit = (root: string): void => {
    settled(root);
    run(root, "add", "-A");
    run(root, "commit", "-q", "-m", "two");
  };
  /** After a pause git trusts what the index says about a file, and may read the file in place of what is staged. */
  const settled = (root: string): void => {
    for (const name of ["a.bin", "b.bin", "m.bin", "n.bin", "a.enc", "p.png", "plain.txt"]) {
      if (existsSync(join(root, name))) utimesSync(join(root, name), 1_600_000_000, 1_600_000_000);
    }
  };

  const CASES: ReadonlyArray<readonly [string, (root: string) => void]> = [
    ["an LFS file edited and staged", (root) => {
      writeFileSync(join(root, "m.bin"), `${TEXT}more\n`);
      settled(root);
      run(root, "add", "-A");
    }],
    ["a new LFS file staged", (root) => {
      writeFileSync(join(root, "b.bin"), TEXT);
      settled(root);
      run(root, "add", "-A");
    }],
    ["an LFS file renamed to an earlier name and written again", (root) => {
      run(root, "mv", "m.bin", "a.bin");
      touch(join(root, "a.bin"));
    }],
    ["an LFS file renamed to an earlier name git only knows of", (root) => {
      run(root, "mv", "m.bin", "a.bin");
      run(root, "reset", "-q");
      run(root, "add", "-N", "a.bin");
    }],
    ["an LFS file renamed, with only its new name staged", (root) => {
      renameSync(join(root, "m.bin"), join(root, "b.bin"));
      settled(root);
      run(root, "add", "b.bin");
    }],
    ["two LFS files with one content, both renamed", (root) => {
      writeFileSync(join(root, "n.bin"), TEXT);
      commit(root);
      run(root, "mv", "m.bin", "a.bin");
      run(root, "mv", "n.bin", "z.bin");
      touch(join(root, "a.bin"));
      touch(join(root, "z.bin"));
    }],
    ["a plain file moved into LFS and staged", (root) => {
      run(root, "mv", "plain.txt", "b.bin");
      settled(root);
      run(root, "add", "-A", "--renormalize");
      run(root, "add", "-A");
    }],
    ["a file LFS tracks only now, staged again", (root) => {
      writeFileSync(join(root, ".gitattributes"), `${ATTRIBUTES}plain.txt filter=lfs -text\n`);
      // Not everything: git may convert a file here that is as new as the index.
      run(root, "add", ".gitattributes");
      run(root, "commit", "-qm", "track");
      run(root, "add", "--renormalize", ".");
    }],
    ["a file of another filter edited and staged", (root) => {
      writeFileSync(join(root, "a.enc"), TEXT.replace("line 7", "seven"));
      settled(root);
      run(root, "add", "-A");
    }],
    ["a staged file of a filter beside a file edited after it", (root) => {
      writeFileSync(join(root, "a.enc"), `${TEXT}more\n`);
      settled(root);
      run(root, "add", "-A");
      writeFileSync(join(root, "plain.txt"), "one\n");
    }],
    ["a file of another filter deleted", (root) => rmSync(join(root, "a.enc"))],
    ["an LFS file edited while a new one is staged", (root) => {
      writeFileSync(join(root, "b.bin"), TEXT);
      settled(root);
      run(root, "add", "-A");
      writeFileSync(join(root, "m.bin"), "one\n");
    }],
    ["a picture a diff driver hides, emptied", (root) => writeFileSync(join(root, "p.png"), "")],
    ["a picture a diff driver hides, replaced by text", (root) => writeFileSync(join(root, "p.png"), "text\n")],
  ];
  for (const [what, change] of CASES) {
    it(what, () => {
      const root = repository({ "plain.txt": TEXT });
      filters(root);
      writeFileSync(join(root, ".gitattributes"), ATTRIBUTES);
      writeFileSync(join(root, "m.bin"), TEXT);
      writeFileSync(join(root, "a.enc"), TEXT);
      writeFileSync(join(root, "p.png"), "\0one\n\0two\n");
      commit(root);
      change(root);
      const rows = run(root, "diff", "--numstat", "HEAD").trim().split("\n").map((row) => row.split("\t").map((cell) => Number(cell) || 0));
      const plain = counts(rows.length, rows.reduce((sum, row) => sum + row[0]!, 0), rows.reduce((sum, row) => sum + row[1]!, 0));
      expect(uncommittedCounts(root, [])).toEqual(plain);
      gitInFront(OLD_GIT);
      expect(uncommittedCounts(root, [])).toEqual(plain);
    });
  }

  /** HEAD holds these beside the usual ones; `name` of a rename is staged alone, its old name is only gone. */
  const moved = (files: Record<string, string>, change: (root: string, stageNew: (from: string, to: string) => void) => void): string => {
    const root = repository({ "plain.txt": TEXT });
    filters(root);
    writeFileSync(join(root, ".gitattributes"), ATTRIBUTES);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    commit(root);
    change(root, (from, to) => {
      writeFileSync(join(root, to), readFileSync(join(root, from)));
      rmSync(join(root, from));
      utimesSync(join(root, to), 1_600_000_000, 1_600_000_000);
      run(root, "add", to);
    });
    return root;
  };
  const plainCounts = (root: string) => {
    const rows = run(root, "diff", "--numstat", "HEAD").trim().split("\n").map((row) => row.split("\t").map((cell) => Number(cell) || 0));
    return counts(rows.length, rows.reduce((sum, row) => sum + row[0]!, 0), rows.reduce((sum, row) => sum + row[1]!, 0));
  };
  const onBothGits = (root: string, check: () => void): void => {
    check();
    gitInFront(OLD_GIT);
    check();
  };

  it("LFS files that are gone and new are paired by their pointers alone", () => {
    for (const other of ["other\n", TEXT]) {
      const root = moved({ "a.bin": TEXT, "b.bin": other }, (at, stageNew) => {
        rmSync(join(at, "b.bin"));
        stageNew("a.bin", "c.bin");
      });
      const plain = plainCounts(root);
      expect(plain).toEqual(counts(2, 0, 3));
      onBothGits(root, () => expect(uncommittedCounts(root, [])).toEqual(plain));
      process.env.PATH = saved.PATH;
    }
  });

  it("an empty LFS file is renamed like any other", () => {
    const root = moved({ "a.bin": "" }, (_, stageNew) => stageNew("a.bin", "c.bin"));
    expect(plainCounts(root)).toEqual(counts(1, 0, 0));
    onBothGits(root, () => expect(uncommittedCounts(root, [])).toEqual(counts(1, 0, 0)));
  });

  it("a file of another filter renamed, with only its new name staged, is not two", () => {
    const root = moved({ "a.enc": TEXT }, (at, stageNew) => {
      writeFileSync(join(at, "a.enc"), `${TEXT}more\n`);
      stageNew("a.enc", "c.enc");
    });
    expect(plainCounts(root)).toEqual(counts(1, 1, 0));
    expect([null, 1]).toContain(uncommittedCounts(root, [])?.filesTouched ?? null);
  });

  it("a file renamed into LFS does not take the place of the one it was copied to", () => {
    const root = moved({}, (at) => {
      writeFileSync(join(at, "c.bin"), TEXT);
      writeFileSync(join(at, "c.txt"), `${TEXT}more\n`);
      rmSync(join(at, "plain.txt"));
      settled(at);
      utimesSync(join(at, "c.bin"), 1_600_000_000, 1_600_000_000);
      run(at, "add", "-A");
    });
    const plain = plainCounts(root);
    expect(plain).toEqual(counts(2, 4, 0));
    onBothGits(root, () => expect(uncommittedCounts(root, [])).toEqual(plain));
  });

  it("a file renamed into LFS beside a change nobody staged has the right count or none", () => {
    const root = moved({ "a.bin": "other\n" }, (at) => {
      run(at, "mv", "plain.txt", "c.bin");
      run(at, "add", "--renormalize", "c.bin");
      rmSync(join(at, "a.bin"));
    });
    const plain = plainCounts(root);
    expect(plain).toEqual(counts(3, 3, 53));
    onBothGits(root, () => expect([null, 3]).toContain(uncommittedCounts(root, [])?.filesTouched ?? null));
  });

  it("a file moved from one filter to another beside a change nobody staged has the right count or none", () => {
    // Digits, which the cipher leaves as they are, so git sees one content under both names.
    const root = moved({ "a.enc": TEXT.replace(/[a-z ]/g, "") }, (at, stageNew) => {
      rmSync(join(at, "plain.txt"));
      stageNew("a.enc", "c.bin");
    });
    expect(plainCounts(root)).toEqual(counts(3, 3, 100));
    onBothGits(root, () => expect([null, 3]).toContain(uncommittedCounts(root, [])?.filesTouched ?? null));
  });

  it("a file whose text is what a filter now stores under another name has the right count or none", () => {
    const stored = TEXT.replace(/[a-y]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 1));
    const root = moved({ "a.txt": stored }, (at) => {
      rmSync(join(at, "a.txt"));
      writeFileSync(join(at, "c.enc"), `${TEXT}more\n`);
      utimesSync(join(at, "c.enc"), 1_600_000_000, 1_600_000_000);
      run(at, "add", "-A");
      writeFileSync(join(at, "plain.txt"), "one\n");
    });
    const plain = plainCounts(root);
    expect(plain).toEqual(counts(2, 2, 50));
    onBothGits(root, () => expect(uncommittedCounts(root, []) ?? plain).toEqual(plain));
  });

  it("a staged file of a filter keeps its old name's lines apart from a change nobody staged", () => {
    const root = moved({ "a.enc": TEXT }, (at) => {
      renameSync(join(at, "a.enc"), join(at, "c.enc"));
      writeFileSync(join(at, "c.enc"), `${TEXT}more\n`);
      utimesSync(join(at, "c.enc"), 1_600_000_000, 1_600_000_000);
      run(at, "add", "-A");
      writeFileSync(join(at, "plain.txt"), "one\n");
    });
    expect(plainCounts(root)).toEqual(counts(2, 2, 50));
    onBothGits(root, () => expect(uncommittedCounts(root, [])).toEqual(counts(2, 2, 50)));
  });

  it("an LFS file put back under the name it was renamed from has the right count or none", () => {
    const root = moved({ "a.bin": "other\n" }, (at) => {
      run(at, "mv", "a.bin", "c.bin");
      writeFileSync(join(at, "a.bin"), "new\n");
      run(at, "add", "-N", "a.bin");
    });
    const plain = plainCounts(root);
    onBothGits(root, () => expect(uncommittedCounts(root, []) ?? plain).toEqual(plain));
  });

  it("an LFS file that was staged as it is, without LFS, has no answer", () => {
    const root = moved({ "a.bin": "other\n" }, (at) => {
      writeFileSync(join(at, "a.bin"), TEXT);
      run(at, "-c", "filter.lfs.clean=cat", "add", "a.bin");
      writeFileSync(join(at, "a.bin"), "new\n");
    });
    onBothGits(root, () => expect(uncommittedCounts(root, [])).toBeNull());
  });

  it("a staged LFS file edited again counts as it is on the disk, and one that was not as it is staged", () => {
    const root = moved({ "a.bin": TEXT, "b.bin": TEXT }, (at) => {
      for (const name of ["a.bin", "b.bin"]) writeFileSync(join(at, name), `${TEXT}more\n`);
      settled(at);
      run(at, "add", "-A");
      writeFileSync(join(at, "a.bin"), TEXT);
      utimesSync(join(at, "a.bin"), 1_500_000_000, 1_500_000_000);
    });
    expect(plainCounts(root)).toEqual(counts(1, 2, 2));
    onBothGits(root, () => expect(uncommittedCounts(root, [])).toEqual(counts(1, 2, 2)));
  });

  it("a test renamed into LFS leaves no evidence that says nothing was deleted", async () => {
    const root = moved({ "a.test.ts": 'it("a", () => { expect(1).toBe(1); });\n' }, (_, stageNew) => stageNew("a.test.ts", "c.bin"));
    for (const body of ["", OLD_GIT]) {
      gitInFront(body);
      const facts = await inspectBothWays(root);
      expect([facts.diffInspected, facts.testFilesDeleted]).not.toEqual([true, 0]);
    }
  });

  it("a user's repository settings that name the work tree alone are enough", () => {
    const root = moved({ "a.bin": TEXT }, (at) => {
      writeFileSync(join(at, "a.bin"), `${TEXT}more\n`);
      settled(at);
      run(at, "add", "-A");
    });
    writeFileSync(join(home, ".gitconfig"), `[safe]\n\tbareRepository = explicit\n\tdirectory = ${root}\n`, { flag: "a" });
    // Git's own way to pretend that somebody else owns the repository.
    gitInFront(`GIT_TEST_ASSUME_DIFFERENT_OWNER=1; export GIT_TEST_ASSUME_DIFFERENT_OWNER`);
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 2, 2));
  });

  it("a file of a filter edited and staged, where the git folder names its work tree", () => {
    const inner = repository({ "a.enc": TEXT, ".gitattributes": "*.enc filter=crypt\n" });
    const submodule = join(repository({ "plain.txt": TEXT }), "sub");
    run(join(submodule, ".."), "submodule", "add", "-q", inner, "sub");
    run(inner, "config", "core.worktree", inner);
    for (const root of [submodule, inner]) {
      filters(root);
      writeFileSync(join(root, "a.enc"), `${TEXT}more\n`);
      settled(root);
      run(root, "add", "-A");
      const plain = run(root, "diff", "--numstat", "HEAD").split("\t").map((cell) => Number(cell) || 0);
      expect(uncommittedCounts(root, [])).toEqual(counts(1, plain[0]!, plain[1]!));
    }
  });
});

for (const hides of [true, false]) describe(`a file nobody changed is not counted, on a git that can${hides ? "" : "not"} hide attributes`, () => {
  it("one whose line endings the attributes convert, on a git that shows them", () => {
    const root = repository({ "a.txt": "one\ntwo\n", ".gitattributes": "*.txt text eol=crlf\n" });
    rmSync(join(root, "a.txt"));
    run(root, "checkout", "-q", "--", "a.txt");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("one\r\ntwo\r\n");
    touch(join(root, "a.txt"));
    gitInFront(OLD_GIT);
    expect(gitContext(root)).toBe("no-remote");
    expect(uncommittedCounts(root, [])).toEqual(counts(0, 0, 0));
    writeFileSync(join(root, "a.txt"), "one\r\ntwo\r\nthree\r\n");
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 1, 0));
  });

  const pointer = (text: string): string =>
    `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(text).digest("hex")}\nsize ${Buffer.byteLength(text)}\n`;

  /** A repository as Git LFS leaves it: pointers in git, content in the work tree, and a filter that only marks that it ran. */
  function lfs(files: Record<string, string>): string {
    const stored = Object.fromEntries(Object.entries(files).map(([path, text]) => [path, pointer(text)]));
    const root = repository({ ...stored, ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n" });
    const bin = script("git-lfs", `touch '${marker}'; exit 1`).replace(/-\d+$/, "");
    writeFileSync(join(home, ".gitconfig"), `[filter "lfs"]\n\tclean = ${bin} clean -- %f\n\tprocess = ${bin} filter-process\n\trequired = true\n`);
    for (const [path, text] of Object.entries(files)) {
      writeFileSync(join(root, path), text);
      touch(join(root, path));
    }
    if (!hides) gitInFront(OLD_GIT);
    return root;
  }

  it("an LFS file git has to read again", () => {
    const root = lfs({ "a.bin": "the content\n", "b.bin": "x".repeat(5000) });
    expect(gitContext(root)).toBe("no-remote");
    expect(uncommittedCounts(root, [])).toEqual(counts(0, 0, 0));
    expect(existsSync(marker)).toBe(false);
  });

  it("while a changed LFS file counts by its pointer, as a plain git diff shows it", async () => {
    const root = lfs({ "a.bin": "the content\n", "same.bin": "abc\n", "gone.bin": "abc\n", "still.bin": "abcd\n", "empty.bin": "abcd\n" });
    writeFileSync(join(root, "a.bin"), "more content than before\n");
    writeFileSync(join(root, "same.bin"), "abd\n");
    rmSync(join(root, "gone.bin"));
    writeFileSync(join(root, "empty.bin"), "");
    writeFileSync(join(root, "code.ts"), "x\n");
    // a: two lines of the pointer. same: only the digest. gone and empty: all three. code: untracked.
    expect(uncommittedCounts(root, [])).toEqual(counts(5, 3, 9));
    expect(gitContext(root)).toBe("dirty-at-start");
    const facts = await inspectBothWays(root);
    expect(facts.diffInspected).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("an LFS file added to the index counts its pointer, not its content", () => {
    const root = lfs({ "a.bin": "the content\n" });
    const text = "line\n".repeat(50);
    writeFileSync(join(root, "new.bin"), pointer(text));
    run(root, "-c", "filter.lfs.process=", "-c", "filter.lfs.clean=", "-c", "filter.lfs.required=false", "add", "new.bin");
    writeFileSync(join(root, "new.bin"), text);
    touch(join(root, "new.bin"));
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 3, 0));
  });

  it("a renamed LFS file is one file, until it is edited too", () => {
    const root = lfs({ "a.bin": "the content\n" });
    run(root, "-c", "filter.lfs.process=", "-c", "filter.lfs.clean=", "-c", "filter.lfs.required=false", "mv", "a.bin", "b.bin");
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 0, 0));
    touch(join(root, "b.bin"));
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 0, 0));
    // The pointers have too little in common for git to pair them.
    writeFileSync(join(root, "b.bin"), "another content\n");
    expect(uncommittedCounts(root, [])).toEqual(counts(2, 3, 3));
    writeFileSync(join(root, "b.bin"), "the content\n");
    run(root, "reset", "-q");
    run(root, "add", "-N", "b.bin");
    touch(join(root, "b.bin"));
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 0, 0));
    expect(existsSync(marker)).toBe(false);
  });

  it("an LFS file git never fetched, so that its pointer lies in the work tree", () => {
    const root = lfs({ "a.bin": "the content\n" });
    writeFileSync(join(root, "a.bin"), pointer("the content\n"));
    touch(join(root, "a.bin"));
    expect(uncommittedCounts(root, [])).toEqual(counts(0, 0, 0));
    chmodSync(join(root, "a.bin"), 0o755);
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 0, 0));
  });

  it("an LFS file too big to hash in time has no answer, unless its size says it changed", () => {
    const root = lfs({ "a.bin": "x" });
    const big = Buffer.alloc(65 * 1024 * 1024);
    writeFileSync(join(root, "a.bin"), big);
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 2, 2));
    const stored = `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize ${big.length}\n`;
    const id = execFileSync(realGit, ["hash-object", "-w", "--stdin"], { cwd: root, input: stored, encoding: "utf8" }).trim();
    run(root, "update-index", "--cacheinfo", `100644,${id},a.bin`);
    run(root, "-c", "filter.lfs.process=", "-c", "filter.lfs.clean=", "-c", "filter.lfs.required=false", "commit", "-q", "-m", "big");
    touch(join(root, "a.bin"));
    expect(uncommittedCounts(root, [])).toBeNull();
    // Git had to look at it because it was written, and the context has no value for "maybe".
    expect(gitContext(root)).toBe("dirty-at-start");
  });

  it("a file staged as a pointer while the disk holds what HEAD does has no count, though git diff is silent", () => {
    const root = repository({ "a.bin": "one\n", ".gitattributes": "*.bin filter=lfs -text\n" });
    writeFileSync(join(root, "a.bin"), pointer("one\n"));
    run(root, "add", "a.bin");
    run(root, "config", "filter.lfs.clean", "git-lfs clean -- %f");
    writeFileSync(join(root, "a.bin"), "one\n");
    expect(uncommittedCounts(root, [])).toBeNull();
  });

  it("an LFS file that grows while it is read is given up on", () => {
    const root = lfs({ "a.bin": "x".repeat(3_000_000) });
    writeFileSync(join(root, "a.bin"), "x".repeat(12_000_000));
    touch(join(root, "a.bin"));
    reads.reportedSize = 3_000_000;
    reads.bytes = 0;
    expect(uncommittedCounts(root, [])).toBeNull();
    expect(reads.bytes).toBeGreaterThan(3_000_000);
    expect(reads.bytes).toBeLessThan(5_000_000);
  });

  it("a file HEAD holds as it is and LFS tracks since, edited, has no count and is a change", () => {
    const root = repository({ "a.bin": "one\n" });
    writeFileSync(join(root, ".gitattributes"), "*.bin filter=lfs -text\n");
    run(root, "add", "-A");
    run(root, "commit", "-q", "-m", "track");
    run(root, "config", "filter.lfs.clean", "git-lfs clean -- %f");
    writeFileSync(join(root, "a.bin"), "two\n");
    expect(uncommittedCounts(root, [])).toBeNull();
    expect(gitContext(root)).toBe("dirty-at-start");
  });

  it("an LFS file whose attributes say that git shows no lines of it", () => {
    const root = lfs({ "a.bin": "the content\n" });
    writeFileSync(join(root, ".gitattributes"), "*.bin binary filter=lfs\n");
    writeFileSync(join(root, "a.bin"), "more content\n");
    expect(uncommittedCounts(root, [".gitattributes"])).toEqual({ ...counts(1, 0, 0), generatedLinesExcluded: 2 });
  });

  it("an LFS file in a repository where LFS itself runs extensions has no answer", () => {
    const root = lfs({ "a.bin": "the content\n" });
    run(root, "config", "lfs.extension.x.clean", "tr a b");
    expect(uncommittedCounts(root, [])).toBeNull();
  });

  it("the end of a session reads the work tree once for its state and its counts", () => {
    const root = lfs({ "a.bin": "the content\n" });
    const log = join(base, `log-${count}`);
    gitInFront(`echo "$*" >> ${JSON.stringify(log)}\n${hides ? "" : OLD_GIT}`);
    expect(captureSessionDelta(root, readSessionStartGit("s1"))).toMatchObject({ gitContext: "no-remote", filesTouchedUncommitted: 0 });
    const calls = readFileSync(log, "utf8");
    for (const command of ["status", "diff", "cat-file"]) {
      expect([command, calls.split(` ${command} `).length - 1]).toEqual([command, 1]);
    }
    rmSync(log);
    expect(passiveDelta(root, { sessionId: "s2", eventId: "e2", at: "2026-12-01T00:00:00.000Z", quietSinceMs: Date.parse("2026-12-01T00:00:00.000Z"), open: false })).toMatchObject({ filesTouchedUncommitted: 0 });
    expect(readFileSync(log, "utf8").split(" status ").length - 1).toBe(1);
  });

  it("two LFS files share the time there is to read them", () => {
    const text = "x".repeat(40 * 1024 * 1024);
    const root = lfs({ "a.bin": text });
    expect(uncommittedCounts(root, [])).toEqual(counts(0, 0, 0));
    rmSync(join(home, ".gitconfig"));
    expect(uncommittedCounts(lfs({ "a.bin": text, "b.bin": text }), [])).toBeNull();
  });

  it("an LFS file with only its mode changed is a change", () => {
    const root = lfs({ "a.bin": "the content\n" });
    expect(gitContext(root)).toBe("no-remote");
    chmodSync(join(root, "a.bin"), 0o755);
    expect(gitContext(root)).toBe("dirty-at-start");
  });

  it("an untracked file beside an LFS file nobody changed is a change", () => {
    const root = lfs({ "a.bin": "the content\n" });
    writeFileSync(join(root, "new.ts"), "x\n");
    expect(gitContext(root)).toBe("dirty-at-start");
  });

  it("two LFS files of one content, deleted, are two", () => {
    const root = lfs({ "a.bin": "the content\n", "b.bin": "the content\n" });
    rmSync(join(root, "a.bin"));
    rmSync(join(root, "b.bin"));
    expect(uncommittedCounts(root, [])).toEqual(counts(2, 0, 6));
  });

  it("a renamed LFS file is two files for a user who told git so", () => {
    const root = lfs({ "a.bin": "the content\n" });
    run(root, "config", "diff.renames", "false");
    run(root, "-c", "filter.lfs.process=", "-c", "filter.lfs.clean=", "-c", "filter.lfs.required=false", "mv", "a.bin", "b.bin");
    touch(join(root, "b.bin"));
    expect(uncommittedCounts(root, [])).toEqual(counts(2, 3, 3));
  });

  it("a link in place of an LFS file counts the link", () => {
    const root = lfs({ "a.bin": "the content\n" });
    rmSync(join(root, "a.bin"));
    symlinkSync("somewhere", join(root, "a.bin"));
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 1, 3));
  });

  it("LFS content is no evidence for the hygiene counts", async () => {
    const root = lfs({ "a.bin": "it.skip('x')\n" });
    writeFileSync(join(root, "a.bin"), "it.skip('x')\nit.skip('y')\n");
    expect(await inspectBothWays(root)).toMatchObject({ diffInspected: true, skipsAdded: 0 });
  });

  it("a file of any other filter has no answer once git has to read it, and the rest of the tree has one until then", async () => {
    const root = repository({ "secret.txt": "one\n", "code.ts": "one\n", ".gitattributes": "secret.txt filter=crypt\n" });
    run(root, "config", "filter.crypt.clean", script("filter", `touch '${marker}'; cat`));
    writeFileSync(join(root, "code.ts"), "one\ntwo\n");
    expect(uncommittedCounts(root, [])).toEqual(counts(1, 1, 0));
    expect((await inspectBothWays(root)).diffInspected).toBe(true);
    writeFileSync(join(root, "secret.txt"), "one\ntwo\n");
    expect(uncommittedCounts(root, [])).toBeNull();
    expect((await inspectBothWays(root)).diffInspected).toBe(false);
    expect(gitContext(root)).toBe("dirty-at-start");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("a git that gives no answer", () => {
  /** From here on the one git command that holds `words` does `instead`. */
  const gitThat = (words: string, instead: string): void => gitInFront(`case "$*" in *"${words}"*) ${instead};; esac`);

  /** Two lines and a file that are not committed. */
  function openWork(): { root: string; start: { startSha: string | null; startGitContext: "no-remote" } } {
    const root = repository({ "a.ts": "one\n" });
    const start = { startSha: headSha(root), startGitContext: "no-remote" as const };
    writeFileSync(join(root, "a.ts"), "one\ntwo\nthree\n");
    writeFileSync(join(root, "b.ts"), "one\n");
    return { root, start };
  }

  const passive = (cwd: string, startSha: string | null) =>
    passiveDelta(cwd, {
      startSha, sessionId: "s", eventId: "e", at: new Date().toISOString(), quietSinceMs: Date.now(), open: false,
    });

  it("is no count of zero once its time is up", () => {
    const { root, start } = openWork();
    expect(captureSessionDelta(root, start)).toMatchObject({ filesTouchedUncommitted: 2, linesAddedUncommitted: 2 });
    gitThat("diff --numstat", "exec sleep 3");
    expect(captureSessionDelta(root, start)).toBeNull();
  });

  it.each(["symbolic-ref", "status --porcelain", "rev-parse HEAD", "--show-object-format", "diff --numstat", "ls-files --others"])(
    "leaves the delta out when it is ended at %s",
    (words) => {
      const { root, start } = openWork();
      expect(passive(root, start.startSha)).toMatchObject({ filesTouchedUncommitted: 2, linesAddedUncommitted: 2 });
      gitThat(words, "kill -KILL $$");
      expect(captureSessionDelta(root, start)).toBeNull();
      if (words !== "rev-parse HEAD") expect(passive(root, start.startSha)).toBeUndefined();
    },
  );

  it("is no state of the repository at the start", () => {
    const { root } = openWork();
    const id = "11111111-2222-4333-8444-555555555555";
    gitThat("status --porcelain", "kill -KILL $$");
    writeSessionStartGit(id, root);
    expect(readSessionStartGit(id)).toMatchObject({ startSha: headSha(root), startGitContext: null });
  });

  it("has the time it needs with one who can wait, for the same state", async () => {
    const lfs = (content: string): string => `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(content).digest("hex")}\nsize ${content.length}\n`;
    const root = repository({ "a.bin": lfs("one\n"), ".gitattributes": "*.bin filter=lfs\n" });
    run(root, "config", "filter.lfs.process", "git-lfs filter-process");
    const { signal } = new AbortController();
    for (const [content, state] of [["one\n", "no-remote"], ["two\n", "dirty-at-start"]] as const) {
      writeFileSync(join(root, "a.bin"), content);
      for (const old of ["", OLD_GIT]) {
        gitInFront(`${old}\ncase "$*" in *" status "*) sleep 2.2;; esac`);
        expect(gitContextIfAnswered(root)).toBeNull();
        expect(await readGitContext(root, signal)).toBe(state);
        gitInFront(`${old}\ncase "$*" in *" status "*) kill -KILL $$;; esac`);
        expect(await readGitContext(root, signal)).toBeNull();
      }
    }
  });

  it("is no state of the repository in a momentum snapshot", () => {
    const { root } = openWork();
    const snapshot = () => buildGitMomentum(root, "s", "e", new Date().toISOString());
    expect(snapshot()).toMatchObject({ gitContext: "dirty-at-start", commits: 1 });
    gitThat("status --porcelain", "kill -KILL $$");
    expect(snapshot()).toBeUndefined();
  });

  it("still counts a repository without a commit", () => {
    const root = join(base, `empty-${count}`);
    mkdirSync(root);
    run(root, "init", "-q", "-b", "main");
    writeFileSync(join(root, "a.ts"), "one\n");
    expect(captureSessionDelta(root, null)).toMatchObject({ filesTouchedUncommitted: 1, linesAddedUncommitted: 0 });
  });
});
