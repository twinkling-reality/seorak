/**
 * What `seorak status` reads of the daemon itself: whether it still runs, and
 * whether its files were replaced after it started.
 */
import { chmodSync, utimesSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { acquireDaemonLease, resolveCollectorLifecyclePaths } from "../src/collector-lifecycle.ts";
import { beatText } from "../src/heartbeat.ts";
import { openLocalHistory } from "../src/local-store/schema.ts";
import { useCliHome } from "./support/cli-home.ts";

const service = vi.hoisted(() => ({ daemon: null as string | null }));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "darwin",
}));

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "loaded" }),
  launchdServiceLoaded: () => true,
  servicedDaemonProgram: () => service.daemon,
  stopLaunchdService: () => ({ stopped: true, attempted: false }),
}));

const { at, write, seorak } = useCliHome();
const later = () => new Promise((resolve) => setTimeout(resolve, 20));

it("names a daemon that ended, and one that is older than its files", async () => {
  write("Library/LaunchAgents/app.seorak.collector.plist", "");
  write("lib/dist/daemon.mjs", "");
  service.daemon = at("lib/dist/daemon.mjs");
  write(".seorak/heartbeat", String(Date.now()));
  await later();
  const release = acquireDaemonLease(resolveCollectorLifecyclePaths(at(".seorak")));
  const running = await seorak("status");
  expect(running.out).toContain("✓ daemon: alive");
  expect(running.out).toContain("• local: no history on this machine yet");

  await later();
  chmodSync(at("lib/dist/daemon.mjs"), 0o600); // the same file with another mode is no update
  expect((await seorak("status")).out).toContain("✓ daemon: alive");
  write("lib/dist/daemon.mjs", "// new");
  expect((await seorak("status")).out).toContain("✘ daemon: started before Seorak was updated");

  release();
  expect((await seorak("status")).out).toContain("• daemon: not running");
});

it("does not call a daemon wedged that has just started and has not written its first beat", async () => {
  write("Library/LaunchAgents/app.seorak.collector.plist", "");
  service.daemon = null;
  const hourAgo = new Date(Date.now() - 3_600_000);
  write(".seorak/heartbeat", String(hourAgo.getTime()));
  utimesSync(at(".seorak/heartbeat"), hourAgo, hourAgo);
  const release = acquireDaemonLease(resolveCollectorLifecyclePaths(at(".seorak")));
  const starting = await seorak("status");
  release();
  expect(starting.out).toContain("• daemon: starting");
  expect(starting.out).not.toContain("wedged");
  // Without a daemon that has just started, the old beat of a loaded service stays an error.
  expect((await seorak("status")).out).toContain("wedged");
});

it("does not call the history complete when the daemon ended in the middle of an import", async () => {
  write(".seorak/heartbeat", beatText({ writtenMs: Date.now(), importedPercent: 40 }));
  openLocalHistory(at(".seorak")).close();
  const { out } = await seorak("status");
  expect(out).toContain("• local: part of the earlier events is not in the history yet. The daemon goes on with them when it runs");
  expect(out).not.toContain("complete history");
});
