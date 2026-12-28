/** `accounts poll` says why it changed nothing for an account without quota polling. */
import { describe, expect, it, vi } from "vitest";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  launchdServiceLoaded: () => false,
}));

const { at, write, seorak } = useCliHome();

describe("seorak accounts poll for a Codex account", () => {
  it.each([[[]], [["--json"]]])("ends with 1 and the reason, given %j", async (json) => {
    write(".codex-x/auth.json", "{}");
    await seorak("accounts", "add", "CX", "--dir", at(".codex-x"), "--agent", "codex");
    const { code, out, err } = await seorak("accounts", "poll", "on", "CX", ...json);
    expect(err).toBe("✘ CX was not changed: quota polling is for Claude Code accounts, and this one is codex.");
    expect(out).toBe("");
    expect(code).toBe(1);
  });

  it("turns it off without an error, because it is off", async () => {
    write(".codex-x/auth.json", "{}");
    await seorak("accounts", "add", "CX", "--dir", at(".codex-x"), "--agent", "codex");
    const { code, out } = await seorak("accounts", "poll", "off", "CX");
    expect(out).toBe("CX: quota polling is for Claude Code accounts, and this one is codex. It is off already.");
    expect(code).toBe(0);
  });
});
