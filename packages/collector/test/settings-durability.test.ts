/**
 * settings-durability.test.ts: a power cut right after a save leaves the old settings or the
 * new ones, never an empty file. An empty capture.json has every capture switch off, and a
 * save over a damaged file is refused, so it would stay that way until a person repairs it.
 */
import { mkdirSync, mkdtempSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureSettings, resetCaptureSettingsCache, syncCaptureSettings } from "../src/capture-settings.ts";
import { readLocalSettings } from "../src/local-plane/settings.ts";
import { writeLocalSettings } from "../src/local-plane.ts";

/** The files that a power cut empties: no flush has taken their content to the disk. */
const unflushed = vi.hoisted(() => new Set<string>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: (path: string, text: string, options?: { flush?: boolean }) => {
      actual.writeFileSync(path, text, options as object);
      if (options?.flush !== true) unflushed.add(path);
    },
    renameSync: (from: string, to: string) => {
      actual.renameSync(from, to);
      if (unflushed.delete(from)) unflushed.add(to);
    },
  };
});

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-settings-durability-"));
  mkdirSync(join(root, "state"));
  vi.stubEnv("SEORAK_DIR", join(root, "state"));
  unflushed.clear();
  resetCaptureSettingsCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetCaptureSettingsCache();
  rmSync(root, { recursive: true, force: true });
});

function powerCut(): void {
  for (const path of unflushed) truncateSync(path);
  resetCaptureSettingsCache();
}

it("keeps what the dashboard saved", () => {
  writeLocalSettings({ capture: { lineCounts: false }, notifications: { quietHours: { enabled: true } } });
  powerCut();
  expect(captureSettings()).toMatchObject({ lineCounts: false, gitMomentum: true });
  expect(readLocalSettings().notifications).toMatchObject({ quietHours: { enabled: true } });
});

it("keeps what the daemon took from the worker", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ capture: { lineCounts: false } }));
  await syncCaptureSettings("http://worker.test");
  powerCut();
  expect(captureSettings()).toMatchObject({ lineCounts: false, gitMomentum: true });
});
