/**
 * What sessions that ended more than once landed, on every local surface that counts it.
 * `endedAgainFixture` says what each one did; the hosted half is landed-commits.test.ts in
 * the worker, and the parity gates hold the two equal.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LandedCommits,
  LandedTally,
  commitsLandedIn,
  commitsReportedBefore,
} from "../src/landed-commits.ts";
import {
  buildLocalDeveloperModel,
  buildLocalOverview,
  buildLocalReplay,
  buildLocalSessionOutcome,
  buildLocalSessionOutcomeOnDatabase,
} from "../src/local-projection.ts";
import { foldScoreboard, readScoreboardRowsOn } from "../src/local-readings/scoreboard.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import {
  FIXTURE_NOW,
  REPO_A,
  REPO_B,
  endedAgainFixture,
} from "./support/local-history-fixture.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-landed-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const HOOK_IDS = ["0b1f7d52-6a43-4c1e-9a55-0d8f1f5f8a01", "0b1f7d52-6a43-4c1e-9a55-0d8f1f5f8a02"];
const row = (eventId: string, minute: number, commitsLanded?: number) => ({
  eventId,
  sessionId: "session",
  at: new Date(FIXTURE_NOW + minute * 60_000).toISOString(),
  ...(commitsLanded === undefined ? {} : { commitsLanded }),
});
const tailed = (minute: number, commits?: number) =>
  row(minute.toString(16).padStart(64, "0"), minute, commits);
const hooked = (minute: number, commits?: number) => row(HOOK_IDS[minute % 2]!, minute, commits);

describe("commitsLandedIn", () => {
  it("adds up the stretches of a hook agent", () => {
    expect(commitsLandedIn([hooked(1, 2), hooked(2, 0), hooked(3, 1)])).toBe(3);
  });

  it("takes the highest count of an agent that counts from its first start", () => {
    expect(commitsLandedIn([tailed(1, 2), tailed(2, 2), tailed(3, 2)])).toBe(2);
    expect(commitsLandedIn([tailed(3, 6), tailed(1, 4), tailed(2, 5)])).toBe(6);
    // What landed stays landed when HEAD is on another branch at a later end, and back again.
    expect(commitsLandedIn([tailed(1, 4), tailed(2, 0)])).toBe(4);
    expect(commitsLandedIn([tailed(1, 4), tailed(2, 0), tailed(3, 4)])).toBe(4);
  });

  it("does not say none when a stretch does not know its commits", () => {
    expect(commitsLandedIn([])).toBeNull();
    expect(commitsLandedIn([hooked(1)])).toBeNull();
    expect(commitsLandedIn([hooked(1), hooked(2, 0)])).toBeNull();
    expect(commitsLandedIn([hooked(1), hooked(2, 2)])).toBe(2);
    // A count from the first start covers what the row before it did not know.
    expect(commitsLandedIn([tailed(1), tailed(2, 0)])).toBe(0);
    expect(commitsLandedIn([tailed(1, 0), tailed(2)])).toBeNull();
  });
});

describe("LandedCommits in a window", () => {
  it("leaves out what a session had reported before it", () => {
    const landed = new LandedCommits(() => 2);
    const tally = new LandedTally();
    for (const delta of [tailed(1, 2), tailed(2, 5)]) tally.add(delta, landed.addedBy(delta));
    expect(tally.totals()).toEqual({ shipped: 1, determinable: 1, commits: 3 });
  });

  it("asks for that once, and never for a hook agent", () => {
    const asked: string[] = [];
    const landed = new LandedCommits((sessionId) => {
      asked.push(sessionId);
      return 0;
    });
    for (const delta of [hooked(1, 1), tailed(1), tailed(2, 1), tailed(3, 2)]) landed.addedBy(delta);
    expect(asked).toEqual(["session"]);
  });

  it("cannot tell what landed in a window whose history got shorter", () => {
    const landed = new LandedCommits(() => 4);
    const tally = new LandedTally();
    const delta = tailed(1, 1);
    tally.add(delta, landed.addedBy(delta));
    expect(tally.totals()).toEqual({ shipped: 0, determinable: 0, commits: null });
  });

  it("reads the highest stored count, by a seek", () => {
    const [start, , ...rest] = endedAgainFixture().filter(
      (event) => event.sessionId === "ended-again-codex",
    );
    const deltas = rest.filter((event) => event.kind === "session.delta");
    const unknown = { ...deltas[1]!, eventId: "f".repeat(64), at: "2026-07-31T15:00:00.000Z" };
    delete (unknown as { commitsLanded?: number }).commitsLanded;
    const lower = { ...deltas[1]!, eventId: "e".repeat(64), at: "2026-07-31T15:10:00.000Z", commitsLanded: 1 };
    appendLocalEvents([start!, ...deltas, unknown, lower], directory);
    const database = openLocalHistory(directory);
    try {
      expect(commitsReportedBefore(database, "2026-07-31T15:30:00.000Z")("ended-again-codex")).toBe(2);
      expect(commitsReportedBefore(database, "2026-08-02T12:00:00.000Z")("ended-again-codex")).toBe(6);
      expect(commitsReportedBefore(database, "2020-01-01T00:00:00.000Z")("ended-again-codex")).toBe(0);
      const prepared = vi.spyOn(database, "prepare");
      commitsReportedBefore(database, "2026-08-02T12:00:00.000Z");
      const plan = database
        .prepare(`EXPLAIN QUERY PLAN ${prepared.mock.calls[0]![0]}`)
        .all("ended-again-codex", "2026-08-02T12:00:00.000Z")
        .map((step) => (step as { detail: string }).detail);
      expect(plan).toEqual([
        "SEARCH local_event USING INDEX idx_local_event_session_kind_at (session_id=? AND kind=? AND at<?)",
      ]);
    } finally {
      database.close();
    }
  });
});

describe("sessions that ended more than once", () => {
  const at = { rangeDays: 7, nowMs: FIXTURE_NOW };

  beforeEach(() => appendLocalEvents(endedAgainFixture(), directory));

  it("count once in the overview, and their commits once", () => {
    const overview = buildLocalOverview({ directory, ...at });
    expect(overview.outcomes.shipRate).toBe(4 / 5);
    const projects = Object.fromEntries(
      overview.usage.projects.map((project) => [
        project.repoId,
        [project.shipped, project.shipDeterminable, project.commitsFromSessions],
      ]),
    );
    expect(projects).toEqual({ [REPO_A]: [4, 5, 12], [REPO_B]: [1, 1, 1] });
  });

  it("count once in the developer model", () => {
    const { outcomes } = buildLocalDeveloperModel({ directory, ...at });
    expect(outcomes).toMatchObject({ shipped: 4, shipDeterminable: 5, shipRate: 4 / 5 });
  });

  it("count once for each agent in the scoreboard", () => {
    const since = new Date(FIXTURE_NOW - 7 * 86_400_000).toISOString();
    const until = new Date(FIXTURE_NOW).toISOString();
    const shipping = (repoId: string | null) => {
      const database = openLocalHistory(directory);
      try {
        const { byAgent } = foldScoreboard(readScoreboardRowsOn(database, { since, until, repoId }));
        return Object.fromEntries(
          byAgent.map((agent) => [
            agent.agent,
            [agent.shippedSessions, agent.shipDeterminableSessions],
          ]),
        );
      } finally {
        database.close();
      }
    };
    const everywhere = {
      antigravity: [1, 1],
      "claude-code": [1, 1],
      codex: [1, 2],
      opencode: [1, 1],
    };
    expect(shipping(null)).toEqual(everywhere);
    expect(shipping(REPO_A)).toEqual(everywhere);
  });

  it("count a commit in the project that reported it first, also when only one is asked for", () => {
    const events = endedAgainFixture().filter((event) => event.sessionId === "ended-again-opencode");
    let ends = 0;
    const moved = events.map((event) => ({
      ...event,
      sessionId: "moved",
      eventId: event.kind === "session.delta" ? event.eventId.replace(/.$/, String((ends += 1))) : `moved-${event.eventId}`,
      ...(event.kind === "session.delta" && ends === 1 ? { repoId: REPO_B, repoLabel: "atlas" } : {}),
    })) as SessionEvent[];
    const directoryOfOne = join(directory, "moved");
    appendLocalEvents(moved, directoryOfOne);
    const model = buildLocalDeveloperModel({ directory: directoryOfOne, ...at, repoId: REPO_A });
    expect(model.outcomes).toMatchObject({ shipped: 0, shipDeterminable: 1 });
    const database = openLocalHistory(directoryOfOne);
    try {
      const { byAgent } = foldScoreboard(
        readScoreboardRowsOn(database, {
          since: new Date(FIXTURE_NOW - 7 * 86_400_000).toISOString(),
          until: new Date(FIXTURE_NOW).toISOString(),
          repoId: REPO_A,
        }),
      );
      expect(byAgent).toMatchObject([{ shippedSessions: 0, shipDeterminableSessions: 1 }]);
    } finally {
      database.close();
    }
  });

  it("have the commits of every stretch in their outcome", () => {
    const landed = (sessionId: string) =>
      buildLocalSessionOutcome(sessionId, { directory, nowMs: FIXTURE_NOW })?.commitsLanded;
    expect(landed("ended-again-opencode")).toBe(2);
    expect(landed("ended-again-claude")).toBe(3);
    expect(landed("ended-again-codex")).toBe(6);
    expect(landed("ended-again-antigravity")).toBe(4);
    expect(landed("ended-again-opencode-switched")).toBe(4);
    expect(landed("ended-again-unknown")).toBeNull();
  });

  it("tell a reader limited to dates no commit from before them", () => {
    const database = openLocalHistory(directory);
    const landed = (sessionId: string, since: string | null) =>
      buildLocalSessionOutcomeOnDatabase(database, sessionId, {
        nowMs: FIXTURE_NOW,
        rowBudget: 100,
        dates: { since, until: null },
      })?.commitsLanded;
    try {
      expect(landed("ended-again-codex", "2026-07-31T15:30:00.000Z")).toBe(4);
      expect(landed("ended-again-codex", null)).toBe(6);
    } finally {
      database.close();
    }
  });

  it("show each commit in one moment of the replay", () => {
    const shipped = (sessionId: string) =>
      buildLocalReplay(sessionId, { directory, nowMs: FIXTURE_NOW })
        ?.keyframes.filter((frame) => frame.kind === "biggest-commit")
        .map((frame) => frame.label);
    expect(shipped("ended-again-opencode")).toEqual(["Shipped 2 commits"]);
    expect(shipped("ended-again-codex")).toEqual([
      "Shipped 2 commits",
      "Shipped 3 commits",
      "Shipped 1 commit",
    ]);
    expect(shipped("ended-again-claude")).toEqual(["Shipped 2 commits", "Shipped 1 commit"]);
  });
});
