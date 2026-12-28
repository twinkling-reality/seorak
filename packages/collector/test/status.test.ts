/**
 * status.test.ts — the status command's PURE report builder, the codex evaluator, and
 * the (fetch-injected) worker probe. The report is asserted as rendered lines
 * because the lines ARE the product surface: glyph tier (✓/✘ critical, •
 * informational), remedy-on-every-✘, and the exit verdict.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { servicedDaemonProgram } from "../src/launchd.ts";
import {
  evaluateRuntime,
  buildStatusReport,
  evaluateCaptureSwitch,
  evaluateCodex,
  evaluateEventsLog,
  readEventsLog,
  evaluateHeartbeat,
  evaluateHooks,
  evaluateService,
  probeWorker,
  probeWorkerIngestAuthority,
  type StatusReportInput,
} from "../src/status.ts";
import type {
  ManagedSyncBacklog,
  ManagedSyncCoverage,
  ManagedSyncErrorReason,
  ManagedSyncState,
} from "@seorak/types/data-plane";
import { SEORAK_EVENTS } from "../src/install.ts";
import { SHIPPING_STATUS_SCHEMA_VERSION, type ShippingStatusSnapshot } from "../src/shipping-status.ts";

const N = SEORAK_EVENTS.length;

/** A fully healthy input; tests override single legs. */
function healthy(): StatusReportInput {
  const nowMs = Date.now();
  return {
    nowMs,
    settingsPath: "/home/u/.claude/settings.json",
    settingsValid: true,
    hooks: { ok: true, present: [...SEORAK_EVENTS], missing: [] },
    staleHookPaths: [],
    service: evaluateService(true, true, true),
    platformName: "darwin",
    label: "app.seorak.collector",
    heartbeat: evaluateHeartbeat(nowMs - 3_000, nowMs),
    connected: true,
    workerUrl: "https://w.example",
    worker: { ok: true, status: 200, authRejected: false },
    ingest: { ok: true, status: 400, authRejected: false },
    localPlaneUrl: "http://127.0.0.1:4317/dashboard",
    shipping: {
      kind: "current",
      snapshot: {
        schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION,
        state: "caught-up",
        updatedAt: new Date(nowMs).toISOString(),
        consecutiveFailures: 0,
      },
    },
    rejections: { kind: "current", generation: 3, count: 0 },
    captureFailure: { kind: "missing" },
    events: evaluateEventsLog(nowMs - 1_000, nowMs),
    codex: "tailing",
    codexRoot: "/home/u/.codex/sessions",
  };
}

function managedSnapshot(state: "caught-up" | "blocked", updatedAt: string): ShippingStatusSnapshot {
  const said = { schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION, updatedAt } as const;
  return state === "caught-up"
    ? { ...said, state, consecutiveFailures: 0, route: "managed" }
    : { ...said, state, consecutiveFailures: 1 };
}

describe("repositories the resource scan skipped", () => {
  it("get one line, which fails nothing", () => {
    expect(buildStatusReport(healthy()).lines.join("\n")).not.toContain("• resources:");
    const { lines, ok } = buildStatusReport({ ...healthy(), skippedRepositories: "The last resource scan skipped 2 repositories." });
    expect(lines).toContain("• resources: The last resource scan skipped 2 repositories.");
    expect(ok).toBe(buildStatusReport(healthy()).ok);
  });
});

