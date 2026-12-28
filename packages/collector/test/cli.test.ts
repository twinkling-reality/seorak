/**
 * cli.test.ts — PURE logic supporting the `seorak` CLI. NO launchctl, NO daemon,
 * NO disk: importing them never shells out (all spawnSync calls live inside
 * subcommand handlers, none of which run here).
 */
import { describe, expect, it } from "vitest";
import { dashboardUrl } from "../src/dashboard.ts";
import { ACTIONS_LAUNCHD_LABEL, LAUNCHD_LABEL, actionsLaunchAgentPlistPath, actionsLogPath } from "../src/paths.ts";
import {
  EVENTS_LOG_STALE_MS,
  HEARTBEAT_STALE_MS,
  evaluateEventsLog,
  evaluateHeartbeat,
  evaluateHooks,
  evaluateService,
  isDaemonWedged,
} from "../src/status.ts";
import {
  buildActionsLaunchAgentPlist,
  buildLaunchAgentPlist,
  cliEntryPath,
  resolveInitCodexExtraDirs,
} from "../src/cli/launchd.ts";
import { initVerificationPassed, resolveInitCredentials } from "../src/cli/setup.ts";
import { mergeHooks } from "../src/install.ts";

describe("resolveInitCodexExtraDirs", () => {
  it("is absent when neither the environment nor the plist names any", () => {
    expect(resolveInitCodexExtraDirs({}, null)).toEqual({ value: undefined, rejected: [] });
  });

  it("keeps the value a previous setup baked", () => {
    expect(resolveInitCodexExtraDirs({}, "/a/sessions")).toEqual({
      value: "/a/sessions",
      rejected: [],
    });
  });

  it("lets the environment replace it, and an empty value remove it", () => {
    expect(
      resolveInitCodexExtraDirs({ SEORAK_CODEX_EXTRA_DIRS: "/b/sessions/::/c/*/sessions" }, "/a"),
    ).toEqual({ value: "/b/sessions:/c/*/sessions", rejected: [] });
    expect(resolveInitCodexExtraDirs({ SEORAK_CODEX_EXTRA_DIRS: "" }, "/a")).toEqual({
      value: undefined,
      rejected: [],
    });
  });

  it("reports refused entries so setup can stop", () => {
    expect(resolveInitCodexExtraDirs({ SEORAK_CODEX_EXTRA_DIRS: "rel:/ok" }, null)).toEqual({
      value: "/ok",
      rejected: ["rel"],
    });
  });
});

