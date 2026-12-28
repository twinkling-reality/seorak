/**
 * `seorak status` with a file that the credit for commits needs and that cannot be read or written. The
 * daemon waits then, so that nothing in it is lost, and this is where a person reads why no
 * session is credited.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { saveWatchState } from "../src/commit-watcher.ts";
import { RepoSweep } from "../src/repo-sweep.ts";
import type { AttributionPending } from "../src/survival.ts";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "linux",
}));

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "absent" }),
  launchdServiceLoaded: () => false,
}));

const { at, seorak } = useCliHome();

it.each([
  { file: "commit-watch.json", other: "ledger.json" },
  { file: "ledger.json", other: "commit-watch.json" },
  { file: "ledger.previous.json", other: "commit-watch.json" },
])("fails while $file cannot be read, names it, and leaves the rest as it is", async ({ file, other }) => {
  await seorak("setup", "--no-service");
  expect((await seorak("status")).out).not.toContain("credit:");

  // Fails to be read like a file of another user, also for a test that runs as root.
  const path = at(`.seorak/${file}`);
  mkdirSync(path);
  const unreadable = await seorak("status");
  expect(unreadable.code).toBe(1);
  expect(unreadable.out).toContain(
    `✘ credit: ${path} cannot be read, so new commits can go without credit until it can. Check its owner and permissions`,
  );
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  await new RepoSweep().tick();
  expect(said.mock.calls.join()).toContain("attribution sweep failed");
  expect(existsSync(at(`.seorak/${other}`))).toBe(false);

  rmSync(path, { recursive: true });
  expect((await seorak("status")).code).toBe(0);
});

it.each(["commit-watch.json", "ledger.json"])("names %s when a newer version wrote it, and leaves it", async (file) => {
  await seorak("setup", "--no-service");
  const path = at(`.seorak/${file}`);
  writeFileSync(path, '{"version":3}');
  const status = await seorak("status");
  expect(status.code).toBe(1);
  expect(status.out).toContain(`✘ credit: ${path} is from a newer Seorak, so new commits go without credit. Install the newest version and run its setup`);
  expect(readFileSync(path, "utf8")).toBe('{"version":3}');
});

it("leaves a damaged file to the daemon", async () => {
  await seorak("setup", "--no-service");
  const files = ["commit-watch.json", "ledger.json"].map((file) => at(`.seorak/${file}`));
  for (const path of files) writeFileSync(path, "{cut");
  expect((await seorak("status")).code).toBe(0);
  for (const path of files) expect(readFileSync(path, "utf8")).toBe("{cut");
  expect(readdirSync(at(".seorak")).filter((name) => name.includes(".unusable-"))).toEqual([]);
});

it("does not name the older checkpoint while the newer one is whole", async () => {
  await seorak("setup", "--no-service");
  writeFileSync(at(".seorak/ledger.json"), '{"version":2,"agents":{},"touches":{}}');
  mkdirSync(at(".seorak/ledger.previous.json"));
  expect((await seorak("status")).code).toBe(0);
});

it.each(["commit-watch.json", "ledger.json"])("names what keeps %s from being written, and leaves it", async (file) => {
  await seorak("setup", "--no-service");
  // Cannot be opened for writing, also by a test that runs as root.
  const path = at(`.seorak/${file}.tmp`);
  mkdirSync(path);
  const status = await seorak("status");
  expect(status.code).toBe(1);
  expect(status.out).toContain(
    `✘ credit: ${path} cannot be written, so new commits go without credit until it can. Check its owner and permissions`,
  );
  expect(existsSync(path)).toBe(true);
  rmSync(path, { recursive: true });
  expect((await seorak("status")).code).toBe(0);
});

it.each(["one.json", "one.json.tmp"])("names a survival record %s that credit has waited for", async (file) => {
  await seorak("setup", "--no-service");
  const path = at(`.seorak/survival/${file}`);
  mkdirSync(path, { recursive: true });
  expect((await seorak("status")).code).toBe(0);
  const pending: AttributionPending = {
    version: 2,
    sessionId: "one",
    agent: "claude-code",
    repoId: "a".repeat(64),
    repoLabel: "atlas",
    toplevel: at("atlas"),
    branch: null,
    commits: [{ sha: "b".repeat(40), added: 1, contested: 0, files: [{ path: "a.txt", added: 1 }] }],
    lastCommitAt: Date.now(),
  };
  saveWatchState({ version: 1, repos: {}, owed: [pending] });
  const status = await seorak("status");
  expect(status.code).toBe(1);
  expect(status.out).toContain(`✘ credit: ${path} cannot be written`);
  expect(status.out).toContain("• credit: 1 session has credit that is kept and waits for that");
  rmSync(path, { recursive: true });
  expect((await seorak("status")).code).toBe(0);
});

it.skipIf(process.getuid?.() === 0).each([".seorak", ".seorak/survival"])(
  "names the folder %s once when nothing can be written in it",
  async (name) => {
    await seorak("setup", "--no-service");
    const folder = at(name);
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o500);
    const { out } = await seorak("status");
    chmodSync(folder, 0o700);
    expect(out.split(`✘ credit: ${folder} cannot be written`)).toHaveLength(2);
  },
);
