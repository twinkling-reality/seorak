/**
 * Merged projects: every read that shows projects answers for a merge as if the work had
 * been recorded under the one project from the start, and no private read hears of it.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  DeveloperModelSnapshot,
  OverviewSnapshot,
  ProjectMerges,
  SessionEvent,
  SessionPage,
  SessionSummary,
} from "@seorak/types";
import { seedSyntheticLocalHistory } from "../scripts/bench-local-history-scale.mjs";
import { createCliChatAdapters, runCliAsk } from "../src/cli-tools/chat.ts";
import { repoIdentityForReading } from "../src/git.ts";
import { planAndSynthesizeLocalChat } from "../src/local-chat/planner.ts";
import { recordLocalInterventionFire } from "../src/local-intervention-store.ts";
import { createLocalPlaneServer, writeLocalSettings } from "../src/local-plane.ts";
import {
  buildLocalDeveloperModel,
  buildLocalLive,
  buildLocalOverview,
  buildLocalSessionPage,
  buildLocalSessionSummary,
} from "../src/local-projection.ts";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
  type LocalIntegrationPrincipal,
} from "../src/local-integration-store.ts";
import {
  queryLocalPrivateLive,
  queryLocalPrivatePeriod,
  queryLocalPrivatePreflight,
  queryLocalPrivateProjects,
  queryLocalPrivateRepoScoreboard,
  queryLocalPrivateSessions,
} from "../src/local-private-queries.ts";
import { buildCliPreflight } from "../src/local-readings/cli-preflight.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { projectIdOf } from "../src/project-fold.ts";
import { FIXTURE_NOW, REPO_A, REPO_B, REPO_C, localHistoryFixture } from "./support/local-history-fixture.ts";

const roots: string[] = [];
const directory = (): string => {
  const root = mkdtempSync(join(tmpdir(), "seorak-project-fold-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

const NOW = Date.parse("2026-12-15T18:20:00.000Z");

const run = (sessionId: string, at: string, repoId: string, repoLabel: string): SessionEvent[] => [
  { kind: "session.start", sessionId, eventId: `${sessionId}-s`, at, repoId, repoLabel, agent: "claude-code", agentVersion: "1" },
  {
    kind: "tool.call", sessionId, eventId: `${sessionId}-c`, at, toolName: "Read", errored: false,
    inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 2,
  },
];

/** The same history as if the project `from` had always been `to`, and had its name. */
function recordedAsOne(source: string, from: string, to: string): string {
  const copy = directory();
  cpSync(source, copy, { recursive: true });
  const database = openLocalHistory(copy);
  try {
    const labelOf = (id: string) =>
      (database
        .prepare("SELECT repo_label AS label FROM local_session WHERE repo_id = ? ORDER BY last_event_at DESC LIMIT 1")
        .get(id) as { label: string }).label;
    const [old, name] = [labelOf(from), labelOf(to)];
    database.prepare("UPDATE local_session SET repo_id = ?, repo_label = ? WHERE repo_id = ?").run(to, name, from);
    database
      .prepare(
        `UPDATE local_event SET payload_json =
           replace(replace(payload_json, ?, ?), ?, ?) WHERE instr(payload_json, ?) > 0`,
      )
      .run(from, to, `"repoLabel":"${old}"`, `"repoLabel":"${name}"`, from);
  } finally {
    database.close();
  }
  return copy;
}