describe("buildLaunchAgentPlist", () => {
  const plist = buildLaunchAgentPlist({
    nodeBin: "/usr/local/bin/node",
    daemonPath: "/Users/me/seorak/packages/collector/bin/daemon.mjs",
    workerUrl: "https://seorak-worker.example.workers.dev",
    stdoutPath: "/Users/me/.seorak/daemon.log",
    stderrPath: "/Users/me/.seorak/daemon.log",
    stateDir: "/Users/me/.seorak",
  });

  it("is well-formed plist XML with the right doctype", () => {
    expect(plist.startsWith('<?xml version="1.0"')).toBe(true);
    expect(plist).toContain("<!DOCTYPE plist PUBLIC");
    expect(plist.trimEnd().endsWith("</plist>")).toBe(true);
  });

  it("names the lifecycle directory only when one is set", () => {
    // Without it the daemon looks for its lease, and for a purge, in the default place.
    const actions = {
      nodeBin: "/usr/local/bin/node",
      cliPath: "/seorak/bin/seorak.mjs",
      watchPath: "/state/actions/inbox",
      stdoutPath: "/state/runner.log",
      stderrPath: "/state/runner.log",
      stateDir: "/state",
    };
    const daemon = { ...actions, daemonPath: "/seorak/bin/daemon.mjs" };
    const line = "\t\t<key>SEORAK_CONTROL_DIR</key>\n\t\t<string>/control &amp; more</string>\n";
    for (const text of [
      buildLaunchAgentPlist({ ...daemon, controlDir: "/control & more" }),
      buildActionsLaunchAgentPlist({ ...actions, controlDir: "/control & more" }),
    ]) expect(text).toContain(line);
    expect(buildLaunchAgentPlist(daemon)).not.toContain("SEORAK_CONTROL_DIR");
    expect(buildActionsLaunchAgentPlist(actions)).not.toContain("SEORAK_CONTROL_DIR");
  });

  it("carries the Label", () => {
    expect(plist).toContain(`<key>Label</key>`);
    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
  });

  it("carries the SEORAK_WORKER_URL value in EnvironmentVariables", () => {
    expect(plist).toContain("<key>SEORAK_WORKER_URL</key>");
    expect(plist).toContain("<string>https://seorak-worker.example.workers.dev</string>");
  });

  it("bakes NO worker URL for an account-free install", () => {
    // A baked localhost default would make the daemon, `seorak status`, and a
    // later re-init all believe a connection exists that nobody configured.
    const local = buildLaunchAgentPlist({
      nodeBin: "/usr/local/bin/node",
      daemonPath: "/Users/me/seorak/packages/collector/bin/daemon.mjs",
      stdoutPath: "/Users/me/.seorak/daemon.log",
      stderrPath: "/Users/me/.seorak/daemon.log",
      stateDir: "/Users/me/.seorak",
    });
    expect(local).not.toContain("SEORAK_WORKER_URL");
    expect(local).not.toContain("SEORAK_INGEST_KEY");
    expect(local).toContain("<key>SEORAK_DIR</key>");
    expect(local.startsWith('<?xml version="1.0"')).toBe(true);
    expect(local.trimEnd().endsWith("</plist>")).toBe(true);
  });

  it("pins the daemon to the CLI's canonical collector state directory", () => {
    expect(plist).toContain("<key>SEORAK_DIR</key>");
    expect(plist).toContain("<string>/Users/me/.seorak</string>");
  });

  it("carries the node binary and the daemon path as ProgramArguments", () => {
    expect(plist).toContain("<string>/usr/local/bin/node</string>");
    expect(plist).toContain("<string>/Users/me/seorak/packages/collector/bin/daemon.mjs</string>");
    // node must come before the daemon path in the array.
    expect(plist.indexOf("/usr/local/bin/node")).toBeLessThan(plist.indexOf("daemon.mjs"));
  });

  it("sets RunAtLoad and KeepAlive true and redirects stdout/stderr", () => {
    expect(plist).toContain("<key>RunAtLoad</key>\n\t<true/>");
    expect(plist).toContain("<key>KeepAlive</key>\n\t<true/>");
    expect(plist).toContain("<key>StandardOutPath</key>\n\t<string>/Users/me/.seorak/daemon.log</string>");
    expect(plist).toContain("<key>StandardErrorPath</key>\n\t<string>/Users/me/.seorak/daemon.log</string>");
  });

  it("XML-escapes special characters in the worker URL", () => {
    const escaped = buildLaunchAgentPlist({
      nodeBin: "/node",
      daemonPath: "/d.mjs",
      workerUrl: "http://h/?a=1&b=2",
      stdoutPath: "/o",
      stderrPath: "/e",
      stateDir: "/state",
    });
    expect(escaped).toContain("http://h/?a=1&amp;b=2");
    expect(escaped).not.toContain("a=1&b=2");
  });

  it("honors a custom label", () => {
    const p = buildLaunchAgentPlist({
      nodeBin: "/node",
      daemonPath: "/d.mjs",
      workerUrl: "http://x",
      stdoutPath: "/o",
      stderrPath: "/e",
      stateDir: "/state",
      label: "com.example.test",
    });
    expect(p).toContain("<string>com.example.test</string>");
  });

  it("bakes SEORAK_CODEX_EXTRA_DIRS only when there are extra roots", () => {
    expect(plist).not.toContain("SEORAK_CODEX_EXTRA_DIRS");
    const p = buildLaunchAgentPlist({
      nodeBin: "/node",
      daemonPath: "/d.mjs",
      stdoutPath: "/o",
      stderrPath: "/e",
      stateDir: "/state",
      codexExtraDirs: "/u/.h/codex-home/sessions:/u/.h/codex-confined/*/sessions",
    });
    expect(p).toContain("<key>SEORAK_CODEX_EXTRA_DIRS</key>");
    expect(p).toContain("<string>/u/.h/codex-home/sessions:/u/.h/codex-confined/*/sessions</string>");
  });

  it("omits SEORAK_INGEST_KEY from the env when no ingest key is given", () => {
    // The default `plist` above was built without an ingestKey → open/local worker.
    expect(plist).not.toContain("SEORAK_INGEST_KEY");
  });

  it("bakes (and XML-escapes) SEORAK_INGEST_KEY into the env when provided", () => {
    const p = buildLaunchAgentPlist({
      nodeBin: "/node",
      daemonPath: "/d.mjs",
      workerUrl: "http://x",
      stdoutPath: "/o",
      stderrPath: "/e",
      stateDir: "/state",
      ingestKey: "abc&123",
    });
    expect(p).toContain("<key>SEORAK_INGEST_KEY</key>");
    expect(p).toContain("<string>abc&amp;123</string>");
  });

  it("omits an unspecified read key so ingest remains the read fallback", () => {
    expect(plist).not.toContain("SEORAK_READ_KEY");
  });

  it("bakes an escaped distinct read key", () => {
    const p = buildLaunchAgentPlist({
      nodeBin: "/node",
      daemonPath: "/d.mjs",
      workerUrl: "http://x",
      stdoutPath: "/o",
      stderrPath: "/e",
      stateDir: "/state",
      ingestKey: "write",
      readKey: "read<&",
    });
    expect(p).toContain("<key>SEORAK_READ_KEY</key>");
    expect(p).toContain("<string>read&lt;&amp;</string>");
  });

  it("bakes an explicit blank read key instead of falling back to ingest", () => {
    const p = buildLaunchAgentPlist({
      nodeBin: "/node",
      daemonPath: "/d.mjs",
      workerUrl: "http://x",
      stdoutPath: "/o",
      stderrPath: "/e",
      stateDir: "/state",
      ingestKey: "write",
      readKey: "",
    });
    expect(p).toContain(
      "<key>SEORAK_READ_KEY</key>\n\t\t<string></string>",
    );
  });
});

