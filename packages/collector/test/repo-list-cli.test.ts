/**
 * repo-list-cli.test.ts: `seorak-collector repo add` and `repo remove` never say that they
 * saved a change that is not in the list, and never drop a repository somebody else added.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeRepo } from "./support/temp-repos.ts";

const DAEMON = new URL("../bin/daemon.mjs", import.meta.url).pathname;
let root: string;
let state: string;
let list: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-repo-list-")));
  state = join(root, "state");
  list = join(state, "repos.config.json");
  mkdirSync(state);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function repo(...args: string[]): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, [DAEMON, "repo", ...args], {
    env: { ...process.env, SEORAK_DIR: state, SEORAK_CONTROL_DIR: join(root, "control") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => { output += String(chunk); });
  }
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, output })));
}

const listed = () => JSON.parse(readFileSync(list, "utf8")) as string[];

it("keeps the repository that another command adds at the same moment", async () => {
  const [mine, theirs] = [makeRepo(root, "mine"), makeRepo(root, "theirs")];
  // The other command has read the list, which is empty, and has not written it yet.
  const lock = join(state, "settings.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, `owner-${process.pid}.t.json`), JSON.stringify({ pid: process.pid }));
  const added = repo("add", mine);
  await Promise.race([added, delay(1_000)]);
  writeFileSync(list, JSON.stringify([theirs]));
  rmSync(lock, { recursive: true });

  expect(await added).toMatchObject({ code: 0 });
  expect(listed()).toEqual([theirs, mine]);
  expect(await repo("remove", "theirs")).toMatchObject({ code: 0 });
  expect(listed()).toEqual([mine]);
});

it.each(['["/work/one", "/wor', '{"repos":["/work/one"]}'])("changes no list that is damaged, and says so without a path: %s", async (damaged) => {
  const mine = makeRepo(root, "mine");
  writeFileSync(list, damaged);
  for (const args of [["add", mine], ["remove", "one"]]) {
    const { code, output } = await repo(...args);
    expect(code).toBe(1);
    expect(output).toContain("repos.config.json cannot be changed or is damaged, so nothing was saved");
    expect(output).not.toContain(root);
  }
  expect(readFileSync(list, "utf8")).toBe(damaged);
  expect(existsSync(join(state, "repos.json"))).toBe(false);
});
