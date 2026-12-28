/**
 * What `seorak status` says when a purge keeps the hooks from recording. They
 * end quietly then, so nothing else shows that events are dropped.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { acquireDaemonLease, beginCollectorPurge, resolveCollectorLifecyclePaths } from "../src/collector-lifecycle.ts";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "absent" }),
  launchdServiceLoaded: () => false,
  stopLaunchdService: () => ({ stopped: true, attempted: false }),
}));

const { at, seorak } = useCliHome();
const HOOK = fileURLToPath(new URL("../bin/hook-session-start.mjs", import.meta.url));

function captures(sessionId: string): boolean {
  const input = { session_id: sessionId, cwd: at(""), hook_event_name: "SessionStart", source: "startup" };
  const hook = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: "utf8" });
  expect(hook.status).toBe(0);
  const log = at(".seorak/events.jsonl");
  return existsSync(log) && spawnSync("grep", ["-q", sessionId, log]).status === 0;
}

describe("status after a purge", () => {
  it("does not come to that while a daemon runs that a purge cannot stop", async () => {
    await seorak("setup", "--no-service");
    const release = acquireDaemonLease(resolveCollectorLifecyclePaths(at(".seorak")));
    const refused = await seorak("uninstall", "--purge");
    release();
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("a foreground collector daemon is still running");
    expect(refused.err).toContain("nothing was purged, and capture goes on. Stop the daemon, then run `seorak uninstall --purge` again.");
    expect(captures("still")).toBe(true);
  });

  it("fails while the purge is not finished, and passes after purge and setup", async () => {
    await seorak("setup", "--no-service");
    expect(captures("before")).toBe(true);
    const paths = resolveCollectorLifecyclePaths(at(".seorak"));
    beginCollectorPurge(paths);
    const release = acquireDaemonLease(paths);

    const refused = await seorak("uninstall", "--purge");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("An earlier purge is unfinished, and hooks record nothing until it is done");
    expect(captures("dropped")).toBe(false);
    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).toContain("✓ hooks: 8/8 bound");
    expect(status.out).toContain("✘ capture: off, because a purge began and did not finish");
    expect(status.out).not.toContain("all critical checks pass");

    release();
    const purged = await seorak("uninstall", "--purge");
    expect(purged.code).toBe(0);
    expect(purged.err).not.toContain("hooks record nothing");
    expect((await seorak("status")).out).toContain("✘ capture: off since the last purge");
    expect((await seorak("setup", "--no-service")).code).toBe(0);
    expect((await seorak("status")).out).not.toContain("capture: off");
    expect(captures("after")).toBe(true);
  });

  it("fails when the record cannot be read", async () => {
    await seorak("setup", "--no-service");
    const { lifecycle } = resolveCollectorLifecyclePaths(at(".seorak"));
    mkdirSync(join(lifecycle, ".."), { recursive: true });
    writeFileSync(lifecycle, "{ broken");
    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).toContain("✘ capture: the collector's lifecycle record cannot be read");
  });
});
