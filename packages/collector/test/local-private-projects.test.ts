import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PRIVATE_PROJECTS_MAX,
  type IntegrationScope,
  type PrivateProjectRepositoriesDto,
  type SessionEvent,
} from "@seorak/types";
import { createLocalIntegrationCredential } from "../src/local-integration-store.ts";
import { classifyLocalPlaneRequestTarget } from "../src/local-plane-routes.ts";
import { handleLocalPrivateApi } from "../src/local-private-http.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";
import { captureSettingsPath } from "../src/paths.ts";

const ORIGIN = "http://127.0.0.1:4318";
const API_AUDIENCE = `${ORIGIN}/api/v1`;
const NOW = Date.parse("2026-10-29T12:00:00.000Z");
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);
const REPO_C = "c".repeat(64);
const REPO_OLD = "d".repeat(64);
const temporary: string[] = [];

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function ago(ms: number): string {
  return new Date(NOW - ms).toISOString();
}

function start(
  sessionId: string,
  at: string,
  repoId: string,
  githubRepository?: string,
): SessionEvent {
  return {
    kind: "session.start",
    eventId: `${sessionId}-start`,
    sessionId,
    at,
    repoId,
    repoLabel: "secret-project-label",
    agent: "claude-code",
    agentVersion: "1.0.0",
    ...(githubRepository === undefined ? {} : { githubRepository }),
  };
}

function seeded(events: SessionEvent[], optedIn: boolean | null): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-private-projects-"));
  temporary.push(dir);
  for (const event of events) appendLocalEvent(event, dir);
  if (optedIn !== null) {
    writeFileSync(captureSettingsPath(dir), JSON.stringify({ githubRepository: optedIn }), "utf8");
  }
  return dir;
}

function issue(dir: string, scopes: readonly IntegrationScope[], repoId?: string) {
  return createLocalIntegrationCredential({
    directory: dir,
    audience: API_AUDIENCE,
    scopes,
    expiresAt: new Date(NOW + DAY).toISOString(),
    nowMs: NOW,
    ...(repoId === undefined ? {} : { repoId }),
  });
}

function read(dir: string, token: string, target = "/api/v1/projects") {
  const classified = classifyLocalPlaneRequestTarget(target, "GET");
  if (classified.authority !== "api") throw new Error(`expected API route for ${target}`);
  return handleLocalPrivateApi(classified, `Bearer ${token}`, API_AUDIENCE, {
    directory: dir,
    now: () => new Date(NOW),
  });
}

/** Four projects: renamed, never named, named then unnamed, and one past retention. */
function portfolio(): SessionEvent[] {
  return [
    start("a-old", ago(2 * DAY), REPO_A, "owner/old-name"),
    start("a-new", ago(HOUR), REPO_A, "owner/new-name"),
    start("b-only", ago(2 * HOUR), REPO_B),
    start("c-named", ago(5 * DAY), REPO_C, "owner/c-name"),
    start("c-unnamed", ago(3 * HOUR), REPO_C),
    start("old-named", ago(100 * DAY), REPO_OLD, "owner/too-old"),
  ];
}

