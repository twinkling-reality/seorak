/**
 * Connecting accounts before the first setup, with a state folder of one's own. The hooks it
 * binds record at once, so by the time of setup the folder can hold more than the accounts.
 */
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { claimCollectorState, planCollectorPurge, resolveCollectorLifecyclePaths } from "../src/collector-lifecycle.ts";
import { useCliHome } from "./support/cli-home.ts";

const { at, write, seorak } = useCliHome();
const paths = () => resolveCollectorLifecyclePaths(at("state"));

it.each([
  [["connect-all", "--no-hooks"]],
  [["discover", "--connect-all", "--no-hooks"]],
  [["add", "work", "--dir", "~/.claude-work", "--no-hooks"]],
])("`accounts %s` makes a folder that setup and a purge accept", async (args) => {
  vi.stubEnv("SEORAK_DIR", at("state"));
  mkdirSync(at(".claude-work"));
  expect((await seorak("accounts", ...args)).code).toBe(0);
  write("state/events.jsonl", ""); // what a hook bound by the command writes next
  expect(() => claimCollectorState(paths())).not.toThrow();
  expect(() => planCollectorPurge(paths())).not.toThrow();
});

it("does not claim a folder that holds something already", async () => {
  vi.stubEnv("SEORAK_DIR", at("state"));
  mkdirSync(at(".claude-work"));
  write("state/notes.txt", "mine");
  await seorak("accounts", "connect-all", "--no-hooks");
  expect(readdirSync(at("state"))).toContain("notes.txt");
  expect(existsSync(paths().owner)).toBe(false);
  expect(() => claimCollectorState(paths())).toThrow(/refusing to claim non-empty/);
});

it.each([
  ["no folder", ["add", "work"]],
  ["a word that is no name", ["add", "off", "--dir", "~/.claude-work"]],
  ["an unknown agent", ["add", "work", "--dir", "~/.claude-work", "--agent", "nobody"]],
  ["an unknown agent for all", ["connect-all", "--agent", "nobody"]],
])("makes no folder for a command that names %s", async (_, args) => {
  vi.stubEnv("SEORAK_DIR", at("state"));
  mkdirSync(at(".claude-work"));
  const code = await seorak("accounts", ...args).then((result) => result.code, () => 1);
  expect(code).toBe(1);
  expect(existsSync(at("state"))).toBe(false);
});
