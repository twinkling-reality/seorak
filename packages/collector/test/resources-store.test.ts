/*
 * The resource store (ADR 011 decision 11): its own file, its own schema
 * version, and a daemon that never refuses to start over it. An unknown or
 * unreadable store is moved aside and rebuilt, because everything in it can be
 * rebuilt by rescanning. Nothing here may touch history.sqlite.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { RESOURCE_REF_PATTERN } from "@seorak/types";
import {
  RESOURCE_STORE_SCHEMA_VERSION,
  TEMP_MEMBER_FLAGS,
  RESOURCE_REMEASURE_MS,
  TEMP_MEMBER_FLAGS_ALL,
  openResourceStore,
  openResourceStoreReadOnly,
  type ResourceRecord,
  type ResourceStore,
  type TempMemberSighting,
  sizeDue,
} from "../src/resources/store.ts";
import { resourcesDatabasePath } from "../src/resources/paths.ts";
import { leakIdFor, resourceIdFor } from "../src/resources/ids.ts";
import { layerFor } from "../src/resources/model.ts";
import { NOW, TEMP_ROOT, sampleGroupRecord, sampleLeak, sampleRecord } from "./fixtures/resources/records.ts";
import { STORE_V1_SCHEMA } from "./fixtures/resources/store-v1.ts";
import { STORE_V2_SCHEMA } from "./fixtures/resources/store-v2.ts";
import { STORE_V3_SCHEMA } from "./fixtures/resources/store-v3.ts";
import { STORE_V4_SCHEMA } from "./fixtures/resources/store-v4.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-resources-store-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function storeFiles(): string[] {
  return readdirSync(dir).sort();
}

describe("paths and ids", () => {
  test("the store lives in the collector dir, honoring SEORAK_DIR", () => {
    expect(resourcesDatabasePath(dir)).toBe(join(dir, "resources.sqlite"));
    const previous = process.env.SEORAK_DIR;
    process.env.SEORAK_DIR = dir;
    try {
      expect(resourcesDatabasePath()).toBe(join(realpathSync(dir), "resources.sqlite"));
    } finally {
      process.env.SEORAK_DIR = previous;
    }
  });

  test("a resource id is stable for the same kind and location", () => {
    const a = resourceIdFor("worktree", { type: "path", path: "/r/.claude/worktrees/x" });
    expect(a).toMatch(RESOURCE_REF_PATTERN);
    expect(resourceIdFor("worktree", { type: "path", path: "/r/.claude/worktrees/x" })).toBe(a);
    expect(resourceIdFor("worktree", { type: "path", path: "/r/.claude/worktrees/y" })).not.toBe(a);
    expect(resourceIdFor("cache", { type: "path", path: "/r/.claude/worktrees/x" })).not.toBe(a);
    const proc = resourceIdFor("process", { type: "process", pid: 10, startedAtMs: 5 });
    expect(proc).toMatch(RESOURCE_REF_PATTERN);
    expect(resourceIdFor("process", { type: "process", pid: 10, startedAtMs: 6 })).not.toBe(proc);
    expect(
      resourceIdFor("port", { type: "port", port: 3000, pid: 10, startedAtMs: 5 }),
    ).toMatch(RESOURCE_REF_PATTERN);
  });

  test("a leak id is stable per tool, kind, pattern and project", () => {
    const a = leakIdFor({ tool: "test-harness", kind: "temp_dir", pattern: "live-git-*", repoId: "r" });
    expect(a).toMatch(/^leak_[0-9a-f]{32}$/);
    expect(leakIdFor({ tool: "test-harness", kind: "temp_dir", pattern: "live-git-*", repoId: "r" })).toBe(a);
    expect(leakIdFor({ tool: "test-harness", kind: "temp_dir", pattern: "live-git-*", repoId: null })).not.toBe(a);
  });

  test("layers follow decision 9", () => {
    expect(layerFor("dependencies", "project")).toBe("sediment");
    expect(layerFor("build_output", "project")).toBe("sediment");
    expect(layerFor("worktree", "project")).toBe("surface");
    expect(layerFor("agent_data", "project")).toBe("surface");
    expect(layerFor("agent_data", "machine")).toBe("machine");
    expect(layerFor("temp_dir", "project")).toBe("water");
    expect(layerFor("temp_dir", "machine")).toBe("water");
    expect(layerFor("cache", "machine")).toBe("machine");
    expect(layerFor("process", "project")).toBeNull();
    expect(layerFor("port", "machine")).toBeNull();
    expect(layerFor("mcp_server", "machine")).toBeNull();
  });
});

describe("opening the store", () => {
  test("a fresh store gets its own schema version and owner-only mode", () => {
    const opened = openResourceStore({ directory: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    opened.store.close();
    const path = resourcesDatabasePath(dir);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const raw = new DatabaseSync(path);
    try {
      const row = raw.prepare("PRAGMA user_version").get() as { user_version: number };
      expect(row.user_version).toBe(RESOURCE_STORE_SCHEMA_VERSION);
    } finally {
      raw.close();
    }
  });

  test("reopening keeps rows", () => {
    const first = openResourceStore({ directory: dir });
    if (!first.ok) throw new Error(first.reason);
    first.store.upsertResource(sampleRecord());
    first.store.close();
    const second = openResourceStore({ directory: dir });
    if (!second.ok) throw new Error(second.reason);
    expect(second.store.getResource(sampleRecord().resourceId)).toEqual(sampleRecord());
    second.store.close();
  });

  test("a store that was read-only for a while can be written again", () => {
    const open = () => {
      const opened = openResourceStore({ directory: dir });
      if (!opened.ok) throw new Error(opened.reason);
      return opened.store;
    };
    open().close();
    chmodSync(resourcesDatabasePath(dir), 0o400);
    open().close();
    chmodSync(resourcesDatabasePath(dir), 0o600);
    const store = open();
    store.upsertResource(sampleRecord());
    expect(store.getResource(sampleRecord().resourceId)).toEqual(sampleRecord());
    store.close();
  });

  test("an unknown schema version is moved aside and rebuilt, never thrown", () => {
    const path = resourcesDatabasePath(dir);
    const foreign = new DatabaseSync(path);
    foreign.exec("CREATE TABLE marker (x TEXT); INSERT INTO marker VALUES ('old'); PRAGMA user_version = 99;");
    foreign.close();

    const opened = openResourceStore({ directory: dir, now: () => new Date(NOW) });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.movedAside).toMatch(/resources\.sqlite\.unusable-/);
    expect(opened.store.getResource(sampleRecord().resourceId)).toBeNull();
    opened.store.close();

    const aside = storeFiles().filter((name) => name.startsWith("resources.sqlite.unusable-") && !name.endsWith("-wal") && !name.endsWith("-shm"));
    expect(aside).toHaveLength(1);
    const kept = new DatabaseSync(join(dir, aside[0]!));
    try {
      expect(kept.prepare("SELECT x FROM marker").get()).toEqual({ x: "old" });
    } finally {
      kept.close();
    }
  });

  test("a file that is not a database is moved aside and rebuilt", () => {
    writeFileSync(resourcesDatabasePath(dir), "not a database at all, just bytes ".repeat(200));
    const opened = openResourceStore({ directory: dir, now: () => new Date(NOW) });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.movedAside).not.toBeNull();
    opened.store.upsertResource(sampleRecord());
    opened.store.close();
  });

  test("a version-0 database holding someone else's tables is moved aside", () => {
    const foreign = new DatabaseSync(resourcesDatabasePath(dir));
    foreign.exec("CREATE TABLE not_ours (x TEXT);");
    foreign.close();
    const opened = openResourceStore({ directory: dir, now: () => new Date(NOW) });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.movedAside).not.toBeNull();
    opened.store.close();
  });

  test("two unknown stores in a row get distinct aside names", () => {
    for (let i = 0; i < 2; i += 1) {
      const foreign = new DatabaseSync(resourcesDatabasePath(dir));
      foreign.exec("PRAGMA user_version = 77; CREATE TABLE IF NOT EXISTS t (x);");
      foreign.close();
      const opened = openResourceStore({ directory: dir, now: () => new Date(NOW) });
      if (!opened.ok) throw new Error(opened.reason);
      opened.store.close();
    }
    const aside = storeFiles().filter((name) => /^resources\.sqlite\.unusable-[^-]+(-\d+)?$/.test(name));
    expect(aside).toHaveLength(2);
  });

  test("a store path that is a directory or a symlink is refused and left alone", () => {
    mkdirSync(resourcesDatabasePath(dir));
    const asDir = openResourceStore({ directory: dir });
    expect(asDir.ok).toBe(false);
    if (!asDir.ok) expect(asDir.reason).toMatch(/not a regular file/);
    expect(lstatSync(resourcesDatabasePath(dir)).isDirectory()).toBe(true);
    rmSync(resourcesDatabasePath(dir), { recursive: true });

    const target = join(dir, "elsewhere.sqlite");
    writeFileSync(target, "x");
    symlinkSync(target, resourcesDatabasePath(dir));
    const asLink = openResourceStore({ directory: dir });
    expect(asLink.ok).toBe(false);
    expect(lstatSync(resourcesDatabasePath(dir)).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("x");
  });

  test("an unusable directory is reported, not thrown", () => {
    const blocker = join(dir, "file-not-dir");
    writeFileSync(blocker, "x");
    const opened = openResourceStore({ directory: join(blocker, "nested") });
    expect(opened.ok).toBe(false);
  });

  test("history.sqlite is never opened or changed", () => {
    const history = join(dir, "history.sqlite");
    writeFileSync(history, "sentinel");
    const before = statSync(history);
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    opened.store.upsertResource(sampleRecord());
    opened.store.close();
    const after = statSync(history);
    expect(readFileSync(history, "utf8")).toBe("sentinel");
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
    expect(storeFiles().filter((name) => !name.startsWith("resources.sqlite"))).toEqual([
      "history.sqlite",
    ]);
  });
});

describe("the read-only opener", () => {
  test("returns null when the store is absent, and creates nothing", () => {
    expect(openResourceStoreReadOnly(dir)).toBeNull();
    expect(storeFiles()).toEqual([]);
  });

  test("returns null on an unknown version and moves nothing", () => {
    const foreign = new DatabaseSync(resourcesDatabasePath(dir));
    foreign.exec("PRAGMA user_version = 99;");
    foreign.close();
    expect(openResourceStoreReadOnly(dir)).toBeNull();
    expect(storeFiles()).toEqual(["resources.sqlite"]);
  });

  test("reads a store whose writer has closed", () => {
    const writer = openResourceStore({ directory: dir });
    if (!writer.ok) throw new Error(writer.reason);
    writer.store.upsertResource(sampleRecord());
    writer.store.close();
    const reader = openResourceStoreReadOnly(dir);
    expect(reader).not.toBeNull();
    expect(reader!.getResource(sampleRecord().resourceId)?.label).toBe("node_modules");
    reader!.close();
  });

  test("reads what the writer wrote", () => {
    const writer = openResourceStore({ directory: dir });
    if (!writer.ok) throw new Error(writer.reason);
    writer.store.upsertResource(sampleRecord());
    const reader = openResourceStoreReadOnly(dir);
    expect(reader).not.toBeNull();
    expect(reader!.getResource(sampleRecord().resourceId)?.label).toBe("node_modules");
    expect(() => reader!.upsertResource(sampleRecord())).toThrow();
    reader!.close();
    writer.store.close();
  });
});

describe("rows and state", () => {
  test("path, process and port rows round-trip", () => {
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    const processRow = sampleRecord({
      resourceId: resourceIdFor("process", { type: "process", pid: 4242, startedAtMs: 1_000 }),
      kind: "process",
      tool: "chrome",
      scope: "machine",
      repoId: null,
      repoLabel: null,
      location: { type: "process", pid: 4242, startedAtMs: 1_000 },
      root: null,
      device: null,
      inode: null,
      label: "chrome-headless",
      layer: null,
      bytes: { apparent: null, private: null, basis: null, measuredAt: null, topMtimeMs: null },
    });
    const portRow = sampleRecord({
      resourceId: resourceIdFor("port", { type: "port", port: 9222, pid: 4242, startedAtMs: 1_000 }),
      kind: "port",
      tool: "chrome",
      scope: "machine",
      repoId: null,
      repoLabel: null,
      location: { type: "port", port: 9222, pid: 4242, startedAtMs: 1_000 },
      root: null,
      device: null,
      inode: null,
      label: "9222",
      layer: null,
      owner: { sessionId: "s1", agent: "claude-code", attribution: "lineage", state: "live", command: "chrome-headless" },
      classification: { state: "needs_review", reasons: ["in_use", "unverified"], checkedAt: NOW, fingerprint: "b".repeat(64) },
    });
    for (const row of [sampleRecord(), processRow, portRow]) {
      store.upsertResource(row);
      expect(store.getResource(row.resourceId)).toEqual(row);
    }
    store.close();
  });

  test("an update replaces the row and keeps firstSeenAt", () => {
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    store.upsertResource(sampleRecord());
    store.upsertResource(
      sampleRecord({ firstSeenAt: "2026-12-07T00:00:00.000Z", label: "node_modules", lastSeenAt: "2026-12-07T00:00:00.000Z" }),
    );
    const row = store.getResource(sampleRecord().resourceId)!;
    expect(row.firstSeenAt).toBe(NOW);
    expect(row.lastSeenAt).toBe("2026-12-07T00:00:00.000Z");
    store.close();
  });

  test("the schema refuses values outside the closed lists", () => {
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    const bad = sampleRecord({ kind: "source" as never });
    expect(() => opened.store.upsertResource(bad)).toThrow();
    const badState = sampleRecord({
      classification: { state: "junk" as never, reasons: [], checkedAt: NOW, fingerprint: "a".repeat(64) },
    });
    expect(() => opened.store.upsertResource(badState)).toThrow();
    opened.store.close();
  });

  test("marking rows gone keeps them for leak survival", () => {
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    store.upsertResource(sampleRecord());
    expect(store.markGone([sampleRecord().resourceId], "2026-12-06T13:00:00.000Z")).toBe(1);
    expect(store.getResource(sampleRecord().resourceId)?.goneAt).toBe("2026-12-06T13:00:00.000Z");
    expect(store.markGone([sampleRecord().resourceId], "2026-12-06T14:00:00.000Z")).toBe(0);
    store.close();
  });

  test("scan state round-trips JSON values", () => {
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    expect(store.readState("cursor")).toBeNull();
    store.writeState("cursor", { root: "tmp", after: "live-git-1" }, NOW);
    expect(store.readState("cursor")).toEqual({ root: "tmp", after: "live-git-1" });
    store.writeState("cursor", null, NOW);
    expect(store.readState("cursor")).toBeNull();
    store.close();
  });

  test("bedrock measurements are kept per project", () => {
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    store.writeBedrock({ repoId: "repo-a", repoLabel: "alpha", privateBytes: 500, measuredAt: NOW });
    store.writeBedrock({ repoId: "repo-a", repoLabel: "alpha", privateBytes: null, measuredAt: NOW });
    expect(store.readBedrock("repo-a")).toEqual({ repoId: "repo-a", repoLabel: "alpha", privateBytes: null, measuredAt: NOW });
    store.close();
  });

  test("nothing but the store's own files is written", () => {
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    opened.store.upsertResource(sampleRecord());
    opened.store.close();
    for (const name of storeFiles()) expect(name.startsWith("resources.sqlite")).toBe(true);
    expect(existsSync(resourcesDatabasePath(dir))).toBe(true);
  });
});

function opened(options: { home?: string } = {}): ResourceStore {
  const result = openResourceStore({ directory: dir, ...options });
  if (!result.ok) throw new Error(result.reason);
  return result.store;
}

describe("group rows", () => {
  test("a temp group row round-trips with its member counts, and other rows carry none", () => {
    const store = opened();
    const matched = sampleGroupRecord("live-git-*", { group: { members: 3, measuredMembers: 2, eligible: 1, eligibleBytes: 40 } });
    const quiet = sampleGroupRecord("pytest-*", { group: { members: 2, measuredMembers: 2, eligible: 0, eligibleBytes: 0 } });
    const other = sampleGroupRecord(null, { group: { members: 5, measuredMembers: 0, eligible: null, eligibleBytes: null } });
    for (const row of [matched, quiet, other, sampleRecord()]) {
      store.upsertResource(row);
      expect(store.getResource(row.resourceId)).toEqual(row);
    }
    expect(matched.resourceId).not.toBe(other.resourceId);
    expect(store.getResource(sampleRecord().resourceId)?.group).toBeNull();
    store.close();
  });

  test("the schema refuses a group without counts, counts on a non-group, or more measured than members", () => {
    const store = opened();
    expect(() => store.upsertResource(sampleGroupRecord("live-git-*", { group: null }))).toThrow();
    expect(() => store.upsertResource(sampleRecord({ group: { members: 1, measuredMembers: 0, eligible: null, eligibleBytes: null } }))).toThrow();
    expect(() => store.upsertResource(sampleGroupRecord("live-git-*", { group: { members: 1, measuredMembers: 2, eligible: null, eligibleBytes: null } }))).toThrow();
    expect(() => store.upsertResource(sampleGroupRecord("live-git-*", { root: "/fixture/elsewhere" }))).toThrow();
    store.close();
  });

  test("the schema holds 0 <= eligible <= measured, the two values null together, and no bytes without an eligible member", () => {
    const store = opened();
    const group = (eligible: number | null, eligibleBytes: number | null) =>
      sampleGroupRecord("live-git-*", { group: { members: 3, measuredMembers: 2, eligible, eligibleBytes } });
    for (const [eligible, bytes] of [[null, null], [0, 0], [1, 0], [2, 70]] as const) {
      expect(() => store.upsertResource(group(eligible, bytes)), `${eligible} ${bytes}`).not.toThrow();
      expect(store.getResource(group(eligible, bytes).resourceId)!.group).toEqual({ members: 3, measuredMembers: 2, eligible, eligibleBytes: bytes });
    }
    for (const [eligible, bytes] of [[3, 70], [-1, 0], [1, null], [null, 5], [1, -1], [0, 5]] as const) {
      expect(() => store.upsertResource(group(eligible, bytes)), `${eligible} ${bytes}`).toThrow();
    }
    // A row that is no group carries neither value, whoever writes it.
    const path = sampleRecord();
    store.upsertResource(path);
    for (const column of ["group_eligible", "group_eligible_bytes"]) {
      expect(() => store.db.prepare(`UPDATE resource SET ${column} = 0 WHERE resource_id = ?`).run(path.resourceId), column).toThrow();
    }
    expect(() => store.db.prepare("UPDATE resource SET group_eligible = 0, group_eligible_bytes = 0 WHERE resource_id = ?").run(path.resourceId)).toThrow();
    store.close();
  });
});

describe("labels, leak patterns and leak commands never hold a location", () => {
  const home = "/fixture/home/dev";
  const refused: Array<[string, string]> = [
    ["an absolute path", "node in /srv/app"],
    ["a ~/ path", "~/.cache/uv"],
    ["the home directory", `see${home}/x`],
    ["the home directory as an agent folder name", "claude-code -fixture-home-dev-alpha"],
  ];
  const allowed = ["$TMP/live-git-*", "<home>/.cache/uv", "alpha/node_modules", ":3000 node", "node:vitest", "-~-dev-alpha", "other temp entries"];

  for (const [form, text] of refused) {
    test(`refuses ${form} at write`, () => {
      const store = opened({ home });
      expect(() => store.upsertResource(sampleRecord({ label: text }))).toThrow(/location/);
      expect(() => store.upsertLeak(sampleLeak({ pattern: text }))).toThrow(/location/);
      expect(() => store.upsertLeak(sampleLeak({ command: text }))).toThrow(/location/);
      expect(store.getResource(sampleRecord().resourceId)).toBeNull();
      expect(store.listLeakRecords(7)).toEqual([]);
      store.close();
    });
  }

  test("placeholders, temp labels, ports, and command descriptors are written", () => {
    const store = opened({ home });
    for (const text of allowed) {
      store.upsertResource(sampleRecord({ label: text }));
      store.upsertLeak(sampleLeak({ pattern: text, command: text }));
      expect(store.getResource(sampleRecord().resourceId)?.label).toBe(text);
      expect(store.listLeakRecords(7)[0]).toMatchObject({ pattern: text, command: text });
    }
    store.close();
  });
});

describe("upgrading a version 1 store", () => {
  test("drops the per-entry temp rows, which come back as group members, and keeps every other row and state", () => {
    const path = resourcesDatabasePath(dir);
    const raw = new DatabaseSync(path);
    raw.exec(STORE_V1_SCHEMA);
    raw.exec("PRAGMA user_version = 1");
    const insert = raw.prepare(`INSERT INTO resource (resource_id, kind, tool, scope, repo_id, repo_label, location_type, path, pid,
      process_started_at_ms, port, root, device, inode, label, layer, rule_id, pattern, owner_session_id, owner_agent, attribution,
      owner_state, owner_command, bytes_apparent, bytes_private, bytes_basis, bytes_measured_at, bytes_top_mtime_ms, clone_group,
      first_seen_at, born_at, last_activity_at, last_seen_at, gone_at, state, reasons_json, checked_at, fingerprint, fix, prevent, facts_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const kept = sampleRecord();
    const processRow = sampleRecord({
      resourceId: resourceIdFor("process", { type: "process", pid: 7, startedAtMs: 9 }),
      kind: "process",
      tool: "chrome",
      scope: "machine",
      repoId: null,
      repoLabel: null,
      location: { type: "process", pid: 7, startedAtMs: 9 },
      root: null,
      device: null,
      inode: null,
      label: "chrome:headless",
      layer: null,
      bytes: { apparent: null, private: 5, basis: "rss", measuredAt: NOW, topMtimeMs: null },
    });
    const v1Row = (record: ReturnType<typeof sampleRecord>) => {
      const location = record.location;
      return [
        record.resourceId, record.kind, record.tool, record.scope, record.repoId, record.repoLabel, location.type,
        location.type === "path" ? location.path : null,
        location.type === "process" || location.type === "port" ? location.pid : null,
        location.type === "process" || location.type === "port" ? location.startedAtMs : null,
        location.type === "port" ? location.port : null,
        record.root, record.device, record.inode, record.label, record.layer, record.ruleId, record.pattern,
        record.owner.sessionId, record.owner.agent, record.owner.attribution, record.owner.state, record.owner.command,
        record.bytes.apparent, record.bytes.private, record.bytes.basis, record.bytes.measuredAt, record.bytes.topMtimeMs,
        record.cloneGroup, record.firstSeenAt, record.bornAt, record.lastActivityAt, record.lastSeenAt, record.goneAt,
        record.classification.state, JSON.stringify(record.classification.reasons), record.classification.checkedAt,
        record.classification.fingerprint, record.fix, record.prevent, JSON.stringify(record.facts),
      ];
    };
    const tempRows = ["live-git-1", "audit-2", "TemporaryItems"].map((name) =>
      sampleRecord({
        resourceId: resourceIdFor("temp_dir", { type: "path", path: `${TEMP_ROOT}/${name}` }),
        kind: "temp_dir",
        tool: "test-harness",
        scope: "machine",
        repoId: null,
        repoLabel: null,
        location: { type: "path", path: `${TEMP_ROOT}/${name}` },
        root: TEMP_ROOT,
        label: `$TMP/${name}`,
        layer: "water",
      }),
    );
    for (const record of [kept, processRow, ...tempRows]) insert.run(...v1Row(record));
    raw.prepare("INSERT INTO scan_state (key, value_json, updated_at) VALUES ('pass', '{\"completedAt\":\"x\"}', ?)").run(NOW);
    raw.prepare("INSERT INTO bedrock (repo_id, repo_label, private_bytes, measured_at) VALUES ('repo-a', 'alpha', 9, ?)").run(NOW);
    raw.close();

    const result = openResourceStore({ directory: dir });
    if (!result.ok) throw new Error(result.reason);
    const { store } = result;
    expect(result.movedAside).toBeNull();
    expect(storeFiles().filter((name) => name.includes("unusable"))).toEqual([]);
    expect(Number((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(RESOURCE_STORE_SCHEMA_VERSION);
    expect(store.getResource(kept.resourceId)).toEqual(upgradedTo6(kept));
    expect(store.getResource(processRow.resourceId)).toEqual(processRow);
    for (const row of tempRows) expect(store.getResource(row.resourceId)).toBeNull();
    expect(store.readState("pass")).toEqual({ completedAt: "x" });
    expect(store.readBedrock("repo-a")?.privateBytes).toBe(9);
    // The member tables exist and work.
    store.recordTempMembers(TEMP_ROOT, [sighting("live-git-1", GROUP_A)], 1_000);
    expect(store.tempGroupTotals().map((group) => group.members)).toEqual([1]);
    store.close();
  });
});

describe("upgrading a version 2 store", () => {
  test("keeps every temp member, unsized so it is walked again for what its walk finds inside, and lets it carry that", () => {
    const path = resourcesDatabasePath(dir);
    const raw = new DatabaseSync(path);
    raw.exec(STORE_V2_SCHEMA);
    raw.exec("PRAGMA user_version = 2");
    raw.prepare("INSERT INTO temp_root (root_no, path) VALUES (1, ?)").run(TEMP_ROOT);
    raw.prepare("INSERT INTO temp_group (group_no, resource_id, other) VALUES (1, ?, 0)").run(GROUP_A);
    raw
      .prepare(
        `INSERT INTO temp_member (root_no, name, group_no, inode, born_ms, first_seen_ms, seen_ms, gone_ms, top_mtime_ms,
          measured_ms, bytes_private, bytes_apparent, newest_ms, flags)
          VALUES (1, ?, 1, ?, 500, 1000, 2000, NULL, 600, ?, ?, ?, ?, ?)`,
      )
      .run("live-git-1", 7, 1_100, 40, 50, 900, TEMP_MEMBER_FLAGS.unreadable | TEMP_MEMBER_FLAGS.sharedHardLinks);
    raw
      .prepare(
        `INSERT INTO temp_member (root_no, name, group_no, inode, born_ms, first_seen_ms, seen_ms, gone_ms, top_mtime_ms,
          measured_ms, bytes_private, bytes_apparent, newest_ms, flags)
          VALUES (1, ?, 1, ?, NULL, 1000, 2000, 1500, 600, NULL, NULL, NULL, NULL, 0)`,
      )
      .run("live-git-2", 8);
    raw.prepare("INSERT INTO scan_state (key, value_json, updated_at) VALUES ('pass', '{\"completedAt\":\"x\"}', ?)").run(NOW);
    raw.close();

    const result = openResourceStore({ directory: dir });
    if (!result.ok) throw new Error(result.reason);
    const { store } = result;
    expect(result.movedAside).toBeNull();
    expect(Number((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(RESOURCE_STORE_SCHEMA_VERSION);
    expect(store.readState("pass")).toEqual({ completedAt: "x" });
    const members = store.listTempMembers(GROUP_A, { limit: 10 });
    expect(members.map((member) => member.name)).toEqual(["live-git-1"]);
    // A version 2 walk never looked for a checkout or a credential name, so its clear bits cannot read as none found.
    expect(members[0]).toMatchObject({
      inode: 7, bornMs: 500, firstSeenMs: 1_000, seenMs: 2_000, measuredMs: null, privateBytes: 40, apparentBytes: 50, newestMs: 900, flags: 5,
    });
    expect(store.dueTempMembers(10).map((member) => member.name)).toEqual(["live-git-1"]);
    expect(RESOURCE_STORE_SCHEMA_VERSION).toBe(6);
    const found = TEMP_MEMBER_FLAGS.checkoutInside | TEMP_MEMBER_FLAGS.credentialNames;
    expect(found).toBe(24);
    store.storeTempMemberMeasure(TEMP_ROOT, "live-git-1", { privateBytes: 41, apparentBytes: 51, newestMs: 901, flags: found }, 3_000);
    expect(store.listTempMembers(GROUP_A, { limit: 10 }).find((member) => member.name === "live-git-1")?.flags).toBe(found);
    // The gone member is kept, still gone, for leak survival.
    expect({ ...(store.db.prepare("SELECT name, gone_ms FROM temp_member WHERE name = 'live-git-2'").get() as object) }).toEqual({
      name: "live-git-2",
      gone_ms: 1_500,
    });
    store.close();
  });
});

/** The resource columns a version 3 store has, in order. */
const V3_COLUMNS = `resource_id, kind, tool, scope, repo_id, repo_label, location_type, path, pid,
  process_started_at_ms, port, root, device, inode, label, layer, rule_id, pattern, owner_session_id, owner_agent, attribution,
  owner_state, owner_command, bytes_apparent, bytes_private, bytes_basis, bytes_measured_at, bytes_top_mtime_ms, clone_group,
  first_seen_at, born_at, last_activity_at, last_seen_at, gone_at, state, reasons_json, checked_at, fingerprint, fix, prevent, facts_json,
  group_pattern, group_members, group_measured`;

