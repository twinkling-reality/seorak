import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { beatText, HEARTBEAT_INTERVAL_MS, importBeats, parseBeat, readBeat } from "../src/heartbeat.ts";

const WRITTEN_MS = 1_798_104_843_201;

describe("the text of the heartbeat file", () => {
  it.each([0, 7, 42, 99])("carries %i percent and is the same time to a status that only knows a number", (importedPercent) => {
    const text = beatText({ writtenMs: WRITTEN_MS, importedPercent });
    expect(parseBeat(text)).toEqual({ writtenMs: WRITTEN_MS, importedPercent });
    expect(Math.floor(Number(text))).toBe(WRITTEN_MS);
  });

  it("says that the dashboard is not up, and is the same time to a status that does not know it", () => {
    const text = beatText({ writtenMs: WRITTEN_MS, dashboardIsDown: true });
    expect(parseBeat(text)).toEqual({ writtenMs: WRITTEN_MS, dashboardIsDown: true });
    expect(Math.floor(Number(text))).toBe(WRITTEN_MS);
    // A status from before this reads two decimals, and no more, as the percent of an import.
    expect(text).not.toMatch(/^\d+\.\d\d$/);
  });

  it("is the bare time without an import, and nothing when it is no number", () => {
    expect(beatText({ writtenMs: WRITTEN_MS })).toBe(String(WRITTEN_MS));
    expect(parseBeat(`${WRITTEN_MS}\n`)).toEqual({ writtenMs: WRITTEN_MS });
    expect(parseBeat("soon")).toBeNull();
  });
});

describe("importBeats", () => {
  it("tells of the first part at once, then once an interval, and never of a whole log", async () => {
    let now = 5;
    const beats: number[] = [];
    const stored = importBeats(async (percent) => void beats.push(percent), () => now);
    await stored(1, 1_000);
    now += HEARTBEAT_INTERVAL_MS - 1;
    await stored(300, 1_000);
    expect(beats).toEqual([0]);
    now += 1;
    await stored(429, 1_000);
    now += HEARTBEAT_INTERVAL_MS;
    await stored(1_000, 1_000);
    expect(beats).toEqual([0, 42, 99]);
  });
});

describe("readBeat", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seorak-heartbeat-"));
    path = join(dir, "heartbeat");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each(["", "17981"])("reads a file that says %j again, the daemon may be writing it", async (begun) => {
    writeFileSync(path, begun);
    // The first look is over when the call returns.
    const beat = readBeat(path);
    writeFileSync(path, beatText({ writtenMs: WRITTEN_MS, importedPercent: 42 }));
    expect(await beat).toEqual({ writtenMs: WRITTEN_MS, importedPercent: 42 });
  });

  it("takes a file that stays empty for a beat of long ago, and none for no beat", async () => {
    expect(await readBeat(path)).toBeNull();
    writeFileSync(path, "");
    expect(await readBeat(path)).toEqual({ writtenMs: 0 });
  });
});
