/**
 * repo-identity-concurrent.test.ts: `repo-identity.json` while other processes use it too.
 *
 * Hooks, the daemon and the command line all read and write this one file. An entry that is
 * lost can split a project in two for good, and a whole ledger that is moved aside can do
 * that to every project at once. Each test below puts another process, or a fault, at one
 * exact point between two calls of this one.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRepo } from "./support/temp-repos.ts";

/** Reads of the ledger: what each of the next ones does. Empty again means the real read. */
const reads = vi.hoisted(() => ({
  next: [] as ("unreadable" | "empty" | { after: () => void })[],
}));
/** The syncs and renames of the ledger's temporary, in order. */
const writes = vi.hoisted(() => ({ temporary: -1, steps: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = (...args: Parameters<typeof real.readFileSync>): unknown => {
    if (!String(args[0]).endsWith("repo-identity.json")) return real.readFileSync(...args);
    const step = reads.next.shift();
    if (step === "unreadable") throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
    if (step === "empty") return "";
    try {
      return real.readFileSync(...args);
    } finally {
      step?.after(); // also when there is no ledger yet
    }
  };
  const isTemporary = (path: unknown) => String(path).endsWith("repo-identity.json.tmp");
  const openSync = (...args: Parameters<typeof real.openSync>): number => {
    const descriptor = real.openSync(...args);
    if (isTemporary(args[0])) writes.temporary = descriptor;
    return descriptor;
  };
  const fsyncSync = (descriptor: number): void => {
    if (descriptor === writes.temporary) writes.steps.push("sync");
    real.fsyncSync(descriptor);
  };
  const renameSync = (...args: Parameters<typeof real.renameSync>): void => {
    if (isTemporary(args[0])) writes.steps.push("rename");
    real.renameSync(...args);
  };
  return { ...real, readFileSync, openSync, fsyncSync, renameSync };
});

let root: string;
let warn: { mock: { calls: unknown[][] } };
let repoIdentity: typeof import("../src/git.ts").repoIdentity;
const directory = process.env.SEORAK_DIR;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-identity-")));
  process.env.SEORAK_DIR = join(root, "state");
  mkdirSync(join(root, "state"));
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // Fresh for each test: what is said once per process is said again.
  vi.resetModules();
  ({ repoIdentity } = await import("../src/git.ts"));
});

afterEach(() => {
  reads.next = [];
  writes.steps = [];
  process.env.SEORAK_DIR = directory;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const ledgerPath = (): string => join(root, "state", "repo-identity.json");
const ledgerText = (): string => readFileSync(ledgerPath(), "utf8");
const setAside = (): string[] =>
  readdirSync(join(root, "state")).filter((name) => name.includes(".unusable-"));
const idOf = (folder: string): string => repoIdentity(folder)?.repoId as string;
const knownIds = (): string[] =>
  (JSON.parse(ledgerText()) as { entries: { repoId: string }[] }).entries.map((e) => e.repoId);

/** A project whose id only the ledger knows: its remote is not the one it was first seen with. */
function renamedProject(): { folder: string; id: string } {
  const folder = makeRepo(root, "known");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, stdio: "ignore" });
  git("remote", "add", "origin", "https://example.invalid/old/known.git");
  const id = idOf(folder);
  git("remote", "set-url", "origin", "https://example.invalid/new/known.git");
  idOf(folder);
  return { folder, id };
}

