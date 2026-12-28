/** folder-answer.test.ts: folders that do not answer cost the others nothing. */
import { execFileSync } from "node:child_process";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { folderAnswers, sortOutHanging } from "../src/folder-answer.ts";

let root: string;
const hanging: string[] = [];

/** A folder in which whoever reads `.git` waits until the end of the test. */
function hang(name: string): string {
  const folder = join(root, name);
  mkdirSync(folder);
  execFileSync("mkfifo", [join(folder, ".git")]);
  hanging.push(join(folder, ".git"));
  return folder;
}

function plain(name: string): string {
  mkdirSync(join(root, name, ".git"), { recursive: true });
  writeFileSync(join(root, name, ".git", "HEAD"), "ref: refs/heads/main\n");
  return join(root, name);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-folder-answer-"));
  vi.stubEnv("SEORAK_DIR", root);
});

afterEach(() => {
  for (const pipe of hanging.splice(0)) closeSync(openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK));
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("looks at a folder that it does not know while two others hang", async () => {
  const [one, two, third] = [hang("one"), hang("two"), plain("third")];
  expect(await sortOutHanging([one, two])).toEqual({ there: [], away: [one, two] });
  expect(await folderAnswers(third)).toBe(true);
});

it("waits for a folder that is there also when the daemon stands still meanwhile", async () => {
  const answer = sortOutHanging([plain("one"), plain("two")]);
  const end = Date.now() + 2_100;
  while (Date.now() < end);
  expect((await answer).away).toEqual([]);
});

it("gives every one an answer when many ask at once", async () => {
  const known = plain("known");
  await folderAnswers(known);
  const away = ["one", "two", "three"].map(hang);
  const some = Array.from({ length: 50 }, (_, n) => plain(`there-${n}`));
  expect(await sortOutHanging([...some, ...away, some[0]!])).toEqual({ there: some, away });
  // With no thread left, what answered before is taken to be there, and nothing else is.
  expect(await sortOutHanging([known, join(root, "unknown")])).toEqual({ there: [known], away: [join(root, "unknown")] });
});
