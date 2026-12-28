/** A profile that could not be connected fails the command, also when another one could be. */
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  stopLaunchdService: vi.fn(),
}));

const { at, write, seorak } = useCliHome();

describe("connecting profiles of which one has a broken settings file", () => {
  it.each([
    [["connect-all"]],
    [["connect-all", "--json"]],
    [["discover", "--connect-all"]],
    [["discover", "--connect-all", "--json"]],
  ])("`accounts %s` names it and ends with 1", async (args) => {
    write(".claude-good/settings.json", "{}");
    write(".claude-broken/settings.json", "{ not json");
    const { code, out, err } = await seorak("accounts", ...args);
    expect(`${out}\n${err}`).toContain(at(".claude-broken"));
    if (args.includes("--json")) expect(JSON.parse(out).errors).toHaveLength(1);
    else expect(err).toContain(at(".claude-broken"));
    expect(out).toContain(at(".claude-good"));
    expect(code).toBe(1);
  });

  it("does not say that every profile is up to date", async () => {
    write(".claude-broken/settings.json", "{ not json");
    await seorak("accounts", "connect-all");
    expect((await seorak("accounts", "connect-all")).out).not.toContain("up to date");
  });
});

it("a profile whose folder is gone is said to be gone, with no command that would make it anew", async () => {
  mkdirSync(at(".claude-work"));
  await seorak("setup", "--no-service");
  expect((await seorak("accounts", "add", "work", "--dir", at(".claude-work"))).code).toBe(0);
  expect((await seorak("accounts")).out).toContain("launch: CLAUDE_CONFIG_DIR");
  renameSync(at(".claude-work"), at("moved"));
  expect((await seorak("accounts", "rename", "work", "Max $200")).code).toBe(0);
  const { out } = await seorak("accounts");
  expect(out).toContain("its folder is not there any more. Run `seorak accounts remove 'Max $200'` to forget it. If you moved it, then run `seorak accounts add --dir` with the new folder.");
  expect(out).not.toContain("CLAUDE_CONFIG_DIR");
  expect(out).not.toContain("hooks 0/8");
  symlinkSync(".claude-work", at(".claude-work")); // cannot be looked at, which ends no list
  expect(await seorak("accounts")).toMatchObject({ code: 0, out: expect.stringContaining("Max $200 [claude-code]") });
  expect((await seorak("accounts", "remove", "Max $200")).code).toBe(0);
});

it("says that an account over a damaged settings file is registered without hooks", async () => {
  write(".claude-work/settings.json", "{ not json");
  await seorak("setup", "--no-service");
  const { code, err } = await seorak("accounts", "add", "work", "--dir", at(".claude-work"));
  expect(code).toBe(1);
  expect(err).toMatch(
    /^The account is registered, but its hooks could not be written: .*settings\.json is not valid JSON .*[^.]\. Repair the file and run `seorak accounts add` again\.$/,
  );
  expect((await seorak("accounts")).out).toContain("work [claude-code]");
  write(".claude-work/settings.json", "{}");
  expect((await seorak("accounts", "add", "work", "--dir", at(".claude-work"))).code).toBe(0);
});