describe("a ledger that cannot be read, or not right now", () => {
  it("leaves a ledger that cannot be read where it is, says so once, and finds the old id again", () => {
    const { folder, id } = renamedProject();
    const before = ledgerText();
    reads.next = ["unreadable", "unreadable"];
    expect(typeof idOf(folder)).toBe("string");
    expect(typeof idOf(folder)).toBe("string");
    expect(reads.next).toEqual([]);
    expect(setAside()).toEqual([]);
    expect(ledgerText()).toBe(before);
    expect(warn.mock.calls).toHaveLength(1);
    expect(idOf(folder)).toBe(id);
  });

  it("does not move a ledger aside that was empty for one read", () => {
    const { folder, id } = renamedProject();
    reads.next = ["empty"];
    expect(idOf(folder)).toBe(id);
    expect(setAside()).toEqual([]);
    expect(warn.mock.calls).toEqual([]);
  });

  it("does not move a ledger aside whose second look fails", () => {
    const { folder, id } = renamedProject();
    reads.next = ["empty", "unreadable"];
    idOf(folder);
    expect(setAside()).toEqual([]);
    expect(idOf(folder)).toBe(id);
  });

  it("keeps the new ledger that another process has started in place of a damaged one", () => {
    const mine = makeRepo(root, "mine");
    const theirs = makeRepo(root, "theirs");
    writeFileSync(ledgerPath(), '{"version":2,"entries":[ half');
    let their = "";
    reads.next = [{ after: () => (their = idOf(theirs)) }];
    const my = idOf(mine);
    expect(knownIds().sort()).toEqual([my, their].sort());
    expect(setAside()).toHaveLength(1);
    expect(warn.mock.calls).toHaveLength(1);
  });

  it("leaves a ledger in place that is another damaged text at every look", () => {
    writeFileSync(ledgerPath(), "damaged 0");
    let n = 0;
    const change = { after: () => writeFileSync(ledgerPath(), `damaged ${(n += 1)}`) };
    reads.next = Array.from({ length: 20 }, () => change);
    expect(typeof idOf(makeRepo(root, "one"))).toBe("string");
    expect(existsSync(ledgerPath())).toBe(true);
    expect(setAside()).toEqual([]);
    expect(reads.next.length).toBeGreaterThan(10);
  });
});

describe("two processes that learn at the same moment", () => {
  it("keeps what another process learned between this one's look and its write", () => {
    const { id } = renamedProject();
    const mine = makeRepo(root, "mine");
    const theirs = makeRepo(root, "theirs");
    let their = "";
    reads.next = [{ after: () => (their = idOf(theirs)) }];
    const my = idOf(mine);
    expect(knownIds().sort()).toEqual([id, my, their].sort());
  });

  it("gives one id to a repository without a remote that is first seen in two worktrees at once", () => {
    const main = makeRepo(root, "main");
    const worktree = join(root, "worktree");
    execFileSync("git", ["worktree", "add", "-q", worktree], { cwd: main, stdio: "ignore" });
    let other = "";
    reads.next = [{ after: () => (other = idOf(worktree)) }];
    expect(idOf(main)).toBe(other);
    expect(knownIds()).toEqual([other]);
  });

  it("answers with an id and writes nothing while another process keeps the turn, and saves it later", () => {
    renamedProject();
    const before = ledgerText();
    const mine = makeRepo(root, "mine");
    const holder = new DatabaseSync(`${ledgerPath()}.lock`);
    holder.exec("BEGIN IMMEDIATE");
    const my = idOf(mine);
    expect(my).toMatch(/^[0-9a-f]{64}$/);
    expect(ledgerText()).toBe(before);
    holder.close();
    expect(idOf(mine)).toBe(my);
    expect(knownIds()).toContain(my);
  });

  it("does not move a damaged ledger aside while another process keeps the turn", () => {
    writeFileSync(ledgerPath(), "damaged");
    const holder = new DatabaseSync(`${ledgerPath()}.lock`);
    holder.exec("BEGIN IMMEDIATE");
    expect(idOf(makeRepo(root, "mine"))).toMatch(/^[0-9a-f]{64}$/);
    holder.close();
    expect(ledgerText()).toBe("damaged");
    expect(setAside()).toEqual([]);
  });

  it("keeps the first answer and saves nothing when the second look cannot read the ledger", () => {
    const { folder, id } = renamedProject();
    execFileSync("git", ["remote", "set-url", "origin", "https://example.invalid/newest/known.git"], {
      cwd: folder,
      stdio: "ignore",
    });
    const before = ledgerText();
    reads.next = [{ after: () => {} }, "unreadable"];
    expect(idOf(folder)).toBe(id);
    expect(reads.next).toEqual([]);
    expect(ledgerText()).toBe(before);
  });

  it("syncs the new text before it replaces the ledger, and neither writes nor locks in a known folder", () => {
    const mine = makeRepo(root, "mine");
    idOf(mine);
    expect(writes.steps).toEqual(["sync", "rename"]);
    rmSync(`${ledgerPath()}.lock`);
    idOf(mine);
    expect(writes.steps).toEqual(["sync", "rename"]);
    // Nor does it take a turn, so a start in a known folder never waits for another one.
    expect(existsSync(`${ledgerPath()}.lock`)).toBe(false);
  });
});
