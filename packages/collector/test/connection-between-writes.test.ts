/**
 * connection-between-writes.test.ts: a sign-in or a `seorak home` while another process
 * saves connection.json. Each writes back the whole file with every home that it read, so
 * without a turn for each the later write loses the home that the earlier one added.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  listSavedConnections,
  loadSavedConnection,
  saveConnection,
  selectSavedConnection,
  type SavedConnection,
} from "../src/connection.ts";

const home = (id: string): SavedConnection & { home: object } => ({
  schemaVersion: 1,
  workerUrl: `https://${id}.example`,
  ingestToken: `srki_${"1".repeat(32)}`,
  readToken: `srkr_${"2".repeat(32)}`,
  home: { id, kind: "workspace", name: id },
});

let root: string;
let path: string;
let other: ChildProcess;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-connection-turns-"));
  path = join(root, "connection.json");
  // Only its process id is needed: a lock counts for as long as its process lives.
  other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
});

afterEach(() => {
  other.kill();
  rmSync(root, { recursive: true, force: true });
});

/** What another process does that has the turn: it has read the file, and adds `added`. */
function otherSave(stored: SavedConnection[], added: SavedConnection): { write(): void } {
  const lock = join(root, "settings.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, `owner-${other.pid}.t.json`), JSON.stringify({ pid: other.pid }));
  return {
    write() {
      const homes = [...stored, added].map(({ home, schemaVersion: _, ...rest }) => ({ ...home, ...rest }));
      writeFileSync(path, JSON.stringify({ schemaVersion: 2, activeHomeId: added.home!.id, homes }));
      rmSync(lock, { recursive: true });
    },
  };
}

const ids = () => listSavedConnections(path).map((saved) => saved.home?.id);

it("keeps the home that another sign-in adds at the same moment", async () => {
  await saveConnection(home("first"), path);
  const save = otherSave([home("first")], home("theirs"));
  const saved = saveConnection(home("mine"), path);
  await Promise.race([saved, delay(200)]);
  save.write();
  await saved;
  expect(ids()).toEqual(["first", "theirs", "mine"]);
  expect(loadSavedConnection(path)?.home?.id).toBe("mine");
});

it("keeps it too when a person switches homes meanwhile", async () => {
  await saveConnection(home("first"), path);
  const save = otherSave([home("first")], home("theirs"));
  const selected = selectSavedConnection("first", path);
  await Promise.race([selected, delay(200)]);
  save.write();
  expect((await selected)?.home?.id).toBe("first");
  expect(ids()).toEqual(["first", "theirs"]);
  expect(loadSavedConnection(path)?.home?.id).toBe("first");
});

it("makes no state folder for a home that nobody saved", async () => {
  expect(await selectSavedConnection("first", join(root, "none", "connection.json"))).toBeNull();
  expect(existsSync(join(root, "none"))).toBe(false);
});

it("saves no sign-in over a file that cannot be read, and says why", async () => {
  // Fails to be read like a file of another user, also for a test that runs as root.
  mkdirSync(path);
  const { home: _, ...unnamed } = home("mine");
  for (const connection of [home("mine"), unnamed]) {
    await expect(saveConnection(connection, path)).rejects.toThrow(
      "connection.json cannot be read right now, so nothing was saved",
    );
  }
  await expect(selectSavedConnection("mine", path)).rejects.toThrow("cannot be read right now");
  expect(readdirSync(root)).toEqual(["connection.json"]);
});

it("replaces a damaged file with the sign-in", async () => {
  writeFileSync(path, '{"schemaVersion":2,"homes":[');
  await saveConnection(home("mine"), path);
  expect(ids()).toEqual(["mine"]);
});

it("saves no sign-in over the homes of a newer version", async () => {
  const newer = JSON.stringify({ schemaVersion: 3, homes: [{ id: "first", ingestToken: "kept" }] });
  writeFileSync(path, newer);
  await expect(saveConnection(home("mine"), path)).rejects.toThrow("from a newer version");
  expect(readFileSync(path, "utf8")).toBe(newer);
});
