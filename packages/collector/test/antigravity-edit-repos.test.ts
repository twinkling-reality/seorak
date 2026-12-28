/**
 * An Antigravity conversation whose folder is not on record is known by the files it edits. The
 * daemon asks git for their repositories once each, and the thread that also takes hooks is
 * free while git answers.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stoppedOnce } from "./support/stop-signal.ts";
import { duringGit, makeRepo, restoreGit } from "./support/temp-repos.ts";

const loop = vi.hoisted(() => ({ turn: 0, asked: [] as { turn: number; cwd: string }[] }));

vi.mock("../src/git/runner.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/git/runner.ts")>();
  return {
    ...real,
    git: ((...args: Parameters<typeof real.git>) => {
      loop.asked.push({ turn: loop.turn, cwd: args[0] });
      return real.git(...args);
    }) as typeof real.git,
  };
});

const { pollAntigravityOnce } = await import("../src/antigravity-tailer.ts");
const { loadRegistry, registerRepoFromCwd } = await import("../src/registry.ts");

const saved = { ...process.env };
let root: string;
let one: string;
let two: string;
let counting: boolean;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-edit-repos-")));
  process.env.SEORAK_DIR = join(root, "state");
  process.env.SEORAK_MOMENTUM = "1";
  mkdirSync(join(root, "state"));
  [one, two] = [makeRepo(root, "one"), makeRepo(root, "two")];
  mkdirSync(join(one, "src"));
  Object.assign(loop, { turn: 0, asked: [] });
  counting = true;
  const count = (): void => {
    loop.turn += 1;
    if (counting) setImmediate(count);
  };
  setImmediate(count);
});

afterEach(() => {
  counting = false;
  restoreGit();
  process.env = { ...saved };
  rmSync(root, { recursive: true, force: true });
});

/** A conversation with one response for each list of edited files. */
function converse(...responses: string[][]): void {
  const logs = join(root, "antigravity", "brain", "76000000-0000-4000-8000-000000000001", ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const rows = responses.map((files, i) => ({
    type: "PLANNER_RESPONSE",
    created_at: `2026-12-01T10:00:0${i}.000Z`,
    tool_calls: files.map((Path) => ({ name: "write_file", args: { Path, Content: "a\n" } })),
  }));
  writeFileSync(join(logs, "transcript.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

const poll = (signal?: AbortSignal) =>
  pollAntigravityOnce({
    antigravityDirs: [join(root, "antigravity")],
    collectorDirectory: join(root, "state"),
    nowIso: "2026-12-01T10:01:00.000Z",
    ...(signal ? { signal } : {}),
  });
const registered = () =>
  Object.values(loadRegistry()).map(({ toplevel, lastSeenAt }) => `${toplevel} ${lastSeenAt.slice(17, 19)}`);
/** The commands of the first repository. */
const lookup = () => loop.asked.filter(({ cwd }) => cwd === one).length;

describe("the repositories that a conversation without a folder edits in", () => {
  it("are each looked up once in a poll, each command in a turn of the event loop of its own", async () => {
    converse([join(one, "a.txt"), join(one, "src", "b.ts")], [join(two, "a.txt")], [join(one, "src", "c.ts")]);
    await poll();
    expect(registered()).toEqual([`${one} 02`, `${two} 01`]);
    expect(lookup()).toBeGreaterThan(0);
    expect(loop.asked.filter(({ cwd }) => cwd === two)).toHaveLength(lookup());
    expect(loop.asked.filter(({ cwd }) => cwd === join(one, "src"))).toEqual([]);
    const turnsOf = (repo: string) => new Set(loop.asked.filter(({ cwd }) => cwd === repo).map(({ turn }) => turn));
    expect(turnsOf(one).size).toBe(lookup());
    expect(turnsOf(two).size).toBe(lookup());
  });

  it("are found behind a link, and git is not asked about a folder that is in none", async () => {
    symlinkSync(join(one, "src"), join(root, "link"));
    converse([join(root, "link", "b.ts"), join(root, "c.ts"), join(root, "gone", "d.ts")]);
    await poll();
    expect(registered()).toEqual([`${one} 00`]);
    expect(loop.asked.filter(({ cwd }) => cwd.startsWith(root) && cwd !== one)).toEqual([]);
  });

  it("are left to the next poll with their rows when the daemon stops", async () => {
    converse([join(one, "a.txt")], [join(two, "a.txt")]);
    expect(await poll(stoppedOnce(() => registered().length === 1))).toBe(0);
    expect(registered()).toEqual([`${one} 00`]);
    expect(await poll()).toBeGreaterThan(0);
    expect(registered()).toEqual([`${one} 00`, `${two} 01`]);
  });

  /** The conversation has begun, so git is asked about nothing but what its next response edits. */
  async function editOne(): Promise<void> {
    converse([]);
    await poll();
    converse([], [join(one, "a.txt")]);
  }

  it("keep what somebody else says of them while git is asked", async () => {
    await editOne();
    const later = "2026-12-01T10:00:30.000Z";
    await duringGit(root, "--show-toplevel", () => registerRepoFromCwd(one, later), poll);
    expect(registered()).toEqual([`${one} 30`]);
  });

  it("are not registered when that is switched off while git is asked", async () => {
    await editOne();
    await duringGit(root, "--show-toplevel", () => void (process.env.SEORAK_MOMENTUM = "0"), poll);
    expect(registered()).toEqual([]);
  });
});
