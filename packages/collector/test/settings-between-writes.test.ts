/**
 * settings-between-writes.test.ts: a save while another process is saving the same file.
 * Each changes one part of what it read and writes the file whole, so without a turn for
 * each the later write puts back what the earlier one changed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncCaptureSettings } from "../src/capture-settings.ts";
import { createLocalPlaneServer } from "../src/local-plane.ts";

const REPO = "a".repeat(64);
const OTHER = "b".repeat(64);
let directory: string;
let other: ChildProcess;
let server: Server;
let base: string;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "seorak-settings-turns-"));
  vi.stubEnv("SEORAK_DIR", directory);
  // Only its process id is needed: a lock counts for as long as its process lives.
  other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  server = createLocalPlaneServer({ directory, assetsDirectory: null });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  other.kill();
  await new Promise((resolve) => server.close(resolve));
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** What another process does that has read `file` and is about to write it. */
function otherSave(file: string): { write(change: (stored: never) => unknown): void } {
  const lock = join(directory, "settings.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, `owner-${other.pid}.t.json`), JSON.stringify({ pid: other.pid }));
  const path = join(directory, file);
  const stored = JSON.parse(readFileSync(path, "utf8")) as never;
  return {
    write(change) {
      writeFileSync(path, JSON.stringify(change(stored)));
      rmSync(lock, { recursive: true });
    },
  };
}

const put = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const get = async (path: string) => (await (await fetch(`${base}${path}`)).json()) as unknown;

it.each([
  {
    file: "settings.json",
    path: "/settings",
    first: { projectThemes: { byRepo: {} } },
    theirs: { projectThemes: { byRepo: { [OTHER]: { color: "pink" } } } },
    mine: { projectThemes: { byRepo: { [REPO]: { color: "indigo" } } } },
    both: {
      projectThemes: { byRepo: { [OTHER]: { color: "pink" }, [REPO]: { color: "indigo" } } },
    },
  },
  {
    file: "capture.json",
    path: "/settings",
    first: { capture: {} },
    theirs: { lineCounts: false },
    mine: { capture: { toolchain: false } },
    both: { capture: { lineCounts: false, toolchain: false } },
  },
  {
    file: "chat-config.json",
    path: "/chat/config",
    first: { provider: "ollama" },
    theirs: { model: "theirs" },
    mine: { endpoint: "http://127.0.0.1:9999" },
    both: { model: "theirs", endpoint: "http://127.0.0.1:9999" },
  },
])("$file keeps both changes", async ({ file, path, first, theirs, mine, both }) => {
  expect((await put(path, first)).status).toBe(200);
  const save = otherSave(file);
  const answer = put(path, mine);
  await Promise.race([answer, delay(200)]);
  save.write((stored) => ({ ...(stored as object), ...theirs }));
  expect((await answer).status).toBe(200);
  expect(await get(path)).toMatchObject(both);
});

it("saves nothing and says so while another save does not end", async () => {
  expect((await put("/settings", { projectThemes: { byRepo: {} } })).status).toBe(200);
  const before = readFileSync(join(directory, "settings.json"), "utf8");
  otherSave("settings.json");
  const answer = await put("/settings", { projectArchive: { byRepo: {} } });
  expect(answer.status).toBe(503);
  expect(await answer.json()).toEqual({
    error: `another save is not finished yet, so nothing was saved. Try again. If no Seorak command is running and this stays, delete ${join(directory, "settings.lock")}`,
  });
  expect(readFileSync(join(directory, "settings.json"), "utf8")).toBe(before);
});

it("saves nothing in a folder that a purge took away", async () => {
  rmSync(directory, { recursive: true });
  expect((await put("/settings", { capture: { lineCounts: false } })).status).toBe(500);
  expect(existsSync(directory)).toBe(false);
});

it("lets the daemon take the hosted switches only when the other save has ended", async () => {
  await put("/settings", { capture: {} });
  const save = otherSave("capture.json");
  vi.stubGlobal("fetch", async () => Response.json({ capture: { toolchain: false } }));
  const synced = syncCaptureSettings("http://worker.test");
  await Promise.race([synced, delay(200)]);
  save.write((stored) => ({ ...(stored as object), lineCounts: false }));
  await synced;
  vi.unstubAllGlobals();
  expect(await get("/settings")).toMatchObject({ capture: { toolchain: false, lineCounts: true } });
});
