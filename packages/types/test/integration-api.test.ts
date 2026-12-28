import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  INTEGRATION_API_VERSION,
  INTEGRATION_REPLAY_LENSES,
  INTEGRATION_SCOPES,
  LOCAL_INTEGRATION_SCOPES,
  LOCAL_ONLY_INTEGRATION_SCOPES,
  LOCAL_PRIVATE_MCP_TOOL_CATALOG,
  LOCAL_PRIVATE_MCP_TOOL_NAMES,
  LOCAL_PRIVATE_MCP_TOOL_SCOPES,
  LOCAL_RESOURCE_CURSOR_PATTERN,
  CAPACITY_REQUEST_LIMITS,
  RESOURCE_KINDS,
  RESOURCE_READ_LIMITS,
  RESOURCE_STATES,
  PRIVATE_MCP_TOOL_CATALOG,
  PRIVATE_MCP_TOOL_NAMES,
  PRIVATE_LIVE_MAX_SESSIONS,
  PRIVATE_LIVE_STALE_AFTER_SECONDS,
  PRIVATE_LIVE_WINDOW_HOURS,
  PRIVATE_MCP_TOOL_SCOPES,
  PRIVATE_PROJECTS_MAX,
  PUBLICATION_SURFACES,
  PUBLIC_PROFILE_FIELDS,
  PUBLIC_PROJECT_EVIDENCE_FIELDS,
  PUBLIC_PROJECT_FIELDS,
  parsePrivateSessionResolveInput,
  type IntegrationCredentialIssueRequest,
  type PrivateLiveDto,
  type PrivatePeriodDto,
  type PrivateProjectRepositoriesDto,
  type PrivateSessionDto,
  type PrivateUsageLimitsDto,
  type PublicProfilePublicationDto,
  type PublicProjectPublicationDto,
  emptyHumanWaitPerformance,
  emptyLandingPerformance,
} from "../src/index.ts";

const range = { from: "2026-07-01", through: "2026-07-31" } as const;
const freshness = {
  state: "fresh",
  generatedAt: "2026-08-01T00:00:00.000Z",
  dataThrough: "2026-07-31T23:59:59.000Z",
  staleAt: "2026-08-01T00:05:00.000Z",
} as const;
const coverage = {
  requested: range,
  observed: range,
  matchedSessionCount: 4,
  includedSessionCount: 4,
  complete: true,
  omissions: [],
} as const;

test("the v1 scope vocabulary is closed and least-privilege", () => {
  assert.equal(INTEGRATION_API_VERSION, "v1");
  assert.deepEqual([...INTEGRATION_SCOPES], [
    "period:read",
    "sessions:read",
    "replay:read",
    "limits:read",
    "live:read",
    "repos:read",
  ]);
  // No MCP tool is reachable with limits:read or live:read; each grants one HTTP read only.
  assert.ok(!Object.values(PRIVATE_MCP_TOOL_SCOPES).includes("limits:read" as never));
  assert.ok(!Object.values(PRIVATE_MCP_TOOL_SCOPES).includes("live:read" as never));
  assert.ok(!Object.values(PRIVATE_MCP_TOOL_SCOPES).includes("repos:read" as never));

  // The machine footprint, resource, and action scopes are issued by the local
  // collector only. They stay out of INTEGRATION_SCOPES, the list the owner cell
  // validates issuance against, so no hosted credential can ever carry one.
  assert.deepEqual([...LOCAL_ONLY_INTEGRATION_SCOPES], [
    "footprint:read",
    "resources:read",
  ]);
  // No integration credential can queue an action: that is a first-party write.
  assert.ok(!(LOCAL_INTEGRATION_SCOPES as readonly string[]).includes("actions:approve"));
  for (const scope of LOCAL_ONLY_INTEGRATION_SCOPES) {
    assert.ok(!(INTEGRATION_SCOPES as readonly string[]).includes(scope), scope);
    assert.ok(!Object.values(PRIVATE_MCP_TOOL_SCOPES).includes(scope as never), scope);
  }
  assert.deepEqual([...LOCAL_INTEGRATION_SCOPES], [
    ...INTEGRATION_SCOPES,
    ...LOCAL_ONLY_INTEGRATION_SCOPES,
  ]);

  const request: IntegrationCredentialIssueRequest = {
    apiVersion: INTEGRATION_API_VERSION,
    audience: "seorak:private-api",
    scopes: ["period:read"],
    expiresAt: "2026-09-01T00:00:00.000Z",
    restrictions: { projectRefs: ["project_public_ref"], dateRange: range },
    rateLimit: { requestsPerMinute: 30, burst: 5 },
  };
  assert.equal(request.expiresAt, "2026-09-01T00:00:00.000Z");
  assert.deepEqual(request.restrictions?.projectRefs, ["project_public_ref"]);
});

