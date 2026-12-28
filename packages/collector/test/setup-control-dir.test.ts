/** Both service files that setup writes carry the lifecycle directory of its own shell. */
import { existsSync, mkdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: () => ({ status: 0, stdout: "", stderr: "" }),
}));
vi.mock("../src/cli/args.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/cli/args.ts")>()),
  isMac: () => true,
}));
vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "loaded" }),
  launchdServiceLoaded: () => true,
  stopLaunchdService: () => ({ stopped: true, attempted: false }),
}));

const { at, read, seorak } = useCliHome();

describe("setup with SEORAK_CONTROL_DIR", () => {
  it.each([
    ["set", true],
    ["not set", false],
  ])("%s", async (_name, set) => {
    if (!set) vi.stubEnv("SEORAK_CONTROL_DIR", undefined);
    await seorak("setup");
    for (const label of ["app.seorak.collector", "app.seorak.actions"]) {
      const plist = read(`Library/LaunchAgents/${label}.plist`);
      expect(plist).toContain(`<string>${at(".seorak")}</string>`);
      expect(plist.includes(`<string>${at("control")}</string>`)).toBe(set);
    }
  });
});

it("ends with a sentence and no hooks over a connection.json that cannot be read", async () => {
  // Fails to be read like a file of another user, also for a test that runs as root.
  mkdirSync(at(".seorak/connection.json"), { recursive: true });
  const key = (kind: string) => `srk${kind}_${"1".repeat(32)}`;
  const { code, err } = await seorak(
    "setup", "--no-service", "--worker-url", "https://worker.example", "--ingest-key", key("i"), "--read-key", key("r"),
  );
  expect(code).toBe(1);
  expect(err).toContain("✘ collector setup failed: connection.json cannot be read right now, so nothing was saved");
  expect(err).not.toContain("    at ");
  expect(existsSync(at(".claude/settings.json"))).toBe(false);
});
