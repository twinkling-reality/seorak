import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MACHINE_COMMAND_DESCRIPTOR_PATTERN,
  MACHINE_EVENT_LIMITS,
  MACHINE_HOUR_BUCKET_PATTERN,
  MACHINE_OVERVIEW_LIMITS,
  MACHINE_PLATFORMS,
  DEFAULT_THRESHOLDS,
  MACHINE_EMISSION_LIMITS,
  MACHINE_HEAVY_FLOOR,
  MACHINE_PROCESS_JOIN,
  SIGNAL_CATALOG,
  canJoinSessionProcesses,
  coerceNotificationSettings,
  emptyMachineReading,
  getSignal,
} from "../src/index.ts";

test("emptyMachineReading returns honest-empty null scalars and fresh empty arrays", () => {
  const first = emptyMachineReading();
  const second = emptyMachineReading();
  assert.deepEqual(first, {
    machines: [],
    byProject: [],
    byAgent: [],
    unattributedCoreSeconds: null,
    heavyCommands: [],
  });
  first.heavyCommands.push({} as never);
  assert.equal(second.heavyCommands.length, 0);
});

test("only adapters with a process join can have per-agent machine figures", () => {
  assert.equal(canJoinSessionProcesses("claude-code"), true);
  assert.equal(canJoinSessionProcesses("codex"), true);
  assert.equal(canJoinSessionProcesses("gemini-cli"), true);
  assert.equal(canJoinSessionProcesses("cursor"), true);
  assert.equal(canJoinSessionProcesses("antigravity"), false);
  assert.equal(canJoinSessionProcesses("opencode"), false);
  assert.equal(canJoinSessionProcesses("future-agent"), false);
  assert.deepEqual(Object.keys(MACHINE_PROCESS_JOIN).sort(), [
    "claude-code",
    "codex",
    "cursor",
    "gemini-cli",
  ]);
});

test("the heavy floor and the nudge's minimum agree", () => {
  const heavy = SIGNAL_CATALOG.full_machine.thresholds.find(
    (meta) => meta.key === "heavyCommandMinCores",
  );
  assert.equal(heavy?.min, MACHINE_HEAVY_FLOOR.cores);
  assert.ok(DEFAULT_THRESHOLDS.heavyCommandMinCores >= MACHINE_HEAVY_FLOOR.cores);
  const settings = coerceNotificationSettings({
    signals: { full_machine: { enabled: true, thresholds: { heavyCommandMinCores: 0.5 } } },
  });
  assert.equal(settings.signals.full_machine?.thresholds, undefined);
});

test("emission limits cap heavy runs at two snapshots", () => {
  assert.equal(MACHINE_EMISSION_LIMITS.commandSnapshotsPerRun, 2);
});

test("machine patterns and stat catalog pin content-free command descriptors and bounds", () => {
  assert.deepEqual([...MACHINE_PLATFORMS], ["darwin", "linux", "win32", "other"]);
  assert.equal(MACHINE_EVENT_LIMITS.projectsPerBucket, 32);
  assert.equal(MACHINE_OVERVIEW_LIMITS.heavyCommands, 50);

  for (const descriptor of [
    "python3:unittest",
    "node:vitest",
    "cargo:test",
    "chrome-headless",
    "gpu-helper",
    "ollama",
    "llama-server",
    "other",
  ]) {
    assert.match(descriptor, MACHINE_COMMAND_DESCRIPTOR_PATTERN);
  }
  for (const forbidden of [
    "python3 -m unittest",
    "/Users/dev/project/run.py",
    "--api-key=secret",
    "UpperCase",
    "",
  ]) {
    assert.doesNotMatch(forbidden, MACHINE_COMMAND_DESCRIPTOR_PATTERN);
  }

  assert.match("2026-11-14T03:00:00.000Z", MACHINE_HOUR_BUCKET_PATTERN);
  assert.doesNotMatch("2026-11-14T03:15:00.000Z", MACHINE_HOUR_BUCKET_PATTERN);

  assert.deepEqual(getSignal("machine-load"), {
    id: "machine-load",
    name: "machine load",
    category: "activity",
    dataKeys: ["machine_load"],
  });
});