test("a usage-limit reading names its source and age and never its account", () => {
  const limits: PrivateUsageLimitsDto = {
    apiVersion: INTEGRATION_API_VERSION,
    availability: { state: "available", reason: null },
    freshness: {
      state: "fresh",
      generatedAt: "2026-09-30T19:20:00.000Z",
      dataThrough: "2026-09-30T19:18:00.000Z",
      staleAt: "2026-09-30T19:23:00.000Z",
    },
    readings: [{
      agent: "codex",
      window: "weekly",
      usedPercent: 62,
      resetsAt: "2026-10-06T09:00:00.000Z",
      observedAt: "2026-09-30T19:18:00.000Z",
      freshness: "fresh",
      source: "provider-reported",
      account: { state: "unidentified", ref: null },
    }],
  };
  // No session coverage, no count leg, no server-computed remaining share.
  assert.deepEqual(Object.keys(limits).sort(), [
    "apiVersion", "availability", "freshness", "readings",
  ]);
  assert.deepEqual(Object.keys(limits.readings[0]!).sort(), [
    "account", "agent", "freshness", "observedAt", "resetsAt", "source", "usedPercent",
    "window",
  ]);
});

test("a live row says what a session is doing and nothing about what it did", () => {
  assert.equal(PRIVATE_LIVE_WINDOW_HOURS, 24);
  assert.equal(PRIVATE_LIVE_MAX_SESSIONS, 100);
  assert.equal(PRIVATE_LIVE_STALE_AFTER_SECONDS, 30);
  const live: PrivateLiveDto = {
    apiVersion: INTEGRATION_API_VERSION,
    availability: { state: "available", reason: null },
    coverage: {
      requested: { from: "2026-10-28", through: "2026-10-29" },
      observed: { from: "2026-10-29", through: "2026-10-29" },
      matchedSessionCount: 1,
      includedSessionCount: 1,
      complete: true,
      omissions: [],
    },
    freshness: {
      state: "fresh",
      generatedAt: "2026-10-29T12:00:00.000Z",
      dataThrough: "2026-10-29T11:57:00.000Z",
      staleAt: "2026-10-29T12:00:30.000Z",
    },
    sessions: [{
      sessionRef: "ses_6b1f0c2d9e8a47f3b5c4d2e1f0a9b8c7",
      projectRef: "prj_0a1b2c3d4e5f60718293a4b5c6d7e8f9",
      agent: "claude-code",
      status: "idle",
      awaitingInput: true,
      startedAt: "2026-10-29T11:37:00.000Z",
      lastEventAt: "2026-10-29T11:57:00.000Z",
      endedAt: null,
      lastTurnOutcome: "failed",
      lastTurnEndedAt: "2026-10-29T11:56:30.000Z",
      lastPromptAt: "2026-10-29T11:52:00.000Z",
    }],
  };
  assert.deepEqual(Object.keys(live.sessions[0]!), [
    "sessionRef",
    "projectRef",
    "agent",
    "status",
    "awaitingInput",
    "startedAt",
    "lastEventAt",
    "endedAt",
    "lastTurnOutcome",
    "lastTurnEndedAt",
    "lastPromptAt",
  ]);
});

test("a project names its GitHub repository or says it has none, and nothing else", () => {
  assert.equal(PRIVATE_PROJECTS_MAX, 100);
  const projects: PrivateProjectRepositoriesDto = {
    apiVersion: INTEGRATION_API_VERSION,
    availability: { state: "available", reason: null },
    freshness: {
      state: "fresh",
      generatedAt: "2026-10-29T12:00:00.000Z",
      dataThrough: "2026-10-29T11:57:00.000Z",
      staleAt: "2026-10-29T12:05:00.000Z",
    },
    projects: [
      { projectRef: "prj_0a1b2c3d4e5f60718293a4b5c6d7e8f9", githubRepository: "owner/name" },
      { projectRef: "prj_1a1b2c3d4e5f60718293a4b5c6d7e8f9", githubRepository: null },
    ],
  };
  for (const project of projects.projects) {
    assert.deepEqual(Object.keys(project), ["projectRef", "githubRepository"]);
  }
});