describe("buildActionsLaunchAgentPlist", () => {
  const plist = buildActionsLaunchAgentPlist({
    nodeBin: "/usr/local/bin/node",
    cliPath: "/Users/me/seorak/packages/collector/bin/seorak.mjs",
    watchPath: "/Users/me/.seorak/actions/inbox",
    stdoutPath: "/Users/me/.seorak/actions/runner.log",
    stderrPath: "/Users/me/.seorak/actions/runner.log",
    stateDir: "/Users/me/.seorak",
  });

  it("is well-formed plist XML carrying the actions label and seorak reclaim run arguments", () => {
    expect(plist.startsWith('<?xml version="1.0"')).toBe(true);
    expect(plist).toContain("<!DOCTYPE plist PUBLIC");
    expect(plist.trimEnd().endsWith("</plist>")).toBe(true);
    expect(plist).toContain(`<key>Label</key>\n\t<string>${ACTIONS_LAUNCHD_LABEL}</string>`);
    expect(plist).toContain(
      "<key>ProgramArguments</key>\n\t<array>\n\t\t<string>/usr/local/bin/node</string>\n\t\t<string>/Users/me/seorak/packages/collector/bin/seorak.mjs</string>\n\t\t<string>reclaim</string>\n\t\t<string>run</string>\n\t</array>",
    );
    expect(cliEntryPath("/opt/seorak/dist")).toBe("/opt/seorak/dist/seorak.mjs");
    expect(actionsLaunchAgentPlistPath()).toMatch(/Library\/LaunchAgents\/app\.seorak\.actions\.plist$/);
    expect(actionsLogPath("/Users/me/.seorak")).toBe("/Users/me/.seorak/actions/runner.log");
  });

  it("watches the action inbox on demand with neither KeepAlive nor RunAtLoad", () => {
    expect(plist).toContain(
      "<key>WatchPaths</key>\n\t<array>\n\t\t<string>/Users/me/.seorak/actions/inbox</string>\n\t</array>",
    );
    expect(plist).not.toContain("KeepAlive");
    expect(plist).not.toContain("RunAtLoad");
    expect(plist).toContain("<key>StandardOutPath</key>\n\t<string>/Users/me/.seorak/actions/runner.log</string>");
    expect(plist).toContain("<key>StandardErrorPath</key>\n\t<string>/Users/me/.seorak/actions/runner.log</string>");
  });

  it("bakes SEORAK_DIR only and never worker URLs or credentials", () => {
    expect(plist).toContain("<key>SEORAK_DIR</key>\n\t\t<string>/Users/me/.seorak</string>");
    expect(plist).not.toContain("SEORAK_WORKER_URL");
    expect(plist).not.toContain("SEORAK_INGEST_KEY");
    expect(plist).not.toContain("SEORAK_READ_KEY");
    expect(plist).not.toContain("SEORAK_CODEX_EXTRA_DIRS");
  });

  it("XML-escapes special characters and honors a custom label", () => {
    const escaped = buildActionsLaunchAgentPlist({
      nodeBin: "/bin/node",
      cliPath: "/a&b/seorak.mjs",
      watchPath: "/s<t>/actions/inbox",
      stdoutPath: "/s\"o\"/runner.log",
      stderrPath: "/s'e'/runner.log",
      stateDir: "/s&d",
      label: "com.example.actions",
    });
    expect(escaped).toContain("<string>com.example.actions</string>");
    expect(escaped).toContain("/a&amp;b/seorak.mjs");
    expect(escaped).toContain("/s&lt;t&gt;/actions/inbox");
    expect(escaped).toContain("/s&quot;o&quot;/runner.log");
    expect(escaped).toContain("/s&apos;e&apos;/runner.log");
    expect(escaped).toContain("<string>/s&amp;d</string>");
  });
});

