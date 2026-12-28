import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CURSOR_SEORAK_EVENTS,
  GEMINI_SEORAK_EVENTS,
  SEORAK_EVENTS,
  installCursorHooks,
  installHooks,
  mergeCursorHooks,
  mergeGeminiHooks,
  presentCursorEvents,
  presentGeminiEvents,
  removeHooks,
  stripCursorHooks,
  stripGeminiHooks,
} from "../src/install.ts";
import {
  buildStatusReport,
  evaluateAntigravity,
  evaluateCodex,
  evaluateCursorHooks,
  evaluateEventsLog,
  evaluateGeminiHooks,
  evaluateHeartbeat,
  evaluateOpenCode,
  evaluateService,
} from "../src/status.ts";
import { SHIPPING_STATUS_SCHEMA_VERSION } from "../src/shipping-status.ts";

const REAL_BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "bin");

describe("multi-agent hook setup, uninstall, and status reporting", () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "seorak-multi-install-"));
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("does not create ~/.gemini or ~/.cursor when neither agent directory exists", () => {
    const result = installHooks({ homeDir, binDir: REAL_BIN_DIR });
    expect(result.added).toHaveLength(SEORAK_EVENTS.length);
    expect(result.gemini).toBeUndefined();
    expect(result.cursor).toBeUndefined();
    expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(true);
    expect(existsSync(join(homeDir, ".gemini"))).toBe(false);
    expect(existsSync(join(homeDir, ".cursor"))).toBe(false);
  });

  it("non-destructively merges and strips Claude Code, Gemini CLI, and Cursor hooks", () => {
    const geminiDir = join(homeDir, ".gemini");
    const cursorDir = join(homeDir, ".cursor");
    mkdirSync(geminiDir, { recursive: true });
    mkdirSync(cursorDir, { recursive: true });

    const geminiSettingsPath = join(geminiDir, "settings.json");
    const cursorHooksPath = join(cursorDir, "hooks.json");

    writeFileSync(
      geminiSettingsPath,
      JSON.stringify(
        {
          selectedAuthType: "oauth-personal",
          mcpServers: { custom: { command: "node", args: ["mcp.js"] } },
          hooks: {
            SessionStart: [
              {
                matcher: "*",
                hooks: [{ name: "user-hook", type: "command", command: "echo hi" }],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      cursorHooksPath,
      JSON.stringify(
        {
          version: 1,
          hooks: {
            afterFileEdit: [{ command: "prettier --check ." }],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const installed = installHooks({ homeDir, binDir: REAL_BIN_DIR });
    expect(installed.gemini).toBeDefined();
    expect(installed.gemini!.added.sort()).toEqual([...GEMINI_SEORAK_EVENTS].sort());
    expect(installed.gemini!.backedUp).toBe(true);
    expect(existsSync(`${geminiSettingsPath}.bak`)).toBe(true);

    expect(installed.cursor).toBeDefined();
    expect(installed.cursor!.added.sort()).toEqual([...CURSOR_SEORAK_EVENTS].sort());
    expect(installed.cursor!.backedUp).toBe(true);
    expect(existsSync(`${cursorHooksPath}.bak`)).toBe(true);

    const writtenGemini = JSON.parse(readFileSync(geminiSettingsPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(writtenGemini.selectedAuthType).toBe("oauth-personal");
    expect(writtenGemini.mcpServers).toEqual({
      custom: { command: "node", args: ["mcp.js"] },
    });
    expect(presentGeminiEvents(writtenGemini).missing).toEqual([]);
    const geminiStartGroups = (writtenGemini.hooks as Record<string, unknown[]>)
      .SessionStart!;
    expect(geminiStartGroups).toHaveLength(2);
    expect(JSON.stringify(geminiStartGroups[1])).toContain("--seorak-agent=gemini-cli");

    const writtenCursor = JSON.parse(readFileSync(cursorHooksPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(writtenCursor.version).toBe(1);
    expect(presentCursorEvents(writtenCursor).missing).toEqual([]);
    const cursorEditEntries = (
      writtenCursor.hooks as Record<string, Array<{ command: string }>>
    ).afterFileEdit!;
    expect(cursorEditEntries).toHaveLength(2);
    expect(cursorEditEntries[0]!.command).toBe("prettier --check .");
    // Cursor uses flat { command } entries, never nested { hooks: [...] }.
    expect("hooks" in (cursorEditEntries[1]! as Record<string, unknown>)).toBe(false);

    // Second install is idempotent.
    const second = installHooks({ homeDir, binDir: REAL_BIN_DIR });
    expect(second.added).toEqual([]);
    expect(second.gemini!.added).toEqual([]);
    expect(second.cursor!.added).toEqual([]);

    // Remove strips only Seorak hooks, preserving user settings and user hooks.
    const removed = removeHooks({ homeDir });
    expect(removed.removed).toHaveLength(SEORAK_EVENTS.length);
    expect(removed.gemini!.removed).toHaveLength(GEMINI_SEORAK_EVENTS.length);
    expect(removed.cursor!.removed).toHaveLength(CURSOR_SEORAK_EVENTS.length);

    const afterGemini = JSON.parse(readFileSync(geminiSettingsPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(afterGemini.selectedAuthType).toBe("oauth-personal");
    expect(
      (afterGemini.hooks as Record<string, unknown[]>).SessionStart,
    ).toHaveLength(1);

    const afterCursor = JSON.parse(readFileSync(cursorHooksPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(afterCursor.version).toBe(1);
    expect(
      (afterCursor.hooks as Record<string, unknown[]>).afterFileEdit,
    ).toHaveLength(1);
    expect(
      (afterCursor.hooks as Record<string, unknown[]>).sessionStart,
    ).toBeUndefined();
  });

  it("repairs stale Gemini CLI and Cursor hook paths when binDir relocates", () => {
    const oldGemini = mergeGeminiHooks({}, "/old/bin").settings;
    const repairedGemini = mergeGeminiHooks(oldGemini, "/new/bin");
    expect(repairedGemini.repaired.sort()).toEqual([...GEMINI_SEORAK_EVENTS].sort());
    expect(JSON.stringify(repairedGemini.settings)).not.toContain("/old/bin");
    expect(stripGeminiHooks(repairedGemini.settings).settings.hooks).toBeUndefined();

    const oldCursor = mergeCursorHooks({}, "/old/bin").settings;
    const repairedCursor = mergeCursorHooks(oldCursor, "/new/bin");
    expect(repairedCursor.repaired.sort()).toEqual([...CURSOR_SEORAK_EVENTS].sort());
    expect(JSON.stringify(repairedCursor.settings)).not.toContain("/old/bin");
    expect(stripCursorHooks(repairedCursor.settings).settings).toEqual({
      version: 1,
      hooks: {},
    });
  });

  it("reports all six agents clearly in buildStatusReport without breaking exit verdict", () => {
    const nowMs = Date.now();
    const geminiMerged = mergeGeminiHooks({}, REAL_BIN_DIR).settings;
    const cursorMerged = mergeCursorHooks({}, REAL_BIN_DIR).settings;

    const report = buildStatusReport({
      nowMs,
      settingsPath: join(homeDir, ".claude", "settings.json"),
      settingsValid: true,
      hooks: { ok: true, present: [...SEORAK_EVENTS], missing: [] },
      staleHookPaths: [],
      service: evaluateService(true, true, true),
      platformName: "darwin",
      label: "app.seorak.collector",
      heartbeat: evaluateHeartbeat(nowMs - 2_000, nowMs),
      connected: false,
      workerUrl: "http://127.0.0.1:8787",
      worker: null,
      ingest: null,
      localPlaneUrl: "http://127.0.0.1:4317/dashboard",
      shipping: {
        kind: "current",
        snapshot: {
          schemaVersion: SHIPPING_STATUS_SCHEMA_VERSION,
          state: "caught-up",
          route: "local",
          updatedAt: new Date(nowMs).toISOString(),
          consecutiveFailures: 0,
        },
      },
      rejections: { kind: "current", generation: 1, count: 0 },
      captureFailure: { kind: "missing" },
      events: evaluateEventsLog(nowMs - 1_000, nowMs),
      codex: evaluateCodex(true, true),
      codexRoot: "/tmp/codex",
      antigravity: evaluateAntigravity(true, ["/tmp/.gemini/antigravity"]),
      geminiCli: evaluateGeminiHooks(
        true,
        geminiMerged,
        "/tmp/.gemini/settings.json",
      ),
      cursor: evaluateCursorHooks(true, cursorMerged, "/tmp/.cursor/hooks.json"),
      opencode: evaluateOpenCode(true, true),
      opencodeDbPath: "/tmp/.local/share/opencode/opencode.db",
    });

    expect(report.ok).toBe(true);
    const rendered = report.lines.join("\n");
    expect(rendered).toContain("✓ hooks: 8/8 bound");
    expect(rendered).toContain("• codex: tailing /tmp/codex");
    expect(rendered).toContain("• antigravity: tailing /tmp/.gemini/antigravity");
    expect(rendered).toContain("• gemini-cli: 5/5 hooks bound");
    expect(rendered).toContain("• cursor: 5/5 hooks bound");
    expect(rendered).toContain(
      "• opencode: tailing /tmp/.local/share/opencode/opencode.db",
    );
  });

  it("takes the Cursor bindings an earlier setup made for repeated events out, and no other", () => {
    const seorak = { command: `node ${join(REAL_BIN_DIR, "hook-tool-use.mjs")} --seorak-agent=cursor` };
    const own = { command: "./audit.sh" };
    const earlier = {
      version: 1,
      hooks: { afterShellExecution: [own, seorak], subagentStart: [seorak], stop: [own] },
    };
    const merged = mergeCursorHooks(earlier, REAL_BIN_DIR);
    expect(merged.removed).toEqual(["afterShellExecution", "subagentStart"]);
    expect(merged.settings.hooks).toMatchObject({ afterShellExecution: [own], stop: [own] });
    expect(Object.keys(merged.settings.hooks as object).sort()).toEqual(
      [...CURSOR_SEORAK_EVENTS, "afterShellExecution", "stop"].sort(),
    );
    expect(mergeCursorHooks(merged.settings, REAL_BIN_DIR).removed).toEqual([]);

    const stripped = stripCursorHooks(earlier);
    expect(stripped.removed).toEqual(["afterShellExecution", "subagentStart"]);
    expect(stripped.settings.hooks).toEqual({ afterShellExecution: [own], stop: [own] });

    const cursorDir = join(homeDir, ".cursor");
    mkdirSync(cursorDir, { recursive: true });
    const settingsPath = join(cursorDir, "hooks.json");
    const current = mergeCursorHooks({}, REAL_BIN_DIR).settings;
    const joined = { command: `./audit.sh && ${seorak.command}` };
    Object.assign(current.hooks as object, {
      afterShellExecution: [seorak],
      subagentStart: [joined],
    });
    writeFileSync(settingsPath, JSON.stringify(current), "utf8");
    const installed = installCursorHooks({ settingsPath, binDir: REAL_BIN_DIR });
    expect(installed).toMatchObject({
      added: [],
      repaired: [],
      removed: ["afterShellExecution", "subagentStart"],
      backedUp: true,
    });
    const { hooks } = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: object };
    expect(hooks).not.toHaveProperty("afterShellExecution");
    expect(hooks).toHaveProperty("subagentStart", [{ command: "./audit.sh && true" }]);
  });
});
