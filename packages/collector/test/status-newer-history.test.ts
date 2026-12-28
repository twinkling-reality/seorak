/** `seorak status` after a step back to a version that cannot open the history. */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { recordCaptureFailure } from "../src/capture-failure.ts";
import { resolveEventLogPathContext } from "../src/paths.ts";
import * as schema from "../src/local-store/schema.ts";
import { localHistoryState, openLocalHistory } from "../src/local-store/schema.ts";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "absent" }),
  launchdServiceLoaded: () => false,
}));

const { at, seorak, write } = useCliHome();
const NEWER = "this history is from a newer Seorak, and this version cannot read or add to it. Install the newest version and run its setup";

async function stepBack(): Promise<void> {
  await seorak("setup", "--no-service");
  const database = new DatabaseSync(at(".seorak/history.sqlite"));
  database.exec("PRAGMA user_version = 9999");
  database.close();
  expect(localHistoryState(at(".seorak"))).toBe("newer");
}

describe("a history that a newer Seorak upgraded", () => {
  it("fails status before any hook has run, and says what to do", async () => {
    await stepBack();
    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).toContain(`✘ history: ${NEWER}`);
    expect(status.out).not.toContain("complete history on this machine");
  });

  it("does not send the reader to permissions and free space once a hook has failed", async () => {
    await stepBack();
    await recordCaptureFailure(resolveEventLogPathContext(), "hook-failed");
    const { out } = await seorak("status");
    expect(out).toContain("because a hook failed");
    expect(out).not.toContain("free space");
  });

  it.each([
    [], ["accounts", "list"], ["ask", "what ran today"], ["capacity"], ["chat"], ["emit"], ["fleet"],
    ["local", "report"], ["local", "dashboard"], ["mcp", "setup"], ["preflight"], ["reclaim"],
    ["scoreboard"], ["verify"],
  ])("is refused by `seorak %s %s`, in the same words", async (...args) => {
    await stepBack();
    const words = args.filter((arg) => arg !== undefined);
    expect(await seorak(...words)).toEqual({ code: 1, out: "", err: `✘ ${NEWER}.` });
  });

  it.each([["fleet"], ["verify"], ["local", "report"]])("is refused as JSON by `seorak %s %s`", async (...args) => {
    await stepBack();
    const { code, out, err } = await seorak(...args.filter((arg) => arg !== undefined), "--json");
    expect({ code, err }).toEqual({ code: 1, err: "" });
    expect(JSON.parse(out)).toEqual({ error: "unsupported_schema_version", message: `${NEWER}.` });
  });

  it("is refused in the same way when it could not be read before the command opened it", async () => {
    await stepBack();
    const state = vi.spyOn(schema, "localHistoryState").mockReturnValue("unknown");
    expect((await seorak("fleet")).err).toContain(`✘ ${NEWER}`);
    state.mockRestore();
  });

  it.each(["setup", "init"])("keeps `seorak %s` from binding the hooks to a version that records nothing", async (command) => {
    await stepBack();
    write(".claude/settings.json", "{}");
    expect(await seorak(command, "--no-service")).toEqual({ code: 1, out: "", err: `✘ ${NEWER}.` });
    expect(readFileSync(at(".claude/settings.json"), "utf8")).toBe("{}");
  });

  it("says the same where the history is opened", async () => {
    await stepBack();
    expect(() => openLocalHistory(at(".seorak"))).toThrow(NEWER);
    expect((await seorak("setup", "--no-service")).err).toContain(NEWER);
  });
});