describe("resolveInitCredentials", () => {
  it("preserves distinct previous keys on a flagless re-init", () => {
    expect(
      resolveInitCredentials({}, {}, {
        ingestKey: "previous-write",
        readKey: "previous-read",
      }),
    ).toEqual({
      ingestKey: "previous-write",
      readKey: "previous-read",
      readAccessKey: "previous-read",
    });
  });

  it("uses flags before env and previous plist values", () => {
    expect(
      resolveInitCredentials(
        { "ingest-key": "flag-write", "read-key": "flag-read" },
        {
          SEORAK_INGEST_KEY: "env-write",
          SEORAK_READ_KEY: "env-read",
        },
        { ingestKey: "previous-write", readKey: "previous-read" },
      ),
    ).toEqual({
      ingestKey: "flag-write",
      readKey: "flag-read",
      readAccessKey: "flag-read",
    });
  });

  it("uses environment before previous plist values", () => {
    expect(
      resolveInitCredentials(
        {},
        {
          SEORAK_INGEST_KEY: "env-write",
          SEORAK_READ_KEY: "env-read",
        },
        { ingestKey: "previous-write", readKey: "previous-read" },
      ),
    ).toEqual({
      ingestKey: "env-write",
      readKey: "env-read",
      readAccessKey: "env-read",
    });
  });

  it("retains the one-token model when no read key was configured", () => {
    expect(
      resolveInitCredentials(
        { "ingest-key": "write" },
        {},
        { ingestKey: null, readKey: null },
      ),
    ).toEqual({
      ingestKey: "write",
      readAccessKey: "write",
    });
  });

  it("preserves an explicit blank read key through re-init", () => {
    expect(
      resolveInitCredentials(
        { "read-key": "" },
        { SEORAK_INGEST_KEY: "write", SEORAK_READ_KEY: "env-read" },
        { ingestKey: "old-write", readKey: "old-read" },
      ),
    ).toEqual({
      ingestKey: "write",
      readKey: "",
      readAccessKey: "",
    });
  });

  it("preserves a blank read key already baked in the previous plist", () => {
    expect(
      resolveInitCredentials(
        {},
        {},
        { ingestKey: "previous-write", readKey: "" },
      ),
    ).toEqual({
      ingestKey: "previous-write",
      readKey: "",
      readAccessKey: "",
    });
  });
});