test("private reads make availability, coverage, and freshness explicit", () => {
  const period: PrivatePeriodDto = {
    apiVersion: INTEGRATION_API_VERSION,
    availability: { state: "available", reason: null },
    coverage,
    freshness,
    period: range,
    projectRef: null,
    metrics: {
      sessionCount: 4,
      completedSessionCount: 3,
      toolCallCount: 19,
      promptCount: 7,
      inputTokens: 1_000,
      outputTokens: 400,
      costUsd: 1.25,
      shippedChangeRate: 2 / 3,
    },
    performance: {
      landing: emptyLandingPerformance(),
      waits: emptyHumanWaitPerformance(),
      recovery: null,
    },
  };

  assert.equal(period.availability.state, "available");
  assert.equal(period.coverage.complete, true);
  assert.equal(period.freshness.state, "fresh");
  assert.equal(period.projectRef, null);
});

test("replay exposes the canonical lens allowlist, not events", () => {
  assert.deepEqual([...INTEGRATION_REPLAY_LENSES], [
    "tool-mix",
    "verification",
    "cadence",
    "session-detail",
  ]);
});

test("private MCP publishes one closed read-only catalog and scope map", () => {
  assert.deepEqual([...PRIVATE_MCP_TOOL_NAMES], [
    "period_summary",
    "list_sessions",
    "get_session_outcome",
    "replay_lens",
    "resolve_session",
    "preflight",
    "verify_run",
    "repo_scoreboard",
  ]);
  assert.deepEqual(
    PRIVATE_MCP_TOOL_CATALOG.map(({ name }) => name),
    [...PRIVATE_MCP_TOOL_NAMES],
  );
  assert.deepEqual(PRIVATE_MCP_TOOL_SCOPES, {
    period_summary: "period:read",
    list_sessions: "sessions:read",
    get_session_outcome: "sessions:read",
    replay_lens: "replay:read",
    resolve_session: "sessions:read",
    preflight: "sessions:read",
    verify_run: "sessions:read",
    repo_scoreboard: "period:read",
  });

  for (const tool of PRIVATE_MCP_TOOL_CATALOG) {
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
  }

  const sessions = PRIVATE_MCP_TOOL_CATALOG.find(
    (tool) => tool.name === "list_sessions",
  );
  const outcome = PRIVATE_MCP_TOOL_CATALOG.find(
    (tool) => tool.name === "get_session_outcome",
  );
  assert.deepEqual(
    sessions?.inputSchema.properties.cursor.pattern,
    "^cur_[0-9a-f]{32}_[0-9a-f]{64}$",
  );
  assert.deepEqual(
    outcome?.inputSchema.properties.sessionRef.pattern,
    "^ses_[0-9a-f]{32}$",
  );
});

