/**
 * Re-check of 4c25a319..55320165, R4: the daemon's ResourceScanner, given no
 * table reader, reads a group step's process table as the runner does, through
 * ps.ts `readProcessTable`, with the step's timeout and the real time.
 *
 * Its own file, so that its two mocks reach no other test. ps.ts's reader is a
 * recording fake that answers an empty table. Every spawn node:child_process
 * offers throws and is recorded, so nothing in this file runs ps or any other
 * process, and the last assertion says so.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createLinuxAdapter } from "../src/resources/platform/linux.ts";
import { readProcessTable } from "../src/resources/platform/ps.ts";
import type { PlatformAdapter, ProcessRecord, ProcessSnapshot } from "../src/resources/platform/types.ts";
import { ResourceScanner } from "../src/resources/scanner.ts";
import { openResourceStore } from "../src/resources/store.ts";
import type { DiscoveryContext } from "../src/resources/tools/index.ts";

const { spawned } = vi.hoisted(() => ({ spawned: [] as string[] }));

vi.mock(import("node:child_process"), async (importOriginal) => {
  const real = await importOriginal();
  const refuse =
    (name: string) =>
    (...args: unknown[]): never => {
      spawned.push(`${name} ${String(args[0])}`);
      throw new Error(`this file spawns nothing, but ${name} was called`);
    };
  const refused = Object.fromEntries(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"].map((name) => [name, refuse(name)]));
  return { ...real, ...refused, default: { ...real.default, ...refused } };
});

vi.mock(import("../src/resources/platform/ps.ts"), async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, readProcessTable: vi.fn(async (): Promise<ProcessRecord[] | null> => []) };
});

const DAY_MS = 86_400_000;
let base = "";
let temp = "";
let clock = 0;
const now = () => clock;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-scanner-default-reader-")));
  temp = join(base, "T");
  mkdirSync(join(base, "home"), { recursive: true });
  for (const name of ["live-git-1", "live-git-2"]) {
    mkdirSync(join(temp, name), { recursive: true });
    writeFileSync(join(temp, name, "f"), Buffer.alloc(1_000, 1));
  }
  // Past the temp quiet window for both members.
  clock = Date.now() + 3 * DAY_MS;
  vi.mocked(readProcessTable).mockClear();
  spawned.length = 0;
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function context(): DiscoveryContext {
  return {
    platform: "linux",
    home: join(base, "home"),
    tempDir: temp,
    cacheDir: null,
    xDir: null,
    uid: process.getuid?.() ?? null,
    repos: [],
    learnedTempPatterns: [],
    isProtected: () => false,
    git: { listWorktrees: async () => null, ignoredDirectories: async () => null },
  };
}

/** Linux's own measuring, in process; a snapshot with no process, taken at the clock. */
function adapter(): PlatformAdapter & { snapshots: number } {
  const linux = createLinuxAdapter({ fsType: () => 0xef53 });
  const snapshot = (): ProcessSnapshot => ({ takenAtMs: clock, processes: [], cwd: new Map(), text: new Map(), open: new Map() });
  const made: PlatformAdapter & { snapshots: number } = {
    platform: "linux",
    bytesBasis: "allocated_unshared",
    snapshots: 0,
    measureTree: (path, options) => linux.measureTree(path, options),
    measureMany: (items, options) => linux.measureMany(items, options),
    processSnapshot: async () => {
      made.snapshots += 1;
      return snapshot();
    },
    listeningPorts: async () => [],
    birthTimeMs: (path) => linux.birthTimeMs(path),
    volumeSpace: () => ({ totalBytes: 1_000_000, freeBytes: 250_000 }),
    syncState: async () => ({ synced: false }),
    isPrivacyProtected: () => false,
  };
  return made;
}

test("ResourceScanner with no reader reads a group step's table through ps.ts readProcessTable, with the step's timeout and the real time, and spawns nothing", async () => {
  const old = new Date(clock - 10 * DAY_MS);
  for (const name of ["live-git-1", "live-git-2"]) utimesSync(join(temp, name, "f"), old, old);
  const scanning = adapter();
  const directory = join(base, "seorak");
  const scanner = new ResourceScanner({ directory, adapter: scanning, context: () => context(), now, budgetMs: 0, sessions: () => null });
  const before = Date.now();
  let completed = false;
  for (let tick = 0; tick < 400 && !completed; tick += 1) {
    const snapshots = scanning.snapshots;
    const result = await scanner.tick();
    expect(result, `tick ${tick}: ${scanner.disabledReason}`).not.toBeNull();
    // The steps after the snapshot's own run five minutes on, past the 5 s it stands for.
    if (scanning.snapshots > snapshots) clock += 5 * 60_000;
    completed = result?.cycleCompleted === true;
  }
  const after = Date.now();
  scanner.close();
  expect(completed).toBe(true);
  const calls = vi.mocked(readProcessTable).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  for (const [timeoutMs, nowMs, ...rest] of calls) {
    // Each step starts with no budget left, so it asks with the 1 s floor; the time is the machine's, not the scan's.
    expect(timeoutMs).toBe(1_000);
    expect(nowMs).toBeGreaterThanOrEqual(before);
    expect(nowMs).toBeLessThanOrEqual(after);
    // The whole table, and the signal that ends `ps` when the scanner is closed.
    expect(rest).toEqual([undefined, undefined, expect.any(AbortSignal)]);
  }
  const opened = openResourceStore({ directory });
  if (!opened.ok) throw new Error(opened.reason);
  const labels = (opened.store.db.prepare("SELECT resource_id FROM resource WHERE gone_at IS NULL").all() as Array<{ resource_id: string }>).map(
    (row) => opened.store.getResource(row.resource_id)!.label,
  );
  opened.store.close();
  expect(labels).toContain("$TMP/live-*");
  expect(spawned).toEqual([]);
});