describe("initVerificationPassed", () => {
  const passing = {
    hooksOk: true,
    serviceRequired: true,
    serviceLoaded: true,
    connectionRequested: true,
    readOk: true,
    ingestOk: true,
  };

  it("requires both read and ingest authority once a connection was requested", () => {
    expect(initVerificationPassed(passing)).toBe(true);
    expect(
      initVerificationPassed({ ...passing, readOk: false }),
    ).toBe(false);
    expect(
      initVerificationPassed({ ...passing, ingestOk: false }),
    ).toBe(false);
  });

  it("succeeds with no worker at all — Free is complete without one", () => {
    expect(
      initVerificationPassed({
        ...passing,
        connectionRequested: false,
        readOk: false,
        ingestOk: false,
      }),
    ).toBe(true);
  });

  it("still requires the hooks that ARE the capture path", () => {
    expect(
      initVerificationPassed({
        ...passing,
        connectionRequested: false,
        readOk: false,
        ingestOk: false,
        hooksOk: false,
      }),
    ).toBe(false);
  });

  it("requires launchd only when the install requested it", () => {
    expect(
      initVerificationPassed({ ...passing, serviceLoaded: false }),
    ).toBe(false);
    expect(
      initVerificationPassed({
        ...passing,
        serviceRequired: false,
        serviceLoaded: false,
      }),
    ).toBe(true);
    expect(
      initVerificationPassed({
        ...passing,
        actionsServiceLoaded: false,
      }),
    ).toBe(false);
    expect(
      initVerificationPassed({
        ...passing,
        serviceRequired: false,
        actionsServiceLoaded: false,
      }),
    ).toBe(true);
  });
});