describe("local private projects read (repos:read)", () => {
  it("names each project from its newest session that carried a name, newest project first", async () => {
    const dir = seeded(portfolio(), true);
    const credential = issue(dir, ["repos:read"]);
    const response = await read(dir, credential.token);
    expect(response.status).toBe(200);
    const body = response.value as PrivateProjectRepositoriesDto;
    expect(body.projects.map((project) => project.githubRepository)).toEqual([
      "owner/new-name",
      null,
      "owner/c-name",
    ]);
    for (const project of body.projects) {
      expect(Object.keys(project)).toEqual(["projectRef", "githubRepository"]);
      expect(project.projectRef).toMatch(/^prj_[0-9a-f]{32}$/);
    }
    expect(new Set(body.projects.map((project) => project.projectRef)).size).toBe(3);
    expect(body).toMatchObject({
      apiVersion: "v1",
      availability: { state: "available", reason: null },
      freshness: {
        state: "fresh",
        generatedAt: new Date(NOW).toISOString(),
        dataThrough: ago(HOUR),
      },
    });
    const serialized = JSON.stringify(body);
    for (const leaked of [REPO_A, "secret-project-label", "owner/too-old", "owner/old-name"]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it("withholds every name and the list itself while the owner has the opt-in off", async () => {
    for (const optedIn of [false, null]) {
      const dir = seeded(portfolio(), optedIn);
      const credential = issue(dir, ["repos:read"]);
      const body = (await read(dir, credential.token)).value as PrivateProjectRepositoriesDto;
      expect(body.availability).toEqual({ state: "unavailable", reason: "not-captured" });
      expect(body.projects).toEqual([]);
      expect(JSON.stringify(body)).not.toContain("owner/");
    }
  });

  it("refuses every grant without repos:read, and repos:read opens nothing else", async () => {
    const dir = seeded(portfolio(), true);
    const others = issue(dir, ["period:read", "sessions:read", "replay:read", "limits:read", "live:read"]);
    const refused = await read(dir, others.token);
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.value)).not.toContain("owner/");
    const repos = issue(dir, ["repos:read"]);
    for (const target of ["/api/v1/sessions", "/api/v1/live", "/api/v1/usage-limits"]) {
      expect((await read(dir, repos.token, target)).status, target).toBe(403);
    }
  });

  it("keeps a session's first name through a resume, as the owner cell does", async () => {
    const dir = seeded([
      start("resumed", ago(2 * HOUR), REPO_A, "owner/first-name"),
      // A resume reuses the session id: a new name, or none, changes nothing.
      { ...start("resumed", ago(HOUR), REPO_A, "owner/second-name"), eventId: "resumed-again" },
      { ...start("resumed", ago(30 * 60_000), REPO_A), eventId: "resumed-unnamed" },
    ], true);
    const credential = issue(dir, ["repos:read"]);
    const body = (await read(dir, credential.token)).value as PrivateProjectRepositoriesDto;
    expect(body.projects.map((project) => project.githubRepository)).toEqual(["owner/first-name"]);
  });

  it("keeps a project restriction to its own project", async () => {
    const dir = seeded(portfolio(), true);
    const credential = issue(dir, ["repos:read"], REPO_C);
    const body = (await read(dir, credential.token)).value as PrivateProjectRepositoriesDto;
    expect(body.projects.map((project) => project.githubRepository)).toEqual(["owner/c-name"]);
  });

  it("classifies the read as GET-only repos:read with no selector, and audits it by count", async () => {
    expect(classifyLocalPlaneRequestTarget("/api/v1/projects", "GET")).toMatchObject({
      authority: "api",
      route: "projects",
      scope: "repos:read",
      routeClass: "read",
    });
    expect(classifyLocalPlaneRequestTarget("/api/v1/projects?limit=5", "GET"))
      .toMatchObject({ authority: "reserved-refusal", status: 404 });
    expect(classifyLocalPlaneRequestTarget("/api/v1/projects", "POST"))
      .toMatchObject({ authority: "reserved-refusal", status: 405, allow: "GET" });

    const dir = seeded(portfolio(), true);
    const credential = issue(dir, ["repos:read"]);
    const body = (await read(dir, credential.token)).value as PrivateProjectRepositoriesDto;
    const database = openLocalHistory(dir);
    try {
      expect(database.prepare(
        `SELECT operation, result, http_status, returned_count
           FROM local_integration_query_audit ORDER BY audit_id`,
      ).all()).toEqual([{
        operation: "list_projects",
        result: "ok",
        http_status: 200,
        returned_count: 3,
      }]);
      const audit = JSON.stringify(database.prepare(
        "SELECT * FROM local_integration_query_audit",
      ).all());
      for (const project of body.projects) expect(audit).not.toContain(project.projectRef);
      expect(audit).not.toContain("owner/");
    } finally {
      database.close();
    }
  });

  it("returns at most the newest projects the bound allows and says it stopped", async () => {
    const dir = seeded(Array.from({ length: PRIVATE_PROJECTS_MAX + 1 }, (_, index) =>
      start(
        `bounded-${index}`,
        ago((index + 1) * 60_000),
        index.toString(16).padStart(64, "0"),
        `owner/name-${index}`,
      )), true);
    const credential = issue(dir, ["repos:read"]);
    const body = (await read(dir, credential.token)).value as PrivateProjectRepositoriesDto;
    expect(body.projects).toHaveLength(PRIVATE_PROJECTS_MAX);
    expect(body.projects[0]!.githubRepository).toBe("owner/name-0");
    expect(body.availability).toEqual({ state: "partial", reason: "result-limit" });
  });
});