test("the local-only resource tools are a separate closed read-only catalog", () => {
  assert.deepEqual([...LOCAL_PRIVATE_MCP_TOOL_NAMES], [
    "capacity_check",
    "machine_footprint",
    "list_resources",
    "session_footprint",
    "leak_report",
  ]);
  assert.deepEqual(
    LOCAL_PRIVATE_MCP_TOOL_CATALOG.map(({ name }) => name),
    [...LOCAL_PRIVATE_MCP_TOOL_NAMES],
  );
  // The owner cell serves the shared catalog; these never join it.
  for (const name of LOCAL_PRIVATE_MCP_TOOL_NAMES) {
    assert.equal((PRIVATE_MCP_TOOL_NAMES as readonly string[]).includes(name), false, name);
  }
  assert.deepEqual(LOCAL_PRIVATE_MCP_TOOL_SCOPES, {
    capacity_check: "resources:read",
    machine_footprint: "footprint:read",
    list_resources: "resources:read",
    session_footprint: "resources:read",
    leak_report: "resources:read",
  });
  for (const scope of Object.values(LOCAL_PRIVATE_MCP_TOOL_SCOPES)) {
    assert.equal((LOCAL_ONLY_INTEGRATION_SCOPES as readonly string[]).includes(scope), true, scope);
  }

  for (const tool of LOCAL_PRIVATE_MCP_TOOL_CATALOG) {
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    // No tool can name an action, a resource to act on, or a path.
    const text = JSON.stringify(tool.inputSchema);
    for (const forbidden of ["action", "resourceRef", "leakRef", "fingerprint", "path"]) {
      assert.equal(text.includes(`"${forbidden}"`), false, `${tool.name} accepts ${forbidden}`);
    }
  }

  const byName = Object.fromEntries(
    LOCAL_PRIVATE_MCP_TOOL_CATALOG.map((tool) => [tool.name, tool.inputSchema]),
  ) as Record<string, { properties: Record<string, Record<string, unknown>>; required?: readonly string[] }>;
  assert.deepEqual(byName.capacity_check!.properties.sessions, {
    type: "integer",
    minimum: CAPACITY_REQUEST_LIMITS.min,
    maximum: CAPACITY_REQUEST_LIMITS.max,
    description: "Sessions you are about to start. Default 1.",
  });
  assert.equal(byName.machine_footprint!.properties.projectRef!.pattern, "^prj_[0-9a-f]{32}$");
  const list = byName.list_resources!.properties;
  assert.deepEqual((list.kinds!.items as { enum: unknown }).enum, RESOURCE_KINDS);
  assert.deepEqual((list.states!.items as { enum: unknown }).enum, RESOURCE_STATES);
  assert.equal(list.limit!.maximum, RESOURCE_READ_LIMITS.listPageMax);
  assert.equal(list.sessionRef!.pattern, "^ses_[0-9a-f]{32}$");
  assert.equal(list.cursor!.pattern, LOCAL_RESOURCE_CURSOR_PATTERN.source);
  assert.deepEqual(byName.session_footprint!.required, ["sessionRef"]);
  assert.deepEqual(byName.leak_report!.properties.rangeDays!.enum, RESOURCE_READ_LIMITS.leakRangeDays);
  assert.deepEqual(byName.leak_report!.required, ["rangeDays"]);

  assert.match("rcur_" + "A".repeat(40), LOCAL_RESOURCE_CURSOR_PATTERN);
  assert.doesNotMatch("rcur_short", LOCAL_RESOURCE_CURSOR_PATTERN);
  assert.doesNotMatch("rcur_" + "A".repeat(600), LOCAL_RESOURCE_CURSOR_PATTERN);
  assert.doesNotMatch("rsc_" + "0".repeat(32), LOCAL_RESOURCE_CURSOR_PATTERN);
});

test("publication surfaces and their field/evidence vocabularies are explicit", () => {
  assert.deepEqual([...PUBLICATION_SURFACES], ["web", "search", "api", "mcp"]);
  assert.deepEqual([...PUBLIC_PROFILE_FIELDS], [
    "displayName",
    "headline",
    "bio",
    "location",
    "avatarUrl",
    "contactUrl",
  ]);
  assert.deepEqual([...PUBLIC_PROJECT_FIELDS], [
    "name",
    "summary",
    "role",
    "startedOn",
    "endedOn",
    "projectUrl",
    "sourceUrl",
    "technologies",
  ]);
  assert.deepEqual([...PUBLIC_PROJECT_EVIDENCE_FIELDS], [
    "sessionCount",
    "toolCallCount",
    "shippedChangeRate",
    "lineSurvivalRate",
  ]);
});

test("web, search, API, and MCP publication grants are independent", () => {
  const profile: PublicProfilePublicationDto = {
    apiVersion: INTEGRATION_API_VERSION,
    publicationVersion: 3,
    publishedAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T01:00:00.000Z",
    revokedAt: null,
    profileSlug: "ada",
    grants: {
      web: { enabled: true, fields: ["displayName", "contactUrl"] },
      search: { enabled: true, fields: ["displayName"] },
      api: { enabled: false, fields: [] },
      mcp: { enabled: false, fields: [] },
    },
    profile: {
      displayName: "Ada",
      contactUrl: "https://example.com/contact",
    },
  };

  const project: PublicProjectPublicationDto = {
    apiVersion: INTEGRATION_API_VERSION,
    publicationVersion: 1,
    publishedAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    revokedAt: null,
    profileSlug: "ada",
    projectSlug: "compiler",
    grants: {
      web: {
        enabled: true,
        fields: ["name", "summary"],
        evidence: ["sessionCount"],
      },
      search: { enabled: true, fields: ["name"], evidence: [] },
      api: { enabled: false, fields: [], evidence: [] },
      mcp: { enabled: false, fields: [], evidence: [] },
    },
    project: { name: "Compiler", summary: "A public project." },
    evidence: {
      sessionCount: {
        value: 4,
        unit: "count",
        availability: { state: "available", reason: null },
        sampleSize: 4,
        coverage: { period: range, complete: true },
        generatedAt: "2026-08-01T00:00:00.000Z",
        freshness,
      },
    },
  };

  assert.deepEqual(profile.grants.api, { enabled: false, fields: [] });
  assert.deepEqual(project.grants.mcp, {
    enabled: false,
    fields: [],
    evidence: [],
  });
  assert.equal(profile.profile.contactUrl?.startsWith("https://"), true);
});

