import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { captureMomentum, filesOfMerge, uncommittedCounts } from "../src/git.ts";

const scratch: string[] = [];
afterAll(() => {
  for (const path of scratch) rmSync(path, { recursive: true, force: true });
});

/** Names git prints in quotes: the first until `core.quotePath=false`, the others always. */
const NAMES = ["발전/생성.lock", '발전/a"b.lock', "발전/a\tb.lock"];
const IGNORED = ["*.lock"];

function run(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function write(root: string, name: string, text: string): void {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), text);
}

function commit(root: string): string {
  run(root, "add", "-A");
  run(root, "commit", "-qm", "work");
  return run(root, "rev-parse", "HEAD");
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "seorak-names-"));
  scratch.push(root);
  run(root, "init", "-q", "-b", "main");
  run(root, "config", "user.email", "t@example.invalid");
  run(root, "config", "user.name", "T");
  run(root, "config", "commit.gpgsign", "false");
  write(root, "a.ts", "one\n");
  commit(root);
  return root;
}

describe("a file whose name git prints in quotes", () => {
  it.each(NAMES)("is generated in the momentum when its name says so: %j", (name) => {
    const root = repo();
    write(root, name, "one\ntwo\n");
    commit(root);
    expect(captureMomentum(root, { windowDays: 7, ignoreGlobs: IGNORED })).toMatchObject({
      commits: 2,
      filesTouched: 1,
      linesAdded: 1,
      generatedLinesExcluded: 2,
    });
  });

  it.each(NAMES)("is generated in the uncommitted counts when its name says so: %j", (name) => {
    const root = repo();
    write(root, name, "one\n");
    commit(root);
    write(root, name, "one\ntwo\n");
    write(root, `new/${name}`, "one\n");
    write(root, "발전.ts", "one\n");
    expect(uncommittedCounts(root, IGNORED)).toEqual({
      filesTouched: 1,
      linesAdded: 0,
      linesDeleted: 0,
      generatedLinesExcluded: 1,
    });
  });

  it.each(NAMES)("is one of the files a merge was settled in: %j", async (name) => {
    const root = repo();
    write(root, name, "one\n");
    commit(root);
    run(root, "checkout", "-qb", "side");
    write(root, name, "side\n");
    const side = commit(root);
    run(root, "checkout", "-q", "main");
    write(root, name, "main\n");
    const main = commit(root);
    expect(() => run(root, "merge", "side")).toThrow();
    write(root, name, "both\n");
    expect(await filesOfMerge(root, commit(root), [main, side])).toEqual([name]);
  });
});

describe("a renamed file in the momentum", () => {
  it("is generated when the new name says so, though git quotes one of the two", () => {
    const root = repo();
    const text = Array.from({ length: 20 }, (_, n) => `line ${n}\n`).join("");
    write(root, "발전.ts", text);
    commit(root);
    run(root, "mv", "발전.ts", '발"전.lock');
    write(root, '발"전.lock', `${text}more\n`);
    commit(root);
    expect(captureMomentum(root, { windowDays: 7, ignoreGlobs: IGNORED })).toMatchObject({
      filesTouched: 2,
      linesAdded: 21,
      generatedLinesExcluded: 1,
    });
  });
});
