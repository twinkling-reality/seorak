/**
 * registry.test.ts: `repos.json` keeps every repository it was told about.
 *
 * Hooks, the daemon, its tailers and both ingest SDKs write this one file and none
 * of them holds a lock. A repository that falls out of it is no longer swept, so its
 * momentum and its commit credit stop until a session starts in it again. Each test
 * below is one way for that to happen.
 */
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRepo, restoreGit, standInForGit } from "./support/temp-repos.ts";

/** Runs once, just before the next write to a file whose path contains `at`. */
const beforeWrite = vi.hoisted(() => ({
  at: null as string | null,
  run: (): void => {},
}));

/** On a full disk no file gets longer, and one that is opened anew was cut by then. */
const disk = vi.hoisted(() => ({ full: false }));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    appendFileSync: (...args: Parameters<typeof real.appendFileSync>): void => {
      if (disk.full) throw new Error("no space left");
      real.appendFileSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof real.writeFileSync>): void => {
      if (beforeWrite.at !== null && String(args[0]).includes(beforeWrite.at)) {
        beforeWrite.at = null;
        beforeWrite.run();
      }
      if (disk.full && (args[2] as { flag?: string }).flag !== "r+") {
        real.writeFileSync(args[0], "");
        throw new Error("no space left");
      }
      real.writeFileSync(...args);
    },
  };
});

const { reposConfigPath, reposRegistryPath } = await import("../src/paths.ts");
const { addConfigRepo, loadConfigRepos, loadRegistry, registerRepo, registerRepoFromCwd, removeConfigRepo } =
  await import("../src/registry.ts");
const { RepoSweep } = await import("../src/repo-sweep.ts");

const NOW = "2026-12-20T10:00:00.000Z";
const LATER = "2026-12-20T11:00:00.000Z";

let root: string;
const directory = process.env.SEORAK_DIR;

beforeEach(() => {
  // Resolved, because macOS reaches its temporary folder through a link and git does not.
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-registry-")));
  process.env.SEORAK_DIR = join(root, "state");
  mkdirSync(join(root, "state"));
});

afterEach(() => {
  process.env.SEORAK_DIR = directory;
  restoreGit();
  beforeWrite.at = null;
  disk.full = false;
  rmSync(root, { recursive: true, force: true });
});

const repoNamed = (name: string): string => makeRepo(root, name);

/** What another process leaves in the registry: `entries` on top of what is there. */
function otherProcessRegisters(entries: Record<string, { toplevel: string }>): void {
  const now = JSON.parse(readFileSync(reposRegistryPath(), "utf8")) as Record<string, unknown>;
  for (const [repoId, entry] of Object.entries(entries)) {
    now[repoId] = { ...entry, repoLabel: repoId, lastSeenAt: LATER };
  }
  writeFileSync(reposRegistryPath(), JSON.stringify(now));
}

const toplevels = (): string[] => Object.values(loadRegistry()).map((entry) => entry.toplevel);
const strays = (): string[] =>
  readdirSync(join(root, "state")).filter((name) => /^repos\.json./.test(name));

describe("writing the registry", () => {
  it("replaces the file whole, so a reader that has it open still reads all of the old one", () => {
    registerRepoFromCwd(repoNamed("one"), NOW);
    const old = readFileSync(reposRegistryPath(), "utf8");
    const reader = openSync(reposRegistryPath(), "r");
    try {
      registerRepoFromCwd(repoNamed("two"), NOW);
      expect(readFileSync(reader, "utf8")).toBe(old);
    } finally {
      closeSync(reader);
    }
    expect(toplevels()).toHaveLength(2);
    expect(strays()).toEqual([]);
  });

  it("does not open an owner-only registry to other users when it replaces it", () => {
    registerRepoFromCwd(repoNamed("one"), NOW);
    chmodSync(reposRegistryPath(), 0o600);
    registerRepoFromCwd(repoNamed("two"), NOW);
    expect(statSync(reposRegistryPath()).mode & 0o777).toBe(0o600);
  });

  it("keeps a repository that another process registers while this one writes", () => {
    const mine = repoNamed("mine");
    registerRepoFromCwd(repoNamed("first"), NOW);
    beforeWrite.run = () => otherProcessRegisters({ theirs: { toplevel: "/theirs" } });
    beforeWrite.at = "repos.json";

    registerRepoFromCwd(mine, NOW);

    expect(beforeWrite.at).toBeNull();
    expect(toplevels()).toEqual([join(root, "first"), "/theirs", mine]);
  });

  it("leaves a registry it cannot read alone instead of replacing it with one repository", () => {
    registerRepoFromCwd(repoNamed("one"), NOW);
    const two = repoNamed("two");
    chmodSync(reposRegistryPath(), 0o000);
    registerRepoFromCwd(two, NOW);
    chmodSync(reposRegistryPath(), 0o600);
    expect(toplevels()).toEqual([join(root, "one")]);
  });

  it("starts over from a file that holds no registry, whatever else it holds", () => {
    const repo = repoNamed("one");
    for (const text of ["", '{"half": {"topl', "[]", "null", '"text"']) {
      writeFileSync(reposRegistryPath(), text);
      registerRepoFromCwd(repo, NOW);
      expect(toplevels(), `after a file that holds ${JSON.stringify(text)}`).toEqual([repo]);
    }
  });
});