/** A record's values for `V3_COLUMNS`. */
function v3Row(record: ReturnType<typeof sampleRecord>) {
  const location = record.location;
  return [
    record.resourceId, record.kind, record.tool, record.scope, record.repoId, record.repoLabel, location.type,
    location.type === "path" ? location.path : null,
    location.type === "process" || location.type === "port" ? location.pid : null,
    location.type === "process" || location.type === "port" ? location.startedAtMs : null,
    location.type === "port" ? location.port : null,
    record.root, record.device, record.inode, record.label, record.layer, record.ruleId, record.pattern,
    record.owner.sessionId, record.owner.agent, record.owner.attribution, record.owner.state, record.owner.command,
    record.bytes.apparent, record.bytes.private, record.bytes.basis, record.bytes.measuredAt, record.bytes.topMtimeMs,
    record.cloneGroup, record.firstSeenAt, record.bornAt, record.lastActivityAt, record.lastSeenAt, record.goneAt,
    record.classification.state, JSON.stringify(record.classification.reasons), record.classification.checkedAt,
    record.classification.fingerprint, record.fix, record.prevent, JSON.stringify(record.facts),
    location.type === "group" ? location.pattern : null, record.group?.members ?? null, record.group?.measuredMembers ?? null,
  ];
}

describe("upgrading a version 4 store (U6b3a B1)", () => {
  /** A version 4 file holding one group, a measured member with bits set, a measured clean one, and a gone one. */
  function v4Store() {
    const raw = new DatabaseSync(resourcesDatabasePath(dir));
    raw.exec(STORE_V4_SCHEMA);
    raw.exec("PRAGMA user_version = 4");
    raw.prepare("INSERT INTO temp_root (root_no, path) VALUES (1, ?)").run(TEMP_ROOT);
    raw.prepare("INSERT INTO temp_group (group_no, resource_id, other) VALUES (1, ?, 0)").run(GROUP_A);
    const member = raw.prepare(
      `INSERT INTO temp_member (root_no, name, group_no, inode, born_ms, first_seen_ms, seen_ms, gone_ms, top_mtime_ms,
        measured_ms, bytes_private, bytes_apparent, newest_ms, flags) VALUES (1, ?, 1, ?, ?, 1000, 2000, ?, 600, ?, ?, ?, ?, ?)`,
    );
    member.run("live-git-1", 7, 500, null, 1_100, 40, 50, 900, TEMP_MEMBER_FLAGS.checkoutInside | TEMP_MEMBER_FLAGS.credentialNames);
    member.run("live-git-2", 8, 500, null, 1_100, 60, 70, 900, 0);
    member.run("live-git-3", 9, null, 1_500, null, null, null, null, 0);
    raw.prepare("INSERT INTO scan_state (key, value_json, updated_at) VALUES ('pass', '{\"completedAt\":\"x\"}', ?)").run(NOW);
    const before = raw.prepare("SELECT * FROM temp_member ORDER BY name").all().map((row) => ({ ...(row as Record<string, unknown>) }));
    raw.close();
    return before;
  }

  test("copies every member unsized, so no walk that read no status change time, owner or mode counts it, and keeps the rest", () => {
    const before = v4Store();
    const result = openResourceStore({ directory: dir });
    if (!result.ok) throw new Error(result.reason);
    const { store } = result;
    expect(result.movedAside).toBeNull();
    expect(Number((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(RESOURCE_STORE_SCHEMA_VERSION);
    expect(store.db.prepare("SELECT * FROM temp_member ORDER BY name").all().map((row) => ({ ...(row as Record<string, unknown>) }))).toEqual(
      before.map((row) => ({ ...row, measured_ms: null })),
    );
    expect(store.dueTempMembers(10).map((member) => member.name)).toEqual(["live-git-1", "live-git-2"]);
    // Unsized, the clean one counts for nothing until it is walked again.
    const all = { quietBeforeMs: Number.MAX_SAFE_INTEGER, flagMask: 0, inUse: [], setAside: [], ownerLive: [], ownerUnknown: [] };
    expect(store.tempGroupEligibility(GROUP_A, all)).toMatchObject({ eligible: 0, eligibleBytes: 0 });
    expect(store.readState("pass")).toEqual({ completedAt: "x" });
    // The new bits are stored, every one together included, and nothing past them.
    expect(TEMP_MEMBER_FLAGS_ALL).toBe(511);
    store.storeTempMemberMeasure(TEMP_ROOT, "live-git-2", { privateBytes: 61, apparentBytes: 71, newestMs: 901, flags: TEMP_MEMBER_FLAGS_ALL }, 3_000);
    expect(store.listTempMembers(GROUP_A, { limit: 10 }).find((member) => member.name === "live-git-2")?.flags).toBe(511);
    expect(() => store.db.prepare("UPDATE temp_member SET flags = 512 WHERE name = 'live-git-2'").run()).toThrow(/CHECK constraint failed/);
    // The same shape a new store has.
    const shape = (db: DatabaseSync) =>
      (db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all() as Array<{ type: string; name: string; sql: string }>).map(
        (row) => `${row.type} ${row.name} ${row.sql.replace(/\s+/g, " ").replace('CREATE TABLE "temp_member"', "CREATE TABLE temp_member")}`,
      );
    const fresh = openResourceStore({ directory: join(dir, "fresh") });
    if (!fresh.ok) throw new Error(fresh.reason);
    expect(shape(store.db)).toEqual(shape(fresh.store.db));
    fresh.store.close();
    store.close();
  });

  test("re-check of 344c033c, B4: reads every group's carried eligible count and bytes as not yet established, and keeps every other column and row", () => {
    v4Store();
    const raw = new DatabaseSync(resourcesDatabasePath(dir));
    const columns = `${V3_COLUMNS}, group_eligible, group_eligible_bytes`;
    const insert = raw.prepare(`INSERT INTO resource (${columns}) VALUES (${columns.split(",").map(() => "?").join(", ")})`);
    const rows = [
      sampleRecord({ classification: { state: "safe", reasons: ["restores_from_lockfile"], checkedAt: NOW, fingerprint: "b".repeat(64) }, fix: "clean" }),
      // The version 4 count: two eligible, where a version 5 walk refuses one of them.
      sampleGroupRecord("live-git-*", {
        group: { members: 3, measuredMembers: 2, eligible: 2, eligibleBytes: 16_384 },
        classification: { state: "safe", reasons: ["unreferenced_temp"], checkedAt: NOW, fingerprint: "d".repeat(64) },
      }),
      sampleGroupRecord("pytest-*", { group: { members: 2, measuredMembers: 2, eligible: 0, eligibleBytes: 0 } }),
      sampleGroupRecord(null, { group: { members: 5, measuredMembers: 0, eligible: null, eligibleBytes: null } }),
    ];
    for (const record of rows) insert.run(...v3Row(record), record.group?.eligible ?? null, record.group?.eligibleBytes ?? null);
    raw.close();

    const result = openResourceStore({ directory: dir });
    if (!result.ok) throw new Error(result.reason);
    const { store } = result;
    expect(Number((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(RESOURCE_STORE_SCHEMA_VERSION);
    for (const record of rows) {
      const expected = record.group === null ? upgradedTo6(record) : { ...record, group: { ...record.group, eligible: null, eligibleBytes: null } };
      expect(store.getResource(record.resourceId), record.label).toEqual(expected);
    }
    expect((store.db.prepare("SELECT count(*) AS n FROM resource").get() as { n: number }).n).toBe(rows.length);
    store.close();
  });

  test("an upgrade that fails part way leaves the version 4 file as it was", () => {
    const before = v4Store();
    const raw = new DatabaseSync(resourcesDatabasePath(dir));
    raw.exec("CREATE TABLE temp_member_v5 (x TEXT)");
    raw.close();
    const result = openResourceStore({ directory: dir });
    expect(result).toEqual({ ok: false, reason: "resource store could not open: table temp_member_v5 already exists" });
    expect(storeFiles().filter((name) => name.includes("unusable"))).toEqual([]);
    const after = new DatabaseSync(resourcesDatabasePath(dir));
    expect(Number((after.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(4);
    expect(after.prepare("SELECT * FROM temp_member ORDER BY name").all().map((row) => ({ ...(row as Record<string, unknown>) }))).toEqual(before);
    after.close();
  });
});

describe("upgrading a version 5 store (re-check of 344c033c, B1 and R5-N2)", () => {
  test("reads every group's carried eligible count and bytes as not yet established, since that count did not ask the runner's owner check, sets every temp member unsized, and keeps the rest", () => {
    const rows = [
      sampleRecord({ classification: { state: "safe", reasons: ["restores_from_lockfile"], checkedAt: NOW, fingerprint: "b".repeat(64) }, fix: "clean" }),
      sampleGroupRecord("live-git-*", {
        group: { members: 3, measuredMembers: 2, eligible: 2, eligibleBytes: 16_384 },
        classification: { state: "safe", reasons: ["unreferenced_temp"], checkedAt: NOW, fingerprint: "d".repeat(64) },
      }),
      sampleGroupRecord("pytest-*", { group: { members: 2, measuredMembers: 2, eligible: 0, eligibleBytes: 0 } }),
      sampleGroupRecord(null, { group: { members: 5, measuredMembers: 0, eligible: null, eligibleBytes: null } }),
    ];
    // Version 5 and 6 have the same tables, so a version 6 file marked 5 is a version 5 file.
    const v5 = opened();
    for (const record of rows) v5.upsertResource(record);
    v5.recordTempMembers(TEMP_ROOT, [sighting("live-git-1", GROUP_A), sighting("live-git-2", GROUP_A)], 1_000);
    v5.storeTempMemberMeasure(TEMP_ROOT, "live-git-1", { privateBytes: 40, apparentBytes: 50, newestMs: 900, flags: 0 }, 1_100);
    v5.writeState("pass", { completedAt: "x" }, NOW);
    const members = () => v5.db.prepare("SELECT * FROM temp_member ORDER BY name").all().map((row) => ({ ...(row as Record<string, unknown>) }));
    const before = members();
    v5.db.exec("PRAGMA user_version = 5");
    v5.close();

    const store = opened();
    expect(Number((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(RESOURCE_STORE_SCHEMA_VERSION);
    expect(RESOURCE_STORE_SCHEMA_VERSION).toBe(6);
    for (const record of rows) {
      const expected = record.group === null ? upgradedTo6(record) : { ...record, group: { ...record.group, eligible: null, eligibleBytes: null } };
      expect(store.getResource(record.resourceId), record.label).toEqual(expected);
    }
    expect((store.db.prepare("SELECT count(*) AS n FROM resource").get() as { n: number }).n).toBe(rows.length);
    // Every member unsized: a version 5 walk tested no name holding a sharp s as its ss spelling (R5-N2).
    expect(store.db.prepare("SELECT * FROM temp_member ORDER BY name").all().map((row) => ({ ...(row as Record<string, unknown>) }))).toEqual(
      before.map((row) => ({ ...row, measured_ms: null })),
    );
    expect(before.some((row) => row.measured_ms !== null)).toBe(true);
    // A path row's stored walk tested names under the old rule (audit of B1, S2): flagged, so the next classify step walks
    // it again, and a safe one reads as checked at the epoch until then.
    const path = store.getResource(rows[0]!.resourceId)!;
    expect(path.facts.remeasure).toBe(true);
    expect(path.classification).toMatchObject({ state: "safe", checkedAt: "1970-01-01T00:00:00.000Z" });
    expect(rows[0]!.classification.checkedAt).toBe(NOW);
    expect(store.readState("pass")).toEqual({ completedAt: "x" });
    store.close();
  });
});

/**
 * A record as an upgrade to version 6 leaves it (audit of B1, S2): a path row is flagged for a new walk, since the walk it
 * carries tested names under an older rule, and a safe one reads as checked at the epoch, so it is served unverified until
 * that walk classifies it again. Every other row is as it was.
 */
function upgradedTo6(record: ResourceRecord): ResourceRecord {
  if (record.location.type !== "path") return record;
  const checkedAt = record.classification.state === "safe" ? "1970-01-01T00:00:00.000Z" : record.classification.checkedAt;
  return { ...record, facts: { ...record.facts, remeasure: true }, classification: { ...record.classification, checkedAt } };
}

const GROUP_A = sampleGroupRecord("live-git-*").resourceId;
const OTHER = sampleGroupRecord(null).resourceId;

function sighting(name: string, groupId: string, over: Partial<TempMemberSighting> = {}): TempMemberSighting {
  return { name, groupId, other: groupId === OTHER, inode: 100 + name.length, bornMs: 500, topMtimeMs: 600, ...over };
}

describe("upgrading a version 3 store", () => {
  test("keeps every row, column, member and state, and reads each group's eligible count and bytes as not yet established", () => {
    const path = resourcesDatabasePath(dir);
    const raw = new DatabaseSync(path);
    raw.exec(STORE_V3_SCHEMA);
    raw.exec("PRAGMA user_version = 3");
    const insert = raw.prepare(`INSERT INTO resource (${V3_COLUMNS}) VALUES (${V3_COLUMNS.split(",").map(() => "?").join(", ")})`);
    const none = { eligible: null, eligibleBytes: null };
    const rows = [
      sampleRecord({
        owner: { sessionId: "s-1", agent: "codex", attribution: "recorded", state: "ended", command: "node:vitest" },
        classification: { state: "safe", reasons: ["restores_from_lockfile"], checkedAt: NOW, fingerprint: "b".repeat(64) },
        fix: "clean",
        prevent: "auto",
        bornAt: NOW,
        cloneGroup: "clone-1",
        facts: { measure: { files: 3 } },
      }),
      sampleRecord({
        resourceId: resourceIdFor("process", { type: "process", pid: 7, startedAtMs: 9 }),
        kind: "process",
        tool: "chrome",
        scope: "machine",
        repoId: null,
        repoLabel: null,
        location: { type: "process", pid: 7, startedAtMs: 9 },
        root: null,
        device: null,
        inode: null,
        label: "chrome:headless",
        layer: null,
        bytes: { apparent: null, private: 5, basis: "rss", measuredAt: NOW, topMtimeMs: null },
        goneAt: NOW,
      }),
      sampleGroupRecord("live-git-*", { group: { members: 3, measuredMembers: 2, ...none }, bytes: { apparent: 90, private: 70, basis: "apfs_private", measuredAt: NOW, topMtimeMs: null } }),
      sampleGroupRecord(null, { group: { members: 5, measuredMembers: 0, ...none }, classification: { state: "needs_review", reasons: ["owner_unknown"], checkedAt: NOW, fingerprint: "c".repeat(64) } }),
    ];
    for (const record of rows) insert.run(...v3Row(record));
    raw.prepare("INSERT INTO temp_root (root_no, path) VALUES (1, ?)").run(TEMP_ROOT);
    raw.prepare("INSERT INTO temp_group (group_no, resource_id, other) VALUES (1, ?, 0)").run(GROUP_A);
    const member = raw.prepare(
      `INSERT INTO temp_member (root_no, name, group_no, inode, born_ms, first_seen_ms, seen_ms, gone_ms, top_mtime_ms,
        measured_ms, bytes_private, bytes_apparent, newest_ms, flags) VALUES (1, ?, 1, ?, ?, 1000, 2000, ?, 600, ?, ?, ?, ?, ?)`,
    );
    member.run("live-git-1", 7, 500, null, 1_100, 40, 50, 900, TEMP_MEMBER_FLAGS.checkoutInside | TEMP_MEMBER_FLAGS.credentialNames);
    member.run("live-git-2", 8, null, 1_500, null, null, null, null, 0);
    raw.prepare("INSERT INTO scan_state (key, value_json, updated_at) VALUES ('pass', '{\"completedAt\":\"x\"}', ?)").run(NOW);
    raw.prepare("INSERT INTO bedrock (repo_id, repo_label, private_bytes, measured_at) VALUES ('repo-a', 'alpha', 9, ?)").run(NOW);
    const before = raw.prepare("SELECT * FROM temp_member ORDER BY name").all().map((row) => ({ ...(row as Record<string, unknown>) }));
    raw.close();

    const result = openResourceStore({ directory: dir });
    if (!result.ok) throw new Error(result.reason);
    const { store } = result;
    expect(result.movedAside).toBeNull();
    expect(storeFiles().filter((name) => name.includes("unusable"))).toEqual([]);
    expect(RESOURCE_STORE_SCHEMA_VERSION).toBe(6);
    expect(Number((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(RESOURCE_STORE_SCHEMA_VERSION);
    // Every row as it was, a gone one included, with nothing claimed about eligibility.
    for (const record of rows) expect(store.getResource(record.resourceId), record.label).toEqual(upgradedTo6(record));
    expect((store.db.prepare("SELECT count(*) AS n FROM resource").get() as { n: number }).n).toBe(rows.length);
    expect(
      store.db.prepare("SELECT group_eligible, group_eligible_bytes FROM resource").all().map((row) => ({ ...(row as Record<string, unknown>) })),
    ).toEqual(rows.map(() => ({ group_eligible: null, group_eligible_bytes: null })));
    // Through version 4 a member keeps its walk; version 5's walk reads what version 4's did not, so each is copied unsized
    // and the present one is walked again.
    expect(store.db.prepare("SELECT * FROM temp_member ORDER BY name").all().map((row) => ({ ...(row as Record<string, unknown>) }))).toEqual(
      before.map((row) => ({ ...row, measured_ms: null })),
    );
    expect(store.dueTempMembers(10).map((member) => member.name)).toEqual(["live-git-1"]);
    expect(store.readState("pass")).toEqual({ completedAt: "x" });
    expect(store.readBedrock("repo-a")?.privateBytes).toBe(9);
    // The rebuilt table has its indexes, and the same shape a new store has.
    const shape = (db: DatabaseSync) =>
      (db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all() as Array<{ type: string; name: string; sql: string }>).map(
        // A renamed table's stored text quotes its name; nothing else differs.
        (row) =>
          `${row.type} ${row.name} ${row.sql.replace(/\s+/g, " ").replace('CREATE TABLE "resource"', "CREATE TABLE resource").replace('CREATE TABLE "temp_member"', "CREATE TABLE temp_member")}`,
      );
    const fresh = openResourceStore({ directory: join(dir, "fresh") });
    if (!fresh.ok) throw new Error(fresh.reason);
    expect(shape(store.db)).toEqual(shape(fresh.store.db));
    expect(shape(store.db).filter((line) => line.startsWith("index idx_resource_"))).toHaveLength(4);
    fresh.store.close();
    // And the new values can be written.
    const matched = rows[2]!;
    store.upsertResource({ ...matched, group: { members: 3, measuredMembers: 2, eligible: 1, eligibleBytes: 40 } });
    expect(store.getResource(matched.resourceId)!.group).toEqual({ members: 3, measuredMembers: 2, eligible: 1, eligibleBytes: 40 });
    store.close();
  });

  test("an upgrade that fails part way leaves the version 3 file as it was", () => {
    const path = resourcesDatabasePath(dir);
    const raw = new DatabaseSync(path);
    raw.exec(STORE_V3_SCHEMA);
    raw.exec("PRAGMA user_version = 3");
    // A table of the name the upgrade builds makes its first statement fail.
    raw.exec("CREATE TABLE resource_v4 (x TEXT)");
    raw.close();
    const result = openResourceStore({ directory: dir });
    // Reported and left alone: nothing is half upgraded, moved, or rebuilt.
    expect(result).toEqual({ ok: false, reason: "resource store could not open: table resource_v4 already exists" });
    expect(storeFiles().filter((name) => name.includes("unusable"))).toEqual([]);
    const after = new DatabaseSync(path);
    expect(Number((after.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(3);
    expect((after.prepare("SELECT sql FROM sqlite_master WHERE name = 'resource'").get() as { sql: string }).sql).not.toContain("group_eligible");
    expect((after.prepare("SELECT sql FROM sqlite_master WHERE name = 'resource_v4'").get() as { sql: string }).sql).toBe("CREATE TABLE resource_v4 (x TEXT)");
    after.close();
  });
});

describe("temp members", () => {
  test("a group's eligible members are the ones measured whole since they last changed, clear of the given flags, and quiet, less the ones named", () => {
    const store = opened();
    const BOUND = 10_000;
    const old = { bornMs: 500, topMtimeMs: 600 };
    const whole = { privateBytes: 40, apparentBytes: 50, newestMs: 900, flags: 0 };
    const names = [
      "ok-1", "ok-2", "used", "aside", "unsized", "no-bytes", "unreadable", "dataless", "checkout", "credentials", "shared",
      "born-late", "newest-late", "top-late", "unborn", "empty", "changed", "gone",
    ];
    store.recordTempMembers(
      TEMP_ROOT,
      names.map((name, index) =>
        sighting(name, GROUP_A, {
          inode: 1_000 + index,
          ...old,
          ...(name === "born-late" ? { bornMs: BOUND } : {}),
          ...(name === "top-late" ? { topMtimeMs: BOUND } : {}),
          ...(name === "unborn" ? { bornMs: null } : {}),
        }),
      ),
      1_000,
    );
    store.recordTempMembers(TEMP_ROOT, [sighting("elsewhere", OTHER, { ...old, inode: 5 })], 1_000);
    const flag = TEMP_MEMBER_FLAGS;
    const measures: Record<string, Parameters<ResourceStore["storeTempMemberMeasure"]>[2]> = {
      "ok-1": whole,
      "ok-2": { ...whole, privateBytes: 2 },
      used: whole,
      aside: whole,
      "no-bytes": { ...whole, privateBytes: null },
      unreadable: { ...whole, flags: flag.unreadable },
      dataless: { ...whole, flags: flag.dataless },
      checkout: { ...whole, flags: flag.checkoutInside },
      credentials: { ...whole, privateBytes: 7, flags: flag.credentialNames },
      shared: { ...whole, privateBytes: 11, flags: flag.sharedHardLinks },
      "born-late": whole,
      "newest-late": { ...whole, newestMs: BOUND },
      "top-late": whole,
      unborn: whole,
      empty: { ...whole, newestMs: null },
      changed: whole,
      gone: whole,
      elsewhere: whole,
    };
    for (const [name, measure] of Object.entries(measures)) store.storeTempMemberMeasure(TEMP_ROOT, name, measure, 1_100);
    // Its top level changed after its walk: what the walk found is about a folder that is no longer so.
    store.recordTempMembers(TEMP_ROOT, [sighting("changed", GROUP_A, { inode: 1_000 + names.indexOf("changed"), bornMs: 500, topMtimeMs: 601 })], 1_200);
    store.markTempMemberGone(TEMP_ROOT, "gone", 1_300);
    const mask = flag.unreadable | flag.dataless | flag.checkoutInside;
    const tally = (over: Partial<Parameters<ResourceStore["tempGroupEligibility"]>[1]> = {}) =>
      store.tempGroupEligibility(GROUP_A, { quietBeforeMs: BOUND, flagMask: mask, inUse: ["used"], setAside: ["aside"], ownerLive: [], ownerUnknown: [], ...over });
    // ok-1, ok-2, and the two whose flags do not disqualify.
    expect(tally()).toEqual({ eligible: 4, eligibleBytes: 40 + 2 + 7 + 11, recent: 3, inUse: 1 });
    expect(tally({ inUse: [], setAside: [] })).toEqual({ eligible: 6, eligibleBytes: 60 + 80, recent: 3, inUse: 0 });
    // A name on both lists is set aside, not in use; a name that is no member changes nothing.
    expect(tally({ inUse: ["used", "aside", "nobody"], setAside: ["aside"] })).toEqual({ eligible: 4, eligibleBytes: 60, recent: 3, inUse: 1 });
    // A recent member set aside is not counted as recent, nor one in use as both.
    expect(tally({ inUse: [], setAside: ["born-late", "top-late"] })).toEqual({ eligible: 6, eligibleBytes: 60 + 80, recent: 1, inUse: 0 });
    expect(tally({ inUse: ["born-late"], setAside: [] })).toEqual({ eligible: 6, eligibleBytes: 60 + 80, recent: 3, inUse: 0 });
    // Re-check of 344c033c, B1: a member the runner's owner check holds is not counted. One a live session owns is in use,
    // unless it is recent or set aside; one whose owner cannot be ruled out counts nowhere; a name that is no member changes nothing.
    expect(tally({ ownerLive: ["ok-1"], ownerUnknown: ["ok-2"] })).toEqual({ eligible: 2, eligibleBytes: 7 + 11, recent: 3, inUse: 2 });
    expect(tally({ inUse: [], ownerLive: ["used", "born-late", "aside", "nobody"] })).toEqual({ eligible: 4, eligibleBytes: 40 + 2 + 7 + 11, recent: 3, inUse: 1 });
    expect(tally({ ownerUnknown: ["used", "aside", "nobody"] })).toEqual({ eligible: 4, eligibleBytes: 40 + 2 + 7 + 11, recent: 3, inUse: 1 });
    // Every flag in the mask disqualifies, and only those.
    expect(tally({ flagMask: 0, inUse: [], setAside: [] }).eligible).toBe(9);
    expect(tally({ flagMask: mask | flag.credentialNames | flag.sharedHardLinks, inUse: [], setAside: [] }).eligible).toBe(4);
    // One millisecond is the whole difference: a time equal to the bound is inside the window.
    expect(tally({ quietBeforeMs: BOUND + 1, inUse: [], setAside: [] })).toMatchObject({ eligible: 9, recent: 0 });
    expect(tally({ quietBeforeMs: 500, inUse: [], setAside: [] })).toMatchObject({ eligible: 0, eligibleBytes: 0, recent: 9 });
    // Another group's members are its own; a group with none counts nothing.
    expect(store.tempGroupEligibility(OTHER, { quietBeforeMs: BOUND, flagMask: mask, inUse: [], setAside: [], ownerLive: [], ownerUnknown: [] })).toEqual({ eligible: 1, eligibleBytes: 40, recent: 0, inUse: 0 });
    expect(store.tempGroupEligibility(sampleGroupRecord("pytest-*").resourceId, { quietBeforeMs: BOUND, flagMask: mask, inUse: [], setAside: [], ownerLive: [], ownerUnknown: [] })).toEqual({
      eligible: 0, eligibleBytes: 0, recent: 0, inUse: 0,
    });
    store.close();
  });

  test("a member seen again keeps its birth, first sighting and size; a changed top level is sized again", () => {
    const store = opened();
    store.recordTempMembers(TEMP_ROOT, [sighting("live-git-1", GROUP_A, { inode: 7 })], 1_000);
    store.storeTempMemberMeasure(TEMP_ROOT, "live-git-1", { privateBytes: 40, apparentBytes: 50, newestMs: 900, flags: 0 }, 1_100);
    store.recordTempMembers(TEMP_ROOT, [sighting("live-git-1", GROUP_A, { inode: 7, bornMs: 999 })], 2_000);
    let [member] = store.listTempMembers(GROUP_A, { limit: 10 });
    expect(member).toMatchObject({ bornMs: 500, firstSeenMs: 1_000, seenMs: 2_000, measuredMs: 1_100, privateBytes: 40 });
    expect(store.dueTempMembers(10)).toEqual([]);

    store.recordTempMembers(TEMP_ROOT, [sighting("live-git-1", GROUP_A, { inode: 7, topMtimeMs: 601 })], 3_000);
    [member] = store.listTempMembers(GROUP_A, { limit: 10 });
    // Due again, and the old size stays as the floor until it is re-read.
    expect(member).toMatchObject({ measuredMs: null, privateBytes: 40, topMtimeMs: 601 });
    expect(store.dueTempMembers(10).map((due) => due.name)).toEqual(["live-git-1"]);
    store.close();
  });

  test("another inode under the same name is a new item: born again and unsized", () => {
    const store = opened();
    store.recordTempMembers(TEMP_ROOT, [sighting("live-git-1", GROUP_A, { inode: 7 })], 1_000);
    store.storeTempMemberMeasure(TEMP_ROOT, "live-git-1", { privateBytes: 40, apparentBytes: 50, newestMs: 900, flags: 0 }, 1_100);
    store.recordTempMembers(TEMP_ROOT, [sighting("live-git-1", GROUP_A, { inode: 8, bornMs: 1_900 })], 2_000);
    const [member] = store.listTempMembers(GROUP_A, { limit: 10 });
    expect(member).toMatchObject({ inode: 8, bornMs: 1_900, firstSeenMs: 2_000, measuredMs: null, privateBytes: null, newestMs: null });
    store.close();
  });

  test("members a whole listing missed are gone, kept for leak survival, and come back if they return", () => {
    const store = opened();
    store.recordTempMembers(TEMP_ROOT, [sighting("a-1", GROUP_A), sighting("b-1", OTHER)], 1_000);
    store.recordTempMembers(TEMP_ROOT, [sighting("a-1", GROUP_A)], 2_000);
    expect(store.sweepTempMembers(2_000, 2_500)).toBe(1);
    expect(store.sweepTempMembers(2_000, 2_600)).toBe(0);
    expect(store.listTempMembers(OTHER, { limit: 10 })).toEqual([]);
    expect(store.tempGroupTotals().find((group) => group.groupId === OTHER)?.members ?? 0).toBe(0);
    store.recordTempMembers(TEMP_ROOT, [sighting("b-1", OTHER)], 3_000);
    expect(store.listTempMembers(OTHER, { limit: 10 })).toMatchObject([{ name: "b-1", goneMs: null }]);
    store.markTempMemberGone(TEMP_ROOT, "b-1", 3_500);
    expect(store.listTempMembers(OTHER, { limit: 10 })).toEqual([]);
    store.close();
  });

  test("due members come matched groups first, then the other entries, oldest born first", () => {
    const store = opened();
    store.recordTempMembers(
      TEMP_ROOT,
      [
        sighting("z-other-old", OTHER, { bornMs: 1 }),
        sighting("live-git-new", GROUP_A, { bornMs: 300 }),
        sighting("live-git-old", GROUP_A, { bornMs: 100 }),
        sighting("live-git-unborn", GROUP_A, { bornMs: null }),
      ],
      1_000,
    );
    expect(store.dueTempMembers(10).map((due) => due.name)).toEqual(["live-git-old", "live-git-new", "live-git-unborn", "z-other-old"]);
    expect(store.dueTempMembers(2)).toHaveLength(2);
    store.close();
  });

  test("group totals are floors over measured members, null only when none is measured", () => {
    const store = opened();
    store.recordTempMembers(TEMP_ROOT, [sighting("a-1", GROUP_A, { bornMs: 10 }), sighting("a-2", GROUP_A, { bornMs: 20 }), sighting("b-1", OTHER)], 1_000);
    store.storeTempMemberMeasure(TEMP_ROOT, "a-1", { privateBytes: 40, apparentBytes: 50, newestMs: 900, flags: TEMP_MEMBER_FLAGS.unreadable }, 1_100);
    // Unmeasurable: read, but no size.
    store.storeTempMemberMeasure(TEMP_ROOT, "b-1", null, 1_200);
    const totals = new Map(store.tempGroupTotals().map((group) => [group.groupId, group]));
    expect(totals.get(GROUP_A)).toEqual({
      groupId: GROUP_A,
      members: 2,
      measuredMembers: 1,
      privateBytes: 40,
      apparentBytes: 50,
      measuredMs: 1_100,
      bornMs: 10,
      newestMs: 900,
    });
    expect(totals.get(OTHER)).toMatchObject({ members: 1, measuredMembers: 0, privateBytes: null, apparentBytes: null, measuredMs: 1_200 });
    expect(store.dueTempMembers(10).map((due) => due.name)).toEqual(["a-2"]);
    store.close();
  });

  test("members page by name, measured or not, and a member moves when its group changes", () => {
    const store = opened();
    store.recordTempMembers(TEMP_ROOT, ["a-3", "a-1", "a-2"].map((name) => sighting(name, GROUP_A)), 1_000);
    store.storeTempMemberMeasure(TEMP_ROOT, "a-2", { privateBytes: 1, apparentBytes: 1, newestMs: 1, flags: 0 }, 1_100);
    expect(store.listTempMembers(GROUP_A, { limit: 2 }).map((member) => member.name)).toEqual(["a-1", "a-2"]);
    expect(store.listTempMembers(GROUP_A, { after: "a-2", limit: 2 }).map((member) => member.name)).toEqual(["a-3"]);
    store.recordTempMembers(TEMP_ROOT, [sighting("a-3", OTHER)], 2_000);
    expect(store.listTempMembers(OTHER, { limit: 10 }).map((member) => member.name)).toEqual(["a-3"]);
    expect(store.listTempMembers(GROUP_A, { limit: 10 }).map((member) => member.name)).toEqual(["a-1", "a-2"]);
    store.close();
  });

  test("a member's flags hold every bit the walk can set, and nothing past them", () => {
    const store = opened();
    store.recordTempMembers(TEMP_ROOT, [sighting("live-git-1", GROUP_A)], 1_000);
    const all = Object.values(TEMP_MEMBER_FLAGS).reduce((sum, bit) => sum | bit, 0);
    expect(all).toBe(511);
    expect(all).toBe(TEMP_MEMBER_FLAGS_ALL);
    store.storeTempMemberMeasure(TEMP_ROOT, "live-git-1", { privateBytes: 1, apparentBytes: 1, newestMs: 1, flags: all }, 1_100);
    expect(store.listTempMembers(GROUP_A, { limit: 10 })[0]?.flags).toBe(all);
    expect(() =>
      store.storeTempMemberMeasure(TEMP_ROOT, "live-git-1", { privateBytes: 1, apparentBytes: 1, newestMs: 1, flags: all + 1 }, 1_200),
    ).toThrow();
    store.close();
  });

  test("a member name is one top-level entry, never a path", () => {
    const store = opened();
    expect(() => store.recordTempMembers(TEMP_ROOT, [sighting("a/b", GROUP_A)], 1_000)).toThrow();
    expect(() => store.recordTempMembers(TEMP_ROOT, [sighting("", GROUP_A)], 1_000)).toThrow();
    store.close();
  });
});

describe("U5c N2: sizeDue, the one rule for a size due for re-measuring, read by the scanner and the runner", () => {
  const AT = Date.parse(NOW);
  const SEEN = { ino: 42, topMtimeMs: 7 };
  const record = (overrides: Partial<ResourceRecord> = {}, bytes: Partial<ResourceRecord["bytes"]> = {}): ResourceRecord =>
    sampleRecord({ inode: 42, ...overrides, bytes: { ...sampleRecord().bytes, measuredAt: NOW, topMtimeMs: 7, ...bytes } });

  test("a size measured less than a day ago, at the item's inode and top-level time, is current", () => {
    expect(RESOURCE_REMEASURE_MS).toBe(24 * 60 * 60_000);
    expect(sizeDue(record(), SEEN, AT)).toBe(false);
    expect(sizeDue(record(), SEEN, AT + RESOURCE_REMEASURE_MS - 1)).toBe(false);
  });

  test("a size never measured, or measured at a time that does not parse, is due", () => {
    expect(sizeDue(record({}, { measuredAt: null }), SEEN, AT)).toBe(true);
    expect(sizeDue(record({}, { measuredAt: "not a time" }), SEEN, AT)).toBe(true);
  });

  test("a size the classify phase flagged is due, and only a flag of true counts", () => {
    expect(sizeDue(record({ facts: { remeasure: true } }), SEEN, AT)).toBe(true);
    expect(sizeDue(record({ facts: { remeasure: 1 } }), SEEN, AT)).toBe(false);
  });

  test("a size measured at another top-level time is due, an unknown one included", () => {
    expect(sizeDue(record({}, { topMtimeMs: 8 }), SEEN, AT)).toBe(true);
    expect(sizeDue(record({}, { topMtimeMs: null }), SEEN, AT)).toBe(true);
  });

  test("a size measured at another inode is due, an unknown one included", () => {
    expect(sizeDue(record({ inode: 43 }), SEEN, AT)).toBe(true);
    expect(sizeDue(record({ inode: null }), SEEN, AT)).toBe(true);
  });

  test("a size measured a day ago or more is due", () => {
    expect(sizeDue(record(), SEEN, AT + RESOURCE_REMEASURE_MS)).toBe(true);
    expect(sizeDue(record(), SEEN, AT + 7 * RESOURCE_REMEASURE_MS)).toBe(true);
  });

  test("a size measured at a time after the clock is due, however near, as a clock set back after running ahead leaves it", () => {
    expect(sizeDue(record(), SEEN, AT)).toBe(false);
    expect(sizeDue(record(), SEEN, AT - 1)).toBe(true);
    expect(sizeDue(record(), SEEN, AT - 30 * RESOURCE_REMEASURE_MS)).toBe(true);
  });
});