test("the external contract declares no internal identifier-shaped fields", () => {
  const source = readFileSync(
    new URL("../src/integration-api.ts", import.meta.url),
    "utf8",
  );
  const forbiddenProperty = /^\s*(?:readonly\s+)?(?:owner|member|session|repo|device|tenant)Id\??\s*:/gim;
  assert.doesNotMatch(source, forbiddenProperty);
  assert.doesNotMatch(source, /\brawEvents?\??\s*:/i);
});

test("a resolve request is exactly an agent and a native id, parsed strictly", () => {
  const uuid = "0f7c1a52-3b9e-4d1a-9f2e-6c0b8d4e1a27";
  assert.deepEqual(parsePrivateSessionResolveInput({ agent: "claude-code", nativeSessionId: uuid }), {
    agent: "claude-code",
    nativeSessionId: uuid,
  });
  for (const agent of [
    "claude-code",
    "codex",
    "gemini-cli",
    "antigravity",
    "cursor",
    "opencode",
    "salidium",
    "custom",
  ] as const) {
    assert.equal(
      parsePrivateSessionResolveInput({ agent, nativeSessionId: uuid })?.agent,
      agent,
    );
  }
  for (const refused of [
    null,
    [],
    "claude-code",
    {},
    { agent: "claude-code" },
    { nativeSessionId: uuid },
    { agent: "unknown-agent", nativeSessionId: uuid },
    { agent: "claude-code", nativeSessionId: "" },
    { agent: "claude-code", nativeSessionId: "../etc/passwd" },
    { agent: "claude-code", nativeSessionId: "a".repeat(257) },
    { agent: "claude-code", nativeSessionId: 42 },
    { agent: "claude-code", nativeSessionId: uuid, sessionRef: "ses_" + "a".repeat(32) },
  ]) {
    assert.equal(parsePrivateSessionResolveInput(refused), null, JSON.stringify(refused));
  }
  assert.ok(parsePrivateSessionResolveInput({ agent: "codex", nativeSessionId: "a".repeat(256) }));
});

test("session summary and resolve DTOs carry startedIntoFullMachine as one grounded fact", () => {
  const resolved: PrivateSessionDto = {
    apiVersion: INTEGRATION_API_VERSION,
    availability: { state: "available", reason: null },
    coverage,
    freshness,
    session: {
      sessionRef: "ses_6b1f0c2d9e8a47f3b5c4d2e1f0a9b8c7",
      projectRef: "prj_0a1b2c3d4e5f60718293a4b5c6d7e8f9",
      agent: "claude-code",
      status: "active",
      startedAt: "2026-11-14T08:00:00.000Z",
      endedAt: null,
      elapsedSeconds: 900,
      toolCallCount: 12,
      promptCount: null,
      costUsd: 1.4,
      launcher: null,
      startedIntoFullMachine: true,
    },
  };
  assert.deepEqual(Object.keys(resolved.session!), [
    "sessionRef",
    "projectRef",
    "agent",
    "status",
    "startedAt",
    "endedAt",
    "elapsedSeconds",
    "toolCallCount",
    "promptCount",
    "costUsd",
    "launcher",
    "startedIntoFullMachine",
  ]);

  const unobserved: PrivateSessionDto = {
    ...resolved,
    session: { ...resolved.session!, startedIntoFullMachine: null },
  };
  assert.equal(unobserved.session?.startedIntoFullMachine, null);
});