describe("dashboardUrl", () => {
  it("points loopback installs at the collector loopback dashboard on port 4317", () => {
    expect(dashboardUrl("http://localhost:8787")).toBe("http://127.0.0.1:4317");
    expect(dashboardUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:4317");
    expect(dashboardUrl("")).toBe("http://127.0.0.1:4317");
  });

  it("uses the worker URL itself for a deployed worker (it serves the dashboard)", () => {
    expect(dashboardUrl("https://seorak-worker.example.workers.dev")).toBe(
      "https://seorak-worker.example.workers.dev",
    );
  });
});

describe("evaluateHooks", () => {
  it("ok when all eight events are bound", () => {
    const settings = mergeHooks({}, "/bin").settings;
    const check = evaluateHooks(settings);
    expect(check.ok).toBe(true);
    expect(check.present).toHaveLength(8);
    expect(check.missing).toEqual([]);
  });

  it("not-ok and names the gap on a partial file (missing PostToolUseFailure)", () => {
    const settings = mergeHooks({}, "/bin").settings;
    const partial = { ...settings, hooks: { ...(settings.hooks as Record<string, unknown>) } };
    delete (partial.hooks as Record<string, unknown>).PostToolUseFailure;
    const check = evaluateHooks(partial);
    expect(check.ok).toBe(false);
    expect(check.present).toHaveLength(7);
    expect(check.missing).toEqual(["PostToolUseFailure"]);
  });

  it("not-ok with all eight missing on an empty/null settings object", () => {
    expect(evaluateHooks({}).ok).toBe(false);
    expect(evaluateHooks(null).missing).toHaveLength(8);
  });
});

describe("evaluateService", () => {
  it("ok only when the plist is present AND launchctl-loaded", () => {
    expect(evaluateService(true, true).ok).toBe(true);
    expect(evaluateService(true, false).ok).toBe(false);
    expect(evaluateService(false, false).ok).toBe(false);
  });

  it("reports plistPresent and loaded faithfully", () => {
    const c = evaluateService(true, false);
    expect(c.plistPresent).toBe(true);
    expect(c.loaded).toBe(false);
    expect(c.unsupported).toBe(false);
  });

  it("is N/A (ok, unsupported) on a non-macOS platform", () => {
    const c = evaluateService(false, false, false);
    expect(c.ok).toBe(true);
    expect(c.unsupported).toBe(true);
  });
});

describe("evaluateEventsLog", () => {
  const NOW = 1_000_000_000_000;

  it("not-ok and not-present when the log is absent", () => {
    const c = evaluateEventsLog(null, NOW);
    expect(c.present).toBe(false);
    expect(c.ok).toBe(false);
    expect(c.ageMs).toBeNull();
  });

  it("ok when present and modified within the freshness window", () => {
    const c = evaluateEventsLog(NOW - 60_000, NOW);
    expect(c.present).toBe(true);
    expect(c.fresh).toBe(true);
    expect(c.ok).toBe(true);
    expect(c.ageMs).toBe(60_000);
  });

  it("present-but-not-fresh (ok=false) when older than the stale threshold", () => {
    const c = evaluateEventsLog(NOW - (EVENTS_LOG_STALE_MS + 1), NOW);
    expect(c.present).toBe(true);
    expect(c.fresh).toBe(false);
    expect(c.ok).toBe(false);
  });
});

describe("evaluateHeartbeat (FOLLOW-UP #4 — wedged-daemon liveness)", () => {
  const NOW = 1_000_000_000_000;

  it("not-ok and not-present when there is no heartbeat (never started)", () => {
    const c = evaluateHeartbeat(null, NOW);
    expect(c.present).toBe(false);
    expect(c.ok).toBe(false);
    expect(c.ageMs).toBeNull();
  });

  it("ok (alive) when the last beat is within the freshness window", () => {
    const c = evaluateHeartbeat(NOW - 30_000, NOW);
    expect(c.present).toBe(true);
    expect(c.fresh).toBe(true);
    expect(c.ok).toBe(true);
    expect(c.ageMs).toBe(30_000);
  });

  it("present-but-stale (ok=false → WEDGED) when the last beat is too old", () => {
    const c = evaluateHeartbeat(NOW - (HEARTBEAT_STALE_MS + 1), NOW);
    expect(c.present).toBe(true);
    expect(c.fresh).toBe(false);
    expect(c.ok).toBe(false);
  });

  it("treats a future-dated beat (clock skew) as fresh, not a failure", () => {
    const c = evaluateHeartbeat(NOW + 5_000, NOW);
    expect(c.ok).toBe(true);
  });
});

describe("isDaemonWedged — loaded-but-stale only (no fresh-install false alarm)", () => {
  const loaded = { ok: true, plistPresent: true, loaded: true, unsupported: false };
  const notLoaded = { ok: false, plistPresent: true, loaded: false, unsupported: false };
  const unsupported = { ok: true, plistPresent: false, loaded: false, unsupported: true };

  it("WEDGED when service loaded + heartbeat present but stale", () => {
    const stale = { ok: false, present: true, fresh: false, ageMs: 999_999 };
    expect(isDaemonWedged(loaded, stale)).toBe(true);
  });

  it("NOT wedged when the heartbeat is absent (just loaded, hasn't beaten yet)", () => {
    // The fresh-install race: launchctl reports loaded before the daemon writes
    // its first beat. Absent must NOT fail the exit code.
    const absent = { ok: false, present: false, fresh: false, ageMs: null };
    expect(isDaemonWedged(loaded, absent)).toBe(false);
  });

  it("NOT wedged when the heartbeat is fresh (healthy)", () => {
    const fresh = { ok: true, present: true, fresh: true, ageMs: 5_000 };
    expect(isDaemonWedged(loaded, fresh)).toBe(false);
  });

  it("NOT wedged when the service is not loaded / unsupported", () => {
    const stale = { ok: false, present: true, fresh: false, ageMs: 999_999 };
    expect(isDaemonWedged(notLoaded, stale)).toBe(false);
    expect(isDaemonWedged(unsupported, stale)).toBe(false);
  });
});
