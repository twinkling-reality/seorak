import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cmdHome } from "../src/cli/connect.ts";
import { saveConnection } from "../src/connection.ts";
import { managedSyncHomePath } from "../src/paths.ts";
import { managedCellAnswer } from "./support/managed-cell.ts";

const connection = (id: string, digit: string) => ({
  schemaVersion: 1 as const,
  workerUrl: `https://${id}.test`,
  ingestToken: `srki_${digit.repeat(32)}_${"2".repeat(64)}`,
  readToken: `srkr_${digit.repeat(32)}_${"4".repeat(64)}`,
  home: { id, kind: "workspace" as const, name: id },
});

let root = "";
const printed: string[] = [];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "seorak-home-switch-"));
  vi.stubEnv("SEORAK_DIR", root);
  vi.stubEnv("SEORAK_CONTROL_DIR", join(root, "control"));
  vi.spyOn(console, "log").mockImplementation((line: string) => void printed.push(line));
  await saveConnection(connection("atlas", "1"));
  await saveConnection(connection("borealis", "3"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  printed.length = 0;
  rmSync(root, { recursive: true, force: true });
});

it("says at a switch that this computer already syncs with another home", async () => {
  const { openLocalHistory } = await import("../src/local-store.ts");
  const database = openLocalHistory(root);
  database.exec("INSERT OR IGNORE INTO local_sync_state (scope) VALUES ('managed')");
  database.exec("UPDATE local_sync_state SET next_sequence = 4 WHERE scope = 'managed'");
  database.close();
  writeFileSync(managedSyncHomePath(root), JSON.stringify({ home: "cell-of-atlas", epoch: 0 }));
  vi.stubGlobal("fetch", async (url: string) => {
    const answer = managedCellAnswer(new URL(url).pathname, "GET", "", Date.now(), []);
    return Response.json(answer);
  });
  expect(await cmdHome(["borealis"], {})).toBe(0);
  expect(printed.join("\n")).toContain("this computer already syncs with another home");
});

it("says nothing of it on a computer that has never synced", async () => {
  const asked = vi.fn();
  vi.stubGlobal("fetch", asked);
  expect(await cmdHome(["borealis"], {})).toBe(0);
  expect(printed.join("\n")).not.toContain("another home");
  expect(asked).not.toHaveBeenCalled();
});