describe("a merged project in the reads of the dashboard", () => {
  let stored: string;
  let asOne: string;
  let from: string;
  let to: string;
  let merges: ProjectMerges;

  beforeAll(() => {
    stored = directory();
    const database = openLocalHistory(stored);
    try {
      seedSyntheticLocalHistory(database, { sessions: 240, eventsPerSession: 24, nowMs: NOW, spanDays: 60 });
      const ids = (database
        .prepare("SELECT repo_id AS id FROM local_session GROUP BY repo_id ORDER BY COUNT(*) DESC")
        .all() as Array<{ id: string }>).map(({ id }) => id);
      [to, from] = ids as [string, string];
    } finally {
      database.close();
    }
    merges = { byRepo: { [from]: to } };
    asOne = recordedAsOne(stored, from, to);
  });

  it.each([7, 30, 90])("give the overview of %i days that one project would have had", (rangeDays) => {
    const options = { nowMs: NOW, rangeDays, neverRepoIds: new Set<string>() };
    const split = buildLocalOverview({ ...options, directory: stored });
    const merged = buildLocalOverview({ ...options, directory: stored, merges });
    expect(split.usage.projects).toHaveLength(merged.usage.projects.length + 1);
    expect(merged).toEqual(buildLocalOverview({ ...options, directory: asOne }));
  });

  it("give the developer model of the project, asked for by either id", () => {
    const options = { nowMs: NOW, rangeDays: 30 };
    const whole = buildLocalDeveloperModel({ ...options, directory: asOne, repoId: to });
    expect(whole.focus.projectFocus[0]!.sessions).toBeGreaterThan(
      buildLocalDeveloperModel({ ...options, directory: stored, repoId: to }).focus.projectFocus[0]!.sessions,
    );
    for (const repoId of [to, from]) {
      expect(buildLocalDeveloperModel({ ...options, directory: stored, repoId, merges })).toEqual(whole);
    }
    expect(buildLocalDeveloperModel({ ...options, directory: stored, merges })).toEqual(
      buildLocalDeveloperModel({ ...options, directory: asOne }),
    );
  });

  it("give the live board and every page of its sessions", () => {
    expect(buildLocalLive({ nowMs: NOW, directory: stored, merges })).toEqual(
      buildLocalLive({ nowMs: NOW, directory: asOne }),
    );
    const pages = (where: { directory: string; merges?: ProjectMerges }, repoId: string) => {
      const sessions = [];
      let cursor: string | null = null;
      do {
        const page = buildLocalSessionPage({ ...where, nowMs: NOW, limit: 20, cursor, repoId });
        sessions.push(...page.sessions);
        cursor = page.nextCursor;
      } while (cursor !== null);
      return sessions;
    };
    const whole = pages({ directory: asOne }, to);
    expect(whole.length).toBeGreaterThan(20);
    for (const repoId of [to, from]) expect(pages({ directory: stored, merges }, repoId)).toEqual(whole);
    const one = whole.at(-1)!.sessionId;
    expect(buildLocalSessionSummary(one, { directory: stored, nowMs: NOW, merges })).toEqual(
      buildLocalSessionSummary(one, { directory: asOne, nowMs: NOW }),
    );
  });

  it("give the preflight of the project", () => {
    const machinePosture = { hardware: null, loadAndSwap: null };
    const read = (where: { directory: string; merges?: ProjectMerges }, repoId: string) =>
      buildCliPreflight({ ...where, nowMs: NOW, repoId, machinePosture });
    const whole = read({ directory: asOne }, to);
    for (const repoId of [to, from]) expect(read({ directory: stored, merges }, repoId)).toEqual(whole);
  });
});