describe("the person's own list of repositories", () => {
  const save = (paths: string[]) => paths.forEach(addConfigRepo);

  it("is not lost on a full disk, which still takes a shorter one", () => {
    save(["/one", "/two"]);
    disk.full = true;
    expect(() => addConfigRepo("/three")).toThrow("no space left");
    expect(loadConfigRepos()).toEqual(["/one", "/two"]);
    expect(removeConfigRepo("/two")).toBe(1);
    expect(loadConfigRepos()).toEqual(["/one"]);
  });

  it("can be read between the two writes of a longer one", () => {
    save(["/one"]);
    const seen: string[][] = [];
    beforeWrite.run = () => void seen.push(loadConfigRepos());
    beforeWrite.at = "repos.config.json";
    addConfigRepo("/two");
    expect([seen, loadConfigRepos()]).toEqual([[["/one"]], ["/one", "/two"]]);
  });

  it("stays a link into someone's dotfiles", () => {
    const target = join(root, "list.json");
    writeFileSync(target, "[]\n");
    symlinkSync(target, reposConfigPath());
    save(["/one", "/two"]);
    expect(lstatSync(reposConfigPath()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual(["/one", "/two"]);
  });
});

describe("pruning the registry", () => {
  /** One sweep of the daemon: how many events it recorded. */
  const sweep = (): Promise<number> => new RepoSweep().tick();

  it("drops a repository whose folder is gone and one whose .git is gone", async () => {
    const deleted = repoNamed("deleted");
    const emptied = repoNamed("emptied");
    const kept = repoNamed("kept");
    for (const repo of [deleted, emptied, kept]) registerRepoFromCwd(repo, NOW);
    rmSync(deleted, { recursive: true });
    rmSync(join(emptied, ".git"), { recursive: true });

    expect(await sweep()).toBe(1);
    expect(toplevels()).toEqual([kept]);
  });

  it("keeps a repository that a hook registers while the sweep is at work", async () => {
    const deleted = repoNamed("deleted");
    const kept = repoNamed("kept");
    for (const repo of [deleted, kept]) registerRepoFromCwd(repo, NOW);
    rmSync(deleted, { recursive: true });
    // The hook's own write lands at the first git command of the sweep.
    const theirs = `"theirs":{"toplevel":"/theirs","repoLabel":"theirs","lastSeenAt":"${LATER}"}`;
    const registry = reposRegistryPath();
    standInForGit(
      root,
      `if mkdir '${root}/registered' 2>/dev/null; then\n` +
        `  sed 's|}$|,${theirs}}|' '${registry}' > '${registry}.hook' && mv '${registry}.hook' '${registry}'\n` +
        `fi\nreal_git "$@"`,
    );

    expect(await sweep()).toBe(1);
    expect(toplevels()).toEqual([kept, "/theirs"]);
  });

  it("keeps a repository that was registered again, elsewhere or in the same place, since the sweep looked", async () => {
    const moved = repoNamed("moved");
    const back = repoNamed("back");
    for (const repo of [moved, back]) registerRepoFromCwd(repo, NOW);
    const [movedId, backId] = Object.keys(loadRegistry()) as [string, string];
    rmSync(moved, { recursive: true });
    rmSync(back, { recursive: true });
    // Both are gone when the sweep looks. Before it writes, both are back.
    beforeWrite.run = () =>
      otherProcessRegisters({ [movedId]: { toplevel: "/moved" }, [backId]: { toplevel: back } });
    beforeWrite.at = "repos.json";

    await sweep();

    expect(beforeWrite.at).toBeNull();
    expect(toplevels()).toEqual(["/moved", back]);
  });

  it("never drops a repository because git failed", async () => {
    const repo = repoNamed("one");
    registerRepoFromCwd(repo, NOW);

    standInForGit(root, "echo 'fatal: unable to read the config file' >&2; exit 128");
    expect(await sweep()).toBe(0);
    expect(toplevels(), "after git answered with an error").toEqual([repo]);

    process.env.PATH = join(root, "no-such-folder");
    expect(await sweep()).toBe(0);
    expect(toplevels(), "after git was not found").toEqual([repo]);

    restoreGit();
    expect(await sweep()).toBe(1);
  });
});

it("keeps the newest start and the newest sight of a repository when an older one is read later", () => {
  const repoId = "a".repeat(64);
  const register = (at: string, isStart: boolean): void =>
    registerRepo({ repoId, repoLabel: "repo", toplevel: join(root, "repo") }, at, undefined, { isStart });
  const times = () => {
    const { startedAt, lastSeenAt } = loadRegistry()[repoId]!;
    return { startedAt, lastSeenAt };
  };
  const [older, newer, newest] = ["2026-01-20T08:00:00.000Z", "2026-01-20T10:00:00.000Z", "2026-01-20T11:00:00.000Z"];
  register(newer, true);
  register(older, true);
  expect(times()).toEqual({ startedAt: newer, lastSeenAt: newer });
  register(newest, false);
  expect(times()).toEqual({ startedAt: newer, lastSeenAt: newest });
  register(newest, true);
  expect(times()).toEqual({ startedAt: newest, lastSeenAt: newest });
});
