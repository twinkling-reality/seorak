import { describe, expect, test } from "vitest";
import { sanitizeProcessCommand } from "../src/process-sanitizer.ts";
import {
  RESTART_MARGIN_MS,
  appProcessMatches,
  appProcessesIn,
  appRestartedSince,
  appRunning,
} from "../src/resources/app-processes.ts";
import type { ProcessSnapshot } from "../src/resources/platform/types.ts";

const NOW_MS = Date.parse("2026-12-08T12:00:00Z");
const CURSOR_APP = "/Applications/Cursor.app";

/**
 * Cursor's processes as `ps` shows them: the kernel's `ucomm` (cut to 16
 * characters on macOS) and the start of `args`.
 */
const CURSOR = {
  main: ["Cursor", `${CURSOR_APP}/Contents/MacOS/Cursor`],
  helper: ["Cursor Helper", `${CURSOR_APP}/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper --type=utility --utility-sub-type=node.mojom.NodeService`],
  renderer: ["Cursor Helper (R", `${CURSOR_APP}/Contents/Frameworks/Cursor Helper (Renderer).app/Contents/MacOS/Cursor Helper (Renderer) --type=renderer`],
  plugin: ["Cursor Helper (P", `${CURSOR_APP}/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin) --type=utility`],
  gpu: ["Cursor Helper (G", `${CURSOR_APP}/Contents/Frameworks/Cursor Helper (GPU).app/Contents/MacOS/Cursor Helper (GPU) --type=gpu-process`],
  cli: ["cursor", `${CURSOR_APP}/Contents/Resources/app/bin/cursor --version`],
} as const;

const descriptor = (process: readonly [string, string]) => sanitizeProcessCommand(process[0], process[1]);

function snapshot(processes: Array<[string, number]>): ProcessSnapshot {
  const taken: ProcessSnapshot = { takenAtMs: NOW_MS, processes: [], cwd: new Map(), text: new Map(), open: new Map() };
  processes.forEach(([command, startedAtMs], index) => {
    taken.processes.push({ pid: 100 + index, ppid: 1, uid: 501, startedAtMs, command, rssBytes: 0, shell: false, stdioMcpServer: false });
  });
  return taken;
}

describe("an app's processes, by the sanitizer's descriptors", () => {
  test("Cursor's main process, its helpers and its GPU process are Cursor, as the sanitizer names them", () => {
    expect(descriptor(CURSOR.main)).toBe("cursor");
    expect(descriptor(CURSOR.helper)).toBe("cursor:helper");
    expect(descriptor(CURSOR.renderer)).toBe("cursor:helper");
    expect(descriptor(CURSOR.plugin)).toBe("cursor:helper");
    expect(descriptor(CURSOR.gpu)).toBe("cursor:gpu");
    for (const [role, process] of Object.entries(CURSOR)) expect(appProcessMatches(descriptor(process), "cursor"), role).toBe(true);
  });

  test("a renamed copy, a helper whose name was cut short, or a companion counts as Cursor: unsure is running", () => {
    const copy = sanitizeProcessCommand("Cursor 2", "/Applications/Cursor 2.app/Contents/MacOS/Cursor 2");
    const truncated = sanitizeProcessCommand("Cursor Helper (R", "");
    expect(copy).toBe("cursor-2");
    expect(truncated).toBe("cursor-helper-r");
    for (const command of [copy, truncated, "cursor-agent"]) expect(appProcessMatches(command, "cursor"), command).toBe(true);
  });

  test("another app whose name starts the same, or another app's helper, is not Cursor", () => {
    const lookalike = sanitizeProcessCommand("Cursorish", "/Applications/Cursorish.app/Contents/MacOS/Cursorish");
    const chromeHelper = sanitizeProcessCommand("Google Chrome He", "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper --type=utility");
    expect(lookalike).toBe("cursorish");
    expect(chromeHelper).toBe("chrome:helper");
    for (const command of [lookalike, chromeHelper, "cursoragent", "node", "other", "my-cursor"]) expect(appProcessMatches(command, "cursor"), command).toBe(false);
    // A path that only mentions Cursor.app as an argument does not rename the process.
    expect(appProcessMatches(sanitizeProcessCommand("codesign", `/usr/bin/codesign -dv ${CURSOR_APP}/Contents/MacOS/Cursor`), "cursor")).toBe(false);
  });

  test("an empty name matches nothing", () => {
    expect(appProcessMatches("cursor", "")).toBe(false);
    expect(appProcessMatches(":helper", "")).toBe(false);
  });

  test("running: any process of any named app; null without a snapshot or a name", () => {
    const taken = snapshot([[descriptor(CURSOR.gpu), NOW_MS], ["node", NOW_MS]]);
    expect(appProcessesIn(taken, ["cursor"]).map((process) => process.command)).toEqual(["cursor:gpu"]);
    expect(appRunning(taken, ["cursor"])).toBe(true);
    expect(appRunning(taken, ["docker", "cursor"])).toBe(true);
    expect(appRunning(taken, ["docker"])).toBe(false);
    expect(appRunning(snapshot([]), ["cursor"])).toBe(false);
    expect(appRunning(null, ["cursor"])).toBeNull();
    expect(appRunning(taken, [])).toBeNull();
  });
});

describe("whether an app restarted since an update was staged", () => {
  const staged = NOW_MS - 60 * 60_000;
  const cursor = (startedAtMs: number): [string, number] => [descriptor(CURSOR.main), startedAtMs];
  const helper = (startedAtMs: number): [string, number] => [descriptor(CURSOR.helper), startedAtMs];

  test("every process started more than the margin after the staged time is a restart", () => {
    expect(RESTART_MARGIN_MS).toBe(2_000);
    expect(appRestartedSince(snapshot([cursor(staged + RESTART_MARGIN_MS + 1), helper(staged + 60_000)]), ["cursor"], staged)).toBe(true);
  });

  test("a process that started before the staged time means no restart", () => {
    expect(appRestartedSince(snapshot([cursor(staged - RESTART_MARGIN_MS - 1)]), ["cursor"], staged)).toBe(false);
    expect(appRestartedSince(snapshot([cursor(staged + 60_000), helper(staged - 60_000)]), ["cursor"], staged)).toBe(false);
    // Earlier wins over unsure: either way it is not a restart.
    expect(appRestartedSince(snapshot([cursor(staged), helper(staged - 60_000)]), ["cursor"], staged)).toBe(false);
  });

  test("a process within the margin either way says nothing", () => {
    for (const offset of [-RESTART_MARGIN_MS, -1, 0, 1, RESTART_MARGIN_MS]) {
      expect(appRestartedSince(snapshot([cursor(staged + 60_000), helper(staged + offset)]), ["cursor"], staged), String(offset)).toBeNull();
    }
  });

  test("no process of the app, no snapshot, no name, or no staged time says nothing", () => {
    expect(appRestartedSince(snapshot([["node", staged + 60_000]]), ["cursor"], staged)).toBeNull();
    expect(appRestartedSince(null, ["cursor"], staged)).toBeNull();
    expect(appRestartedSince(snapshot([cursor(staged + 60_000)]), [], staged)).toBeNull();
    expect(appRestartedSince(snapshot([cursor(staged + 60_000)]), ["cursor"], Number.NaN)).toBeNull();
    expect(appRestartedSince(snapshot([cursor(Number.NaN)]), ["cursor"], staged)).toBeNull();
  });
});