describe("a merge saved on the settings page", () => {
  it("folds the cards on the next refresh, without a new event", async () => {
    const dir = directory();
    vi.stubEnv("SEORAK_DIR", dir);
    vi.stubEnv("SEORAK_CONTROL_DIR", dir);
    const at = new Date(Date.now() - 2 * 60_000).toISOString();
    appendLocalEvents(
      [REPO_A, REPO_B].flatMap((repoId): SessionEvent[] => run(`run-${repoId[0]}`, at, repoId, repoId[0]!)),
      dir,
    );
    const server = createLocalPlaneServer({ directory: dir, assetsDirectory: null });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const merge = (target: string | null) =>
        fetch(`${base}/settings`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectMerges: { byRepo: { [REPO_A]: target } } }),
        });
      const read = async (path: string) => (await fetch(`${base}${path}`)).json();
      const shown = async () => {
        const { usage } = (await read("/overview?days=7")) as OverviewSnapshot;
        const { focus } = (await read("/developer-model?days=7")) as DeveloperModelSnapshot;
        const { live } = (await read("/live")) as { live: SessionSummary[] };
        const { sessions } = (await read(`/sessions?repoId=${REPO_B}`)) as SessionPage;
        const one = (await read("/sessions/run-a")) as SessionSummary;
        const { activeSessions } = (await read(`/preflight?repoId=${REPO_A}`)) as { activeSessions: unknown[] };
        return {
          cards: usage.projects.map(({ repoId, sessions }) => `${repoId[0]} ${sessions}`).sort(),
          focus: focus.projectFocus.map(({ repoId, sessions }) => `${repoId[0]} ${sessions}`).sort(),
          live: live.map(({ repoId }) => repoId[0]).sort(),
          page: sessions.length,
          one: one.repoId[0],
          preflight: activeSessions.length,
        };
      };
      const split = { cards: ["a 1", "b 1"], focus: ["a 1", "b 1"], live: ["a", "b"], page: 1, one: "a", preflight: 1 };
      expect(await shown()).toEqual(split);
      const askHere = async () => {
        const asked = await fetch(`${base}/chat`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base },
          body: JSON.stringify({ message: "How is this project doing?", context: { surface: "web", repoId: REPO_A } }),
        });
        return ((await asked.json()) as { message: { content: string } }).message.content;
      };
      expect(await askHere()).toMatch(/^a logged 1 session /);
      expect((await merge(REPO_B)).status).toBe(200);
      expect(await askHere()).toMatch(/^b logged 2 sessions /);
      // What names no project finds none, also when every object has a property of that name.
      expect((await read("/sessions?repoId=constructor")) as SessionPage).toMatchObject({ sessions: [] });
      expect(await shown()).toEqual({ cards: ["b 2"], focus: ["b 2"], live: ["b", "b"], page: 2, one: "b", preflight: 2 });
      expect((await merge(null)).status).toBe(200);
      expect(await shown()).toEqual(split);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("the project that an id counts in", () => {
  const [a, b, c] = [REPO_A, REPO_B, REPO_C];

  it("is the end of a chain, and its own id where the merges lead in a circle", () => {
    const chain = { byRepo: { [a]: b, [b]: c } };
    expect([a, b, c].map((id) => projectIdOf(chain, id))).toEqual([c, c, c]);
    const circle = { byRepo: { [a]: b, [b]: a } };
    expect([a, b, c].map((id) => projectIdOf(circle, id))).toEqual([a, b, c]);
  });

  it("has the newest name of its own, or of what is merged into it when it has none", () => {
    const dir = directory();
    appendLocalEvents(localHistoryFixture(), dir, FIXTURE_NOW);
    const names = (merges: ProjectMerges) =>
      buildLocalSessionPage({ directory: dir, nowMs: FIXTURE_NOW, limit: 100, merges }).sessions
        .map(({ repoId, project }) => `${repoId[0]} ${project}`);
    const own = new Map(names({ byRepo: {} }).map((name) => [name[0]!, name.slice(2)]));
    expect(new Set(names({ byRepo: { [a]: b } }))).toContain(`b ${own.get("b")}`);
    expect(names({ byRepo: { [a]: b } }).filter((name) => name.startsWith("a"))).toEqual([]);
    const unknown = "7".repeat(64);
    expect(names({ byRepo: { [a]: unknown } })).toContain(`7 ${own.get("a")}`);
  });
});