describe("evaluateRuntime and the plist it reads", () => {
  const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>app.seorak.collector</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/opt/homebrew/lib/node_modules/seorak/dist/daemon.mjs</string>
  </array>
</dict></plist>`;

  it("reads the daemon entry by what it is, not by its position", () => {
    expect(servicedDaemonProgram("/p.plist", () => PLIST)).toBe(
      "/opt/homebrew/lib/node_modules/seorak/dist/daemon.mjs",
    );
  });

  it("says nothing rather than guessing when the plist cannot be read", () => {
    expect(
      servicedDaemonProgram("/p.plist", () => {
        throw new Error("gone");
      }),
    ).toBeNull();
  });

  it("flags a daemon installed under a directory the OS may reclaim", () => {
    // The real one: an install test in a session scratchpad became the service.
    const check = evaluateRuntime({
      daemonPath:
        "/private/tmp/claude-501/abc/scratchpad/installtest/node_modules/seorak/dist/daemon.mjs",
      daemonVersion: "0.1.0",
      cliVersion: "0.1.1",
    });
    expect(check.ephemeral).toBe(true);
  });

  it("does not flag a durable install, even one pinned to another version", () => {
    const check = evaluateRuntime({
      daemonPath: "/opt/homebrew/lib/node_modules/seorak/dist/daemon.mjs",
      daemonVersion: "0.1.0",
      cliVersion: "0.1.1",
    });
    expect(check.ephemeral).toBe(false);
  });

  it("fails the run and names the path when the daemon is ephemeral", () => {
    const report = buildStatusReport({
      ...healthy(),
      runtime: evaluateRuntime({
        daemonPath: "/private/tmp/x/dist/daemon.mjs",
        daemonVersion: "0.1.0",
        cliVersion: "0.1.1",
      }),
    });
    expect(report.ok).toBe(false);
    expect(report.lines.join("\n")).toContain(
      "✘ runtime: daemon 0.1.0 runs from a temporary directory",
    );
  });

  it("notes a version split without failing, since a pin can be deliberate", () => {
    const report = buildStatusReport({
      ...healthy(),
      runtime: evaluateRuntime({
        daemonPath: "/opt/homebrew/lib/node_modules/seorak/dist/daemon.mjs",
        daemonVersion: "0.1.0",
        cliVersion: "0.1.1",
      }),
    });
    expect(report.ok).toBe(true);
    expect(report.lines.join("\n")).toContain(
      "• runtime: daemon 0.1.0 differs from this CLI 0.1.1",
    );
  });
});

function coverageIn(
  state: ManagedSyncState,
  about: { reason?: ManagedSyncErrorReason; backlog?: ManagedSyncBacklog } = {},
): Pick<ManagedSyncCoverage, "state" | "backlog" | "lastError"> {
  const at = "2026-08-12T00:00:00.000Z";
  return {
    state,
    backlog: about.backlog ?? null,
    lastError: about.reason === undefined ? null : { reason: about.reason, at, retriable: state === "paused" },
  };
}

describe("buildStatusReport — a caught-up cursor is not a delivery", () => {
  // The eight-day outage this pins: the managed plane acknowledged the local
  // mirror, the cursor reached the end of the log, and every drain returned
  // without error. `caught-up` was true about the CURSOR and said nothing about
  // whether anything reached the worker, so the check stayed green throughout.
  function withRoute(route: "worker" | "managed" | "local", managedCoverage?: ReturnType<typeof coverageIn> | null) {
    const input = healthy();
    return buildStatusReport({
      ...input,
      managedCoverage,
      shipping: {
        kind: "current",
        snapshot: {
          schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION,
          state: "caught-up",
          updatedAt: new Date(Date.parse("2026-08-12T00:00:00.000Z")).toISOString(),
          consecutiveFailures: 0,
          route,
        },
      },
    });
  }

  it("refuses the delivered wording when nothing left the machine", () => {
    const text = withRoute("local").lines.join("\n");
    expect(text).toContain(
      "• shipping: nothing delivered; complete history stays on this machine",
    );
    expect(text).not.toContain("event backlog caught up");
  });

  it.each(["caught-up", "blocked"] as const)("says of a %s sync that this computer belongs to another home", (state) => {
    const input = healthy();
    const report = buildStatusReport({
      ...input,
      connected: true,
      managedCoverage: coverageIn("current"),
      syncsWithAnotherHome: true,
      shipping: {
        kind: "current",
        snapshot: managedSnapshot(state, "2026-08-12T00:00:00.000Z"),
      },
    });
    expect(report.ok).toBe(false);
    const shipping = report.lines.filter((line) => line.includes(" shipping: "));
    expect(shipping).toEqual([
      "✘ shipping: this computer already syncs with another home, so nothing is sent to this one. Its history stays on this machine; `seorak home` lists the homes to switch back to.",
    ]);
  });

  it("names managed sync rather than implying a POST that never happens", () => {
    const text = withRoute("managed", coverageIn("current")).lines.join("\n");
    expect(text).toContain("✓ shipping: managed sync current");
    expect(text).not.toContain("event backlog caught up");
  });

  it.each<[ReturnType<typeof coverageIn> | null, string, boolean]>([
    [
      coverageIn("backfilling", { backlog: { sessions: 236, hours: 1, archives: 298 } }),
      "• shipping: managed sync under way; still to send: 236 sessions, 1 hour, 298 archives",
      true,
    ],
    [
      coverageIn("paused", { reason: "capacity", backlog: { sessions: 0, hours: 0, archives: 2 } }),
      "• shipping: managed sync incomplete, because the archive allowance is spent or the service is busy; still to send: 2 archives",
      true,
    ],
    [
      coverageIn("paused", { reason: "network", backlog: { sessions: 1, hours: 0, archives: 0 } }),
      "• shipping: managed sync paused, because the worker could not be reached; still to send: 1 session",
      true,
    ],
    [
      coverageIn("blocked", { reason: "authority", backlog: { sessions: 0, hours: 0, archives: 0 } }),
      "• shipping: managed sync is off, because no plan that covers it is known. The complete history stays on this machine",
      true,
    ],
    [
      // Offline once, and then the plan ended.
      { ...coverageIn("blocked"), lastError: { reason: "network", at: "2026-08-12T00:00:00.000Z", retriable: true } },
      "• shipping: managed sync is off, because no plan that covers it is known. The complete history stays on this machine",
      true,
    ],
    [
      coverageIn("blocked", { reason: "protocol", backlog: { sessions: 3, hours: 2, archives: 0 } }),
      "✘ shipping: managed sync is blocked, because the worker refuses what is sent; still to send: 3 sessions, 2 hours",
      false,
    ],
    [
      coverageIn("recovery"),
      "• shipping: managed service has ended; nothing more is sent. The complete history stays on this machine",
      true,
    ],
    [
      coverageIn("deleted"),
      "• shipping: the managed copy was deleted. The complete history stays on this machine",
      true,
    ],
    [
      coverageIn("not-connected"),
      "• shipping: managed sync has taken nothing yet",
      true,
    ],
    [null, "• shipping: the state of managed sync could not be read", true],
  ])("calls managed sync current only when it is, case %#", (coverage, line, ok) => {
    const report = withRoute("managed", coverage);
    expect(report.lines.find((each) => each.includes("shipping:"))).toBe(line);
    expect(report.ok).toBe(ok);
  });

  it.each<[ReturnType<typeof coverageIn> | undefined, "retrying" | "blocked", string]>([
    [
      coverageIn("paused", { reason: "service-unavailable", backlog: { sessions: 1, hours: 0, archives: 0 } }),
      "retrying",
      "• shipping: managed sync paused, because the worker is unavailable; still to send: 1 session. The next try is due in 30s.",
    ],
    [
      coverageIn("blocked", { reason: "protocol", backlog: { sessions: 1, hours: 1, archives: 0 } }),
      "blocked",
      "✘ shipping: managed sync is blocked, because the worker refuses what is sent; still to send: 1 session, 1 hour. The next try is due in 30s.",
    ],
    [
      coverageIn("blocked", { reason: "local-state", backlog: { sessions: 1, hours: 0, archives: 0 } }),
      "blocked",
      "✘ shipping: managed sync is blocked, because the sync state on this computer needs repair; still to send: 1 session. The next try is due in 30s.",
    ],
    [undefined, "retrying", "• shipping: backlog retry in 30s after HTTP 503"],
  ])("says why managed sync does not get through, case %#", (managedCoverage, state, line) => {
    const input = healthy();
    const report = buildStatusReport({
      ...input,
      managedCoverage,
      shipping: {
        kind: "current",
        snapshot: {
          schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION,
          state,
          updatedAt: new Date(input.nowMs).toISOString(),
          consecutiveFailures: 1,
          nextRetryAt: new Date(input.nowMs + 30_000).toISOString(),
          httpStatus: 503,
        },
      },
    });
    expect(report.lines.find((each) => each.includes("shipping:"))).toBe(line);
    expect(report.ok).toBe(state === "retrying");
  });

  it("still says to check the ingest key when managed sync is refused for it", () => {
    const input = healthy();
    const report = buildStatusReport({
      ...input,
      managedCoverage: coverageIn("blocked", { reason: "protocol", backlog: { sessions: 1, hours: 0, archives: 0 } }),
      shipping: {
        kind: "current",
        snapshot: {
          schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION,
          state: "blocked",
          updatedAt: new Date(input.nowMs).toISOString(),
          consecutiveFailures: 1,
          nextRetryAt: new Date(input.nowMs + 30_000).toISOString(),
          httpStatus: 401,
        },
      },
    });
    expect(report.lines.find((each) => each.includes("shipping:"))).toContain("(HTTP 401)");
    expect(report.lines.find((each) => each.includes("shipping:"))).toContain("Check the ingest key");
  });

  it("keeps the delivered wording for the route that actually posts", () => {
    expect(withRoute("worker").lines.join("\n")).toContain(
      "✓ shipping: event backlog caught up",
    );
  });
});

describe("buildStatusReport — healthy", () => {
  const report = buildStatusReport(healthy());
  it("passes and says so", () => {
    expect(report.ok).toBe(true);
    expect(report.lines.at(-1)).toBe("✅ all critical checks pass");
  });
  it("renders every critical line with ✓ and the codex/events tiers", () => {
    const text = report.lines.join("\n");
    expect(text).toContain(`✓ hooks: ${N}/${N} bound`);
    expect(text).toContain("✓ service: launchd loaded (app.seorak.collector)");
    expect(text).toContain("✓ daemon: alive");
    expect(text).toContain("✓ worker reads: https://w.example reachable");
    expect(text).toContain("✓ worker ingest: authority accepted");
    expect(text).toContain("✓ shipping: event backlog caught up");
    expect(text).toContain(
      "• capture contract: no rejected records in current log generation 3",
    );
    expect(text).toContain(
      "• capture continuity: no hook capture gaps recorded",
    );
    expect(text).toContain("• codex: tailing /home/u/.codex/sessions");
    expect(text).toContain("✓ events: log fresh");
  });
});

describe("buildStatusReport — hooks leg", () => {
  it("missing events fail with the exact gap and the init remedy", () => {
    const input = healthy();
    input.hooks = { ok: false, present: SEORAK_EVENTS.slice(1), missing: [SEORAK_EVENTS[0]!] };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    const line = report.lines.find((l) => l.startsWith("✘ hooks"))!;
    expect(line).toContain(`${N - 1}/${N} bound`);
    expect(line).toContain(`missing ${SEORAK_EVENTS[0]}`);
    expect(line).toContain("seorak setup");
  });
  it("stale script paths fail even with every hook bound (moved checkout)", () => {
    const input = healthy();
    input.staleHookPaths = [{ event: "SessionStart", path: "/old/checkout/bin/hook-session-start.mjs" }];
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    const line = report.lines.find((l) => l.startsWith("✘ hooks"))!;
    expect(line).toContain("/old/checkout/bin/hook-session-start.mjs");
    expect(line).toContain("re-point");
  });
  it("unparseable settings fail with the path named", () => {
    const input = healthy();
    input.settingsValid = false;
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    expect(report.lines.find((l) => l.startsWith("✘ hooks"))).toContain(input.settingsPath);
  });
  // Version-scoped runtime dirs made "the script exists" stop meaning "the
  // script is current": nothing prunes the old one, so an upgrade could leave
  // hooks on the previous build while the service ran the new one. Existence
  // alone reported every hook healthy the whole time.
  it("hooks that exist but belong to another install fail with every hook bound", () => {
    const input = healthy();
    input.skewedHookPaths = [
      {
        event: "SessionStart",
        path: "/home/u/.seorak/runtime/0.1.2/node_modules/seorak/dist/hook-session-start.mjs",
      },
    ];
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    const line = report.lines.find((l) => l.startsWith("✘ hooks"))!;
    expect(line).toContain("runtime/0.1.2");
    expect(line).toContain("different install than the service");
    expect(line).toContain("re-point");
  });
  // An npx on-ramp puts nothing on PATH, so a checklist that says `seorak …` is
  // a dead end for exactly the install most likely to be reading it.
  it("names the command this reader can actually run", () => {
    const input = healthy();
    input.hooks = { ok: false, present: [], missing: [...SEORAK_EVENTS] };
    input.invocation = "npx seorak";
    const line = buildStatusReport(input).lines.find((l) => l.startsWith("✘ hooks"))!;
    expect(line).toContain("npx seorak setup");
  });
});

describe("buildStatusReport — service and daemon legs", () => {
  it("non-mac is informational, not a failure", () => {
    const input = healthy();
    input.service = evaluateService(false, false, false);
    input.platformName = "linux";
    const report = buildStatusReport(input);
    expect(report.ok).toBe(true);
    expect(report.lines.find((l) => l.includes("service"))).toMatch(/^• service: N\/A on linux/);
  });
  it("missing plist and unloaded plist carry distinct remedies", () => {
    const a = healthy();
    a.service = evaluateService(false, false, true);
    expect(buildStatusReport(a).lines.join("\n")).toContain("✘ service: not installed. Run `seorak setup`.");
    const b = healthy();
    b.service = evaluateService(true, false, true);
    expect(buildStatusReport(b).lines.join("\n")).toContain("✘ service: installed but not loaded. Run `seorak start`.");
  });
  it("absent heartbeat is informational; wedged (loaded + stale) is critical", () => {
    const absent = healthy();
    absent.heartbeat = evaluateHeartbeat(null, Date.now());
    const absentReport = buildStatusReport(absent);
    expect(absentReport.ok).toBe(true);
    expect(absentReport.lines.join("\n")).toContain("• daemon: no heartbeat yet");

    const wedged = healthy();
    wedged.heartbeat = evaluateHeartbeat(Date.now() - 10 * 60_000, Date.now());
    const wedgedReport = buildStatusReport(wedged);
    expect(wedgedReport.ok).toBe(false);
    expect(wedgedReport.lines.join("\n")).toContain("likely wedged");
    expect(wedgedReport.lines.join("\n")).toContain("launchctl kickstart");
  });
  it("a loaded service that imports is alive, and one whose last beat of an import is old is wedged", () => {
    const input = healthy();
    input.heartbeat = { ...evaluateHeartbeat(input.nowMs - 40_000, input.nowMs), importedPercent: 0 };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(true);
    expect(report.lines.join("\n")).toContain("✓ daemon: alive, importing earlier events, 0 % done");
    expect(report.lines.join("\n")).not.toContain(input.localPlaneUrl);

    input.heartbeat = { ...evaluateHeartbeat(input.nowMs - 10 * 60_000, input.nowMs), importedPercent: 40 };
    const stopped = buildStatusReport(input);
    expect(stopped.ok).toBe(false);
    expect(stopped.lines.join("\n")).toContain("likely wedged");
    expect(stopped.lines.join("\n")).not.toContain("importing");
  });
  // The heartbeat file outlives the daemon, by 90 seconds of "alive" after a stop.
  it("a fresh heartbeat of a daemon that has ended is not a running daemon", () => {
    const input = healthy();
    input.daemonRuns = false;
    const text = buildStatusReport(input).lines.join("\n");
    expect(text).toContain("• daemon: not running (last heartbeat 3s ago)");
    expect(text).toContain("• local: complete history on this machine. The daemon serves the dashboard, at http://127.0.0.1:4317/dashboard, while it runs");
    expect(text).not.toContain("alive");
    input.heartbeat = { ...input.heartbeat, importedPercent: 40 };
    expect(buildStatusReport(input).lines.join("\n")).not.toContain("import");
  });
  it("names no dashboard address while the daemon could not open its port", () => {
    const input = healthy();
    input.heartbeat = { ...input.heartbeat, dashboardIsDown: true };
    const report = buildStatusReport(input);
    const text = report.lines.join("\n");
    expect(report.ok).toBe(true);
    expect(text).toContain("• local: complete history on this machine. The dashboard is not up: the daemon could not open port 4317");
    expect(text).not.toContain(input.localPlaneUrl);
    input.daemonRuns = false;
    expect(buildStatusReport(input).lines.join("\n")).toContain("The daemon serves the dashboard, at");
  });
  it("no history is not called a complete one", () => {
    const text = buildStatusReport({ ...healthy(), hasHistory: false }).lines.join("\n");
    expect(text).toContain("• local: no history on this machine yet");
    expect(text).not.toContain("complete history on this machine");
  });
  // npm replaces the files under a running daemon. Its hooks can upgrade the
  // history then, which the old daemon cannot read, and every check passed.
  it("a daemon from before an update fails, with the restart that ends it", () => {
    const input = healthy();
    input.daemonOutdated = true;
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    expect(report.lines.join("\n")).toContain("✘ daemon: started before Seorak was updated, so the older version still runs. Run `seorak restart`.");
    input.service = evaluateService(true, false, true);
    expect(buildStatusReport(input).lines.join("\n")).not.toContain("started before");
  });
  it("stale heartbeat WITHOUT a loaded service stays informational", () => {
    const input = healthy();
    input.service = evaluateService(false, false, false); // foreground platform
    input.heartbeat = evaluateHeartbeat(Date.now() - 10 * 60_000, Date.now());
    const report = buildStatusReport(input);
    expect(report.ok).toBe(true);
    expect(report.lines.join("\n")).toContain("• daemon: heartbeat stale");
  });
});

describe("buildStatusReport — worker leg", () => {
  it("401 is 'locked', never 'unreachable', and names the key remedy", () => {
    const input = healthy();
    input.worker = { ok: false, status: 401, authRejected: true };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    const line = report.lines.find((l) => l.startsWith("✘ worker reads"))!;
    expect(line).not.toContain("unreachable");
    expect(line).toContain("401");
    expect(line).toContain("SEORAK_READ_KEY");
    expect(line).toContain("--read-key");
  });
  it("a network failure reports unreachable with the resolver remedies", () => {
    const input = healthy();
    input.worker = { ok: false, authRejected: false, error: "fetch failed" };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    const line = report.lines.find((l) => l.startsWith("✘ worker reads"))!;
    expect(line).toContain("unreachable (fetch failed)");
    expect(line).toContain("--worker-url");
  });

  it("fails when ingest authority is rejected before any delivery attempt", () => {
    const input = healthy();
    input.ingest = { ok: false, status: 401, authRejected: true };
    input.shipping = { kind: "missing" };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    const line = report.lines.find((value) =>
      value.startsWith("✘ worker ingest"),
    )!;
    expect(line).toContain("SEORAK_INGEST_KEY");
    expect(line).toContain("--ingest-key");
  });
});

describe("buildStatusReport — durable shipping leg", () => {
  it("keeps a scheduled transient retry visible without failing the install", () => {
    const input = healthy();
    input.shipping = {
      kind: "current",
      snapshot: {
        schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION,
        state: "retrying",
        updatedAt: new Date(input.nowMs).toISOString(),
        consecutiveFailures: 2,
        nextRetryAt: new Date(input.nowMs + 60_000).toISOString(),
        httpStatus: 503,
      },
    };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(true);
    expect(report.lines.join("\n")).toContain(
      "• shipping: backlog retry in 1m after HTTP 503",
    );
  });

  it("fails on a permanent worker rejection with a concrete remedy", () => {
    const input = healthy();
    input.shipping = {
      kind: "current",
      snapshot: {
        schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION,
        state: "blocked",
        updatedAt: new Date(input.nowMs).toISOString(),
        consecutiveFailures: 1,
        nextRetryAt: new Date(input.nowMs + 15 * 60_000).toISOString(),
        httpStatus: 401,
      },
    };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    const line = report.lines.find((value) => value.startsWith("✘ shipping"))!;
    expect(line).toContain("HTTP 401");
    expect(line).toContain("slow recovery probe is due in 15m");
    expect(line).toContain("ingest key");
  });

  it("names proven and legacy schema blocks without inventing worker versions", () => {
    const proven = healthy();
    proven.shipping = {
      kind: "current",
      snapshot: {
        schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION,
        state: "blocked",
        updatedAt: new Date(proven.nowMs).toISOString(),
        consecutiveFailures: 1,
        protocol: {
          code: "unsupported_schema_version",
          emittedSchemaVersion: 1,
          workerAcceptedSchemaVersions: [2],
        },
      },
    };
    expect(buildStatusReport(proven).lines.join("\n")).toContain(
      "collector emits event schema 1, but worker accepts 2",
    );

    const legacy = healthy();
    legacy.shipping = {
      kind: "current",
      snapshot: {
        schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION,
        state: "blocked",
        updatedAt: new Date(legacy.nowMs).toISOString(),
        consecutiveFailures: 1,
        protocol: {
          code: "unsupported_schema_version",
          emittedSchemaVersion: 1,
        },
      },
    };
    const line = buildStatusReport(legacy).lines.find((value) =>
      value.startsWith("✘ shipping"),
    )!;
    expect(line).toContain("did not advertise accepted versions");
    expect(line).not.toContain("worker accepts");
  });

  it("does not call managed sync current while it leaves records out", () => {
    const input = healthy();
    input.shipping = {
      kind: "current",
      snapshot: {
        schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION,
        state: "caught-up",
        updatedAt: new Date(input.nowMs).toISOString(),
        consecutiveFailures: 0,
        route: "managed",
      },
    };
    input.managedCoverage = coverageIn("current");
    expect(buildStatusReport(input).ok).toBe(true);
    input.managedCoverage = coverageIn("blocked", { reason: "local-state" });
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    expect(report.lines.find((line) => line.includes("shipping:"))).toBe(
      "✘ shipping: managed sync runs, but some local records do not fit its protocol and are not sent. They stay on this computer; the daemon log says how many.",
    );
  });

  it.each(["blocked", "caught-up"] as const)("names a damaged archive key as the cause while shipping is %s", (state) => {
    const input = healthy();
    input.shipping = {
      kind: "current",
      snapshot: managedSnapshot(state, new Date(input.nowMs).toISOString()),
    };
    input.managedCoverage = coverageIn("blocked", { reason: "local-state" });
    input.damagedArchiveKey = "/state/archive-key-v1";
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    expect(report.lines.find((line) => line.includes("shipping:"))).toBe(
      "✘ shipping: managed sync has stopped, because the archive key /state/archive-key-v1 is damaged or cannot be read. Put it back from a backup. Without one, remove the file and a new key is made, but nothing opens the archives that were sent with the old one. The history on this machine is complete.",
    );
  });

  it("says which archives a new archive key does not open, without failing", () => {
    const input = healthy();
    const before = buildStatusReport(input).lines;
    input.archiveKeyReplacedAt = "2026-12-01T08:00:00.000Z";
    const report = buildStatusReport(input);
    expect(report.ok).toBe(true);
    expect(report.lines.filter((line) => !before.includes(line))).toEqual([
      "• archive key: a new one was made at 2026-12-01T08:00:00.000Z, because the file of the old one was empty or gone. The archives sent before then open only with the old key. The history on this machine is complete.",
    ]);
  });

  it("distinguishes a fresh install from corrupt local delivery state", () => {
    const missing = healthy();
    missing.shipping = { kind: "missing" };
    expect(buildStatusReport(missing).ok).toBe(true);
    expect(buildStatusReport(missing).lines.join("\n")).toContain(
      "no delivery attempt recorded yet",
    );

    const invalid = healthy();
    invalid.shipping = { kind: "invalid" };
    expect(buildStatusReport(invalid).ok).toBe(false);
    expect(buildStatusReport(invalid).lines.join("\n")).toContain(
      "local delivery status is invalid",
    );
  });
});

describe("buildStatusReport — local event validation", () => {
  it("fails the checklist when the current generation rejected records", () => {
    const input = healthy();
    input.rejections = {
      kind: "current",
      generation: 4,
      count: 12,
    };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    const line = report.lines.find((value) =>
      value.startsWith("✘ capture contract"),
    )!;
    expect(line).toContain("12 locally captured record(s)");
    expect(line).toContain("generation 4");
    expect(line).toContain("@seorak/types");
  });

  it("fails closed when the rejection checkpoint cannot be read", () => {
    const input = healthy();
    input.rejections = { kind: "unreadable", generation: 5 };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    expect(report.lines.join("\n")).toContain(
      "rejection checkpoint for log generation 5 cannot be read",
    );
  });
});

describe("buildStatusReport — hook capture continuity", () => {
  it("fails on a durable lock-timeout marker without claiming a count", () => {
    const input = healthy();
    input.captureFailure = {
      kind: "current",
      snapshot: {
        schemaVersion: 1,
        reason: "event-log-lock-timeout",
        recordedAt: "2026-07-29T12:00:00.000Z",
      },
    };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    const line = report.lines.find((value) =>
      value.startsWith("✘ capture continuity"),
    )!;
    expect(line).toContain("one or more hook events");
    expect(line).toContain("capture-failure.json");
    expect(line).not.toContain("1 hook event");
  });

  it.each([
    ["hook-lease-failed", "were not recorded because the hook could not register"],
    // It can also fail with its event already stored, so this claims no loss.
    ["hook-failed", "may be missing from the history or the event log because a hook failed"],
  ] as const)("names a cause other than contention for %s", (reason, gap) => {
    const input = healthy();
    input.captureFailure = {
      kind: "current",
      snapshot: { schemaVersion: 1, reason, recordedAt: "2026-07-29T12:00:00.000Z" },
    };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    const line = report.lines.find((value) =>
      value.startsWith("✘ capture continuity"),
    )!;
    expect(line).toContain(`one or more hook events ${gap}`);
    expect(line).toContain("capture-failure.json");
    expect(line).not.toContain("contention");
  });

  it("fails closed on an invalid marker", () => {
    const input = healthy();
    input.captureFailure = { kind: "invalid" };
    const report = buildStatusReport(input);
    expect(report.ok).toBe(false);
    expect(report.lines.join("\n")).toContain(
      "local capture-failure marker is invalid",
    );
  });
});

describe("an events.jsonl that is a folder", () => {
  it("is not called fresh and fails the run", () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-status-log-"));
    try {
      const path = join(directory, "events.jsonl");
      mkdirSync(path);
      const input = healthy();
      input.events = readEventsLog(Date.now(), path);
      const report = buildStatusReport(input);
      expect(report.lines.join("\n")).toContain(`✘ events: ${path} is not a file, so no event can be written to it`);
      expect(report.lines.join("\n")).not.toContain("log fresh");
      expect(report.ok).toBe(false);

      rmSync(path, { recursive: true });
      expect(readEventsLog(Date.now(), path)).toMatchObject({ present: false });
      writeFileSync(path, "", "utf8");
      expect(readEventsLog(Date.now(), path)).toMatchObject({ ok: true, fresh: true });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("buildStatusReport — informational legs never flip the verdict", () => {
  it("codex off / no-root and a stale or missing events log still pass", () => {
    for (const codex of ["off", "no-root"] as const) {
      for (const events of [evaluateEventsLog(null, Date.now()), evaluateEventsLog(Date.now() - 48 * 3600_000, Date.now())]) {
        const input = healthy();
        input.codex = codex;
        input.events = events;
        const report = buildStatusReport(input);
        expect(report.ok).toBe(true);
        expect(report.lines.filter((l) => l.startsWith("✘"))).toEqual([]);
      }
    }
  });
  it("names the items of a newer Codex that were not captured, and only then", () => {
    expect(buildStatusReport(healthy()).lines.join("\n")).not.toContain("does not know");
    const input = { ...healthy(), codexUnknownItems: { TimeTravel: 2, unnamed: 1 } };
    const { lines, ok } = buildStatusReport(input);
    expect(lines.join("\n")).toContain(
      "items this version of Seorak does not know and did not capture: TimeTravel (2), unnamed (1)",
    );
    expect(ok).toBe(true);
  });

  it("codex states render their three distinct lines", () => {
    const tail = buildStatusReport(healthy()).lines.join("\n");
    expect(tail).toContain("• codex: tailing");
    const off = healthy();
    off.codex = "off";
    expect(buildStatusReport(off).lines.join("\n")).toContain("• codex: off (SEORAK_CODEX=0)");
    const missing = healthy();
    missing.codex = "no-root";
    expect(buildStatusReport(missing).lines.join("\n")).toContain("• codex: nothing at /home/u/.codex/sessions");
  });
  it("names each extra Codex root, and none when the setting is absent", () => {
    const plain = buildStatusReport(healthy()).lines.join("\n");
    expect(plain).not.toContain("also");
    const extra = healthy();
    extra.codexExtras = [
      { entry: "/home/u/.halcyonic/codex-home/sessions", roots: 1 },
      { entry: "/home/u/.halcyonic/codex-confined/*/sessions", roots: 3 },
      { entry: "/home/u/elsewhere/sessions", roots: 0 },
    ];
    const text = buildStatusReport(extra).lines.join("\n");
    expect(text).toContain("• codex: also tailing /home/u/.halcyonic/codex-home/sessions");
    expect(text).toContain("• codex: also tailing /home/u/.halcyonic/codex-confined/*/sessions (3 homes now)");
    expect(text).toContain("• codex: also watching /home/u/elsewhere/sessions (nothing there yet)");
    expect(buildStatusReport(extra).ok).toBe(true);
    extra.codex = "off";
    expect(buildStatusReport(extra).lines.join("\n")).not.toContain("also");
  });
});

describe("evaluateCaptureSwitch", () => {
  it("maps the switch, and only the off state prints", () => {
    expect(evaluateCaptureSwitch(true)).toBe("on");
    expect(evaluateCaptureSwitch(false)).toBe("off");

    // Absent (a caller built before the field) and "on" both say nothing: the
    // ✓/• lines around it already describe a capturing install.
    for (const captureSwitch of [undefined, "on" as const]) {
      const input = healthy();
      if (captureSwitch === undefined) delete input.captureSwitch;
      else input.captureSwitch = captureSwitch;
      expect(buildStatusReport(input).lines.join("\n")).not.toContain(
        "SEORAK_CAPTURE",
      );
    }
  });

  it("names the switch under the hooks line without failing the verdict", () => {
    const input = healthy();
    input.captureSwitch = "off";
    const report = buildStatusReport(input);

    // Informational: a deliberate opt-out is not a broken install.
    expect(report.ok).toBe(true);
    expect(report.lines.filter((line) => line.startsWith("✘"))).toEqual([]);

    const capture = report.lines.findIndex((line) =>
      line.startsWith("• capture: off (SEORAK_CAPTURE=0"),
    );
    const hooks = report.lines.findIndex((line) => line.startsWith("✓ hooks"));
    expect(hooks).toBeGreaterThanOrEqual(0);
    // Directly under the 6/6 line it qualifies, or the reader reconciles a
    // healthy hooks check against an events log that stopped growing.
    expect(capture).toBe(hooks + 1);
    expect(report.lines[capture]).toContain("record nothing");
  });
});

describe("evaluateCodex", () => {
  it("maps the three worlds", () => {
    expect(evaluateCodex(false, true)).toBe("off");
    expect(evaluateCodex(false, false)).toBe("off");
    expect(evaluateCodex(true, true)).toBe("tailing");
    expect(evaluateCodex(true, false)).toBe("no-root");
  });
});

describe("evaluateHooks", () => {
  it("reports every event as missing for empty settings", () => {
    const check = evaluateHooks({});
    expect(check.ok).toBe(false);
    expect(check.missing).toHaveLength(N);
  });
});

describe("probeWorker — fetch injected", () => {
  const mkFetch = (status: number): typeof fetch =>
    (async () => ({ ok: status >= 200 && status < 300, status })) as unknown as typeof fetch;

  it("200 → ok", async () => {
    expect(await probeWorker("https://w.example", undefined, mkFetch(200))).toEqual({
      ok: true,
      status: 200,
      authRejected: false,
    });
  });
  it("401/403 → authRejected, other statuses not", async () => {
    expect((await probeWorker("https://w.example", "tok", mkFetch(401))).authRejected).toBe(true);
    expect((await probeWorker("https://w.example", "tok", mkFetch(403))).authRejected).toBe(true);
    expect((await probeWorker("https://w.example", "tok", mkFetch(500))).authRejected).toBe(false);
  });
  it("sends the Bearer token and probes /live (the fast gated head) without doubling slashes", async () => {
    let seenUrl = "";
    let seenAuth: string | undefined;
    const spy: typeof fetch = (async (url: string, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = (init?.headers as Record<string, string> | undefined)?.authorization;
      return { ok: true, status: 200 } as Response;
    }) as unknown as typeof fetch;
    await probeWorker("https://w.example/", "sekrit", spy);
    expect(seenUrl).toBe("https://w.example/live");
    expect(seenAuth).toBe("Bearer sekrit");
  });
  it("maps an abort to a plain timed-out message", async () => {
    const abort: typeof fetch = (async () => {
      const e = new Error("This operation was aborted");
      e.name = "AbortError";
      throw e;
    }) as unknown as typeof fetch;
    const res = await probeWorker("https://w.example", undefined, abort);
    expect(res.error).toBe("timed out after 8s");
  });
  it("a thrown fetch resolves to unreachable with the message", async () => {
    const boom: typeof fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await probeWorker("https://w.example", undefined, boom)).toEqual({
      ok: false,
      authRejected: false,
      error: "ECONNREFUSED",
    });
  });

  it("reads a managed home that holds summaries as reachable: it knew the key and has no live view", async () => {
    const answers = (status: number, body: string) =>
      (async () => new Response(body, { status })) as unknown as typeof fetch;
    const refusal = JSON.stringify({ error: "surface unavailable on this data plane" });
    expect(await probeWorker("https://home.example", "k", answers(501, refusal))).toEqual({
      ok: true,
      status: 501,
      authRejected: false,
    });
    // Any other server that does not know the route is not a worker that answered.
    expect((await probeWorker("https://home.example", "k", answers(501, "Not Implemented"))).ok).toBe(false);
    expect((await probeWorker("https://home.example", "k", answers(500, refusal))).ok).toBe(false);
  });
});

describe("probeWorkerIngestAuthority — fetch injected", () => {
  const response = (status: number, body: unknown): Response =>
    ({
      status,
      json: async () => body,
    }) as Response;

  it("proves a correct or open ingest path with the exact no-write rejection", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const spy: typeof fetch = (async (url: string, init?: RequestInit) => {
      seen.push(init === undefined ? { url } : { url, init });
      return response(400, {
        error: "event batch rejected",
        code: "invalid_batch",
      });
    }) as typeof fetch;

    expect(
      await probeWorkerIngestAuthority(
        "https://w.example/",
        "write-secret",
        spy,
      ),
    ).toEqual({ ok: true, status: 400, authRejected: false });
    expect(seen[0]?.url).toBe("https://w.example/events");
    expect(seen[0]?.init).toMatchObject({
      method: "POST",
      body: '{"schemaVersion":1}',
      headers: {
        "content-type": "application/json",
        authorization: "Bearer write-secret",
      },
    });
  });

  it("reports a rejected ingest key separately", async () => {
    const unauthorized: typeof fetch = (async () =>
      response(401, { error: "unauthorized" })) as typeof fetch;
    expect(
      await probeWorkerIngestAuthority(
        "https://w.example",
        "wrong",
        unauthorized,
      ),
    ).toEqual({ ok: false, status: 401, authRejected: true });
  });

  it("fails closed on a non-Seorak 400 or a surprising success", async () => {
    const wrongBody: typeof fetch = (async () =>
      response(400, { error: "other" })) as typeof fetch;
    const success: typeof fetch = (async () =>
      response(204, null)) as typeof fetch;
    expect(
      (
        await probeWorkerIngestAuthority(
          "https://w.example",
          undefined,
          wrongBody,
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await probeWorkerIngestAuthority(
          "https://w.example",
          undefined,
          success,
        )
      ).ok,
    ).toBe(false);
  });
});

describe("buildStatusReport actions LaunchAgent", () => {
  it("reports loaded actions agent with a checkmark and keeps status ok", () => {
    const report = buildStatusReport({
      ...healthy(),
      actionsService: evaluateService(true, true, true),
      actionsLabel: "app.seorak.actions",
    });
    expect(report.ok).toBe(true);
    expect(report.lines).toContain("✓ actions: launchd loaded (app.seorak.actions)");
  });

  it("reports an absent actions agent informationally without failing status", () => {
    const report = buildStatusReport({
      ...healthy(),
      actionsService: evaluateService(false, false, true),
      actionsLabel: "app.seorak.actions",
    });
    expect(report.ok).toBe(true);
    expect(report.lines).toContain(
      "• actions: not installed. Run `seorak setup` to enable on-demand reclaim.",
    );
  });

  it("reports an installed-but-unloaded actions agent informationally with start/setup guidance", () => {
    const report = buildStatusReport({
      ...healthy(),
      actionsService: evaluateService(true, false, true),
      actionsLabel: "app.seorak.actions",
    });
    expect(report.ok).toBe(true);
    expect(report.lines).toContain(
      "• actions: installed but not loaded. Run `seorak start` or `seorak setup` to load it.",
    );
  });

  it("reports N/A off macOS without failing status", () => {
    const report = buildStatusReport({
      ...healthy(),
      platformName: "linux",
      service: evaluateService(false, false, false),
      actionsService: evaluateService(false, false, false),
      actionsLabel: "app.seorak.actions",
    });
    expect(report.ok).toBe(true);
    expect(report.lines).toContain("• actions: N/A on linux (run `seorak reclaim run`)");
  });
});
