import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { periodPerformance } from "../src/local-projection/period-performance.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import {
  FIXTURE_NOW,
  landingFixture,
  recoveryFixture,
  waitsFixture,
} from "./support/local-history-fixture.ts";
import { countedTwoWays } from "./support/usage-events.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-cli-days-"));
  vi.stubEnv("HOME", directory); // Hooks of a Seorak on this machine would refuse the command.
  vi.stubEnv("SEORAK_DIR", directory);
  vi.stubEnv("SEORAK_CONTROL_DIR", directory);
  vi.useFakeTimers({ toFake: ["Date"], now: FIXTURE_NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

async function printed(events: SessionEvent[], args: string[]): Promise<string> {
  if (events.length > 0) appendLocalEvents(events, directory);
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
  expect(await run(args)).toBe(0);
  return lines.join("\n");
}

const measured = () => [...landingFixture(), ...waitsFixture(), ...recoveryFixture()];

describe("seorak --days", () => {
  it("puts the performance of the period summary in the JSON window", async () => {
    const { window } = JSON.parse(await printed(measured(), ["--days", "7", "--json"]));
    const overview = buildLocalOverview({ directory, rangeDays: 7, nowMs: FIXTURE_NOW });
    expect(window.performance).toEqual(periodPerformance(overview.performance));
    expect(window.performance).toMatchObject({
      landing: { landed: { runs: 5 }, notLanded: { runs: 5 } },
      waits: { sessionsObserved: 6 },
      recovery: { unresolved: 1 },
    });
  });

  it("says in a line each what runs cost, what waited, and what passed again", async () => {
    const text = await printed(measured(), ["--days", "7"]);
    expect(text).toContain(
      "  A commit landed during 5 of 10 runs, and 15 more could not be measured. Estimated median cost of a run: ",
    );
    expect(text.search(/commit landed/)).toBeLessThan(text.search(/Waited for you/));
    expect(text.search(/Waited for you/)).toBeLessThan(text.search(/After a failed check/));
    expect(text).toMatch(/^ {2}Waited for you: 7 approvals \(\d+m in all, median \d+s\), /m);
    expect(text).toMatch(/^ {2}After a failed check, the same kind passed again \d+ of \d+ times, \d+ without an edit tool \(/m);
  });

  it("leaves the lines out when nothing was measured, and the block keeps its nulls", async () => {
    expect((await printed([], ["--days", "7"])).split("\n").slice(1, 3)).toEqual([
      expect.stringContaining("last 7d: "),
      expect.stringContaining("live: "),
    ]);
    const { window } = JSON.parse(await printed([], ["--days", "7", "--json"]));
    expect(window.performance).toMatchObject({
      landing: { costPerLandedRun: null },
      waits: { approval: null },
      recovery: null,
    });
  });

  it("gives the runs and the failed checks no cost when some of their usage was left out", async () => {
    const text = await printed(countedTwoWays(measured(), "some"), ["--days", "7"]);
    expect(text).toMatch(/^ {2}A commit landed during 5 of 10 runs, and 15 more could not be measured\.$/m);
    expect(text).toMatch(/^ {2}After a failed check, .* Median way back: \w+ of work, [\d.]+ calls\.$/m);
    const period = text.slice(0, text.indexOf("  live: "));
    expect(period.split("was counted by an older version")).toHaveLength(2);
  });
});