describe("a merge that the settings store", () => {
  it("reaches the terminal's chat by each name, and comes undone with the merge", async () => {
    const dir = directory();
    vi.stubEnv("SEORAK_DIR", dir);
    vi.stubEnv("SEORAK_CONTROL_DIR", dir);
    appendLocalEvents([
      ...run("old", "2026-12-13T09:00:00.000Z", REPO_A, "zebra"),
      ...run("new", "2026-12-14T09:00:00.000Z", REPO_B, "atlas"),
    ], dir, NOW);
    const fire = {
      kind: "cost_spike", sessionId: "old", project: "zebra", repoId: REPO_A, signalLabel: "Cost spike",
      triggeredAt: new Date(NOW - 60_000).toISOString(), body: "A body.", deepLink: "seorak://home", interruptionLevel: "active",
    };
    recordLocalInterventionFire(fire, JSON.stringify(fire), "fire-1", false, { directory: dir, nowMs: NOW });
    const ask = async (message: string) =>
      (await planAndSynthesizeLocalChat(
        { message },
        { nowMs: NOW, adapters: createCliChatAdapters({ directory: dir, nowMs: NOW }) },
      )).content;

    expect(await ask("How is zebra doing?")).toMatch(/^zebra logged 1 session /);
    writeLocalSettings({ projectMerges: { byRepo: { [REPO_A]: REPO_B } } }, dir);
    for (const name of ["zebra", "atlas"]) {
      expect(await ask(`How is ${name} doing?`)).toMatch(/^\w+ logged 2 sessions in the last 7 days/);
      expect(await ask(`Show my latest run in ${name}`)).toMatch(/^Session in atlas /);
    }
    expect(await ask("Any alerts in atlas?")).toMatch(/^1 watch fire in atlas .* on atlas /);
    writeLocalSettings({ projectMerges: { byRepo: { [REPO_A]: null } } }, dir);
    expect(await ask("How is zebra doing?")).toMatch(/^zebra logged 1 session /);
  });

  it("is the project that the terminal's chat means in a checkout of the merged one", async () => {
    const dir = directory();
    const checkout = directory();
    vi.stubEnv("SEORAK_DIR", dir);
    vi.stubEnv("SEORAK_CONTROL_DIR", dir);
    execFileSync("git", ["init", "-q", checkout]);
    const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    execFileSync("git", ["-C", checkout, ...author, "commit", "-q", "--allow-empty", "-m", "first"]);
    const { repoId } = repoIdentityForReading(checkout)!;
    const at = new Date(Date.now() - 60 * 60_000).toISOString();
    appendLocalEvents([...run("old", at, repoId, "zebra"), ...run("new", at, REPO_B, "atlas")], dir);
    const said: unknown[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => void said.push(line));
    const ask = async () => {
      expect(await runCliAsk(["How is this project doing?"], { cwd: checkout, deterministic: true })).toBe(0);
      return String(said.at(-1));
    };

    expect(await ask()).toContain("zebra logged 1 session ");
    writeLocalSettings({ projectMerges: { byRepo: { [repoId]: REPO_B } } }, dir);
    expect(await ask()).toContain("atlas logged 2 sessions ");
  });

  it("changes no answer of the private API, for all projects or for one", async () => {
    const dir = directory();
    vi.stubEnv("SEORAK_DIR", dir);
    vi.stubEnv("SEORAK_CONTROL_DIR", dir);
    appendLocalEvents(localHistoryFixture(), dir, FIXTURE_NOW);
    const now = new Date(FIXTURE_NOW);
    const audience = "http://127.0.0.1:4318/api/v1";
    const readers = [undefined, REPO_A, REPO_B].map((repoId): LocalIntegrationPrincipal => {
      const { token } = createLocalIntegrationCredential({
        directory: dir, audience, scopes: ["period:read", "sessions:read"], nowMs: FIXTURE_NOW,
        expiresAt: new Date(FIXTURE_NOW + 86_400_000).toISOString(),
        ...(repoId === undefined ? {} : { repoId }),
      });
      const authorized = authorizeLocalIntegrationCredential(`Bearer ${token}`, {
        directory: dir, audience, scope: "sessions:read", routeClass: "read", nowMs: FIXTURE_NOW,
      });
      if (!authorized.ok) throw new Error(authorized.reason);
      return authorized.principal;
    });
    const options = { directory: dir, now };
    const answers = () =>
      Promise.all(readers.map(async (reader) => ({
        period: await queryLocalPrivatePeriod(reader, 7, options),
        scoreboard: await queryLocalPrivateRepoScoreboard(reader, { rangeDays: 7 }, options),
        projects: queryLocalPrivateProjects(reader, options),
        sessions: queryLocalPrivateSessions(reader, { ...options, limit: 50, cursor: null }),
        preflight: queryLocalPrivatePreflight(reader, {}, options).preflight?.activeSessions,
        live: queryLocalPrivateLive(reader, options),
      })));
    const before = await answers();
    writeLocalSettings({ projectMerges: { byRepo: { [REPO_A]: REPO_B } } }, dir);
    expect(before[0]!.sessions.items.length).toBeGreaterThan(3);
    expect(await answers()).toEqual(before);
  });
});
