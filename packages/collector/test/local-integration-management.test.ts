import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { INTEGRATION_API_VERSION } from "@seorak/types";
import {
  issueLocalIntegrationCredential,
  LocalIntegrationCredentialRequestError,
} from "../src/local-integration-management.ts";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
  listLocalIntegrationCredentials,
  listLocalIntegrationProjects,
  revokeLocalIntegrationCredential,
} from "../src/local-integration-store.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { localHistoryFixture } from "./support/local-history-fixture.ts";

const NOW = Date.parse("2026-08-09T12:00:00.000Z");
const ORIGIN = "http://127.0.0.1:4318";
const temporary: string[] = [];

afterEach(() => {
  for (const path of temporary.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

function seeded(): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-management-"));
  temporary.push(directory);
  for (const event of localHistoryFixture()) appendLocalEvent(event, directory);
  return directory;
}

function request(
  audience: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    apiVersion: INTEGRATION_API_VERSION,
    audience,
    scopes: ["period:read", "sessions:read", "replay:read"],
    expiresAt: "2026-09-08T12:00:00.000Z",
    rateLimit: { requestsPerMinute: 60, burst: 60 },
    ...overrides,
  };
}

describe("local integration owner management", () => {
  it("issues separate exact-audience API and MCP grants and inventories no secret", () => {
    const directory = seeded();
    const api = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/api/v1`),
      { directory, nowMs: NOW },
    );
    const mcp = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/mcp/private`),
      { directory, nowMs: NOW + 1 },
    );
    expect(api.secret).toMatch(/^srkx_[0-9a-f]{32}_[0-9a-f]{64}$/);
    expect(mcp.secret).toMatch(/^srkx_[0-9a-f]{32}_[0-9a-f]{64}$/);
    expect(api.secret).not.toBe(mcp.secret);

    const inventory = listLocalIntegrationCredentials({ directory, nowMs: NOW + 2 });
    expect(inventory.credentials.map(({ audience }) => audience).sort()).toEqual([
      `${ORIGIN}/api/v1`,
      `${ORIGIN}/mcp/private`,
    ]);
    expect(JSON.stringify(inventory)).not.toContain(api.secret);
    expect(JSON.stringify(inventory)).not.toContain(mcp.secret);

    expect(revokeLocalIntegrationCredential(api.credentialRef.slice(4), {
      directory,
      nowMs: NOW + 3,
    })).toBe(true);
    expect(listLocalIntegrationCredentials({ directory, nowMs: NOW + 4 }))
      .toMatchObject({
        credentials: expect.arrayContaining([
          expect.objectContaining({
            credentialRef: api.credentialRef,
            revokedAt: new Date(NOW + 3).toISOString(),
          }),
        ]),
      });
  });

  it("resolves one opaque project and inclusive UTC date restriction", () => {
    const directory = seeded();
    const [project] = listLocalIntegrationProjects({ directory, nowMs: NOW }).projects;
    const issued = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/api/v1`, {
        restrictions: {
          projectRefs: [project!.projectRef],
          dateRange: { from: "2026-01-02", through: "2026-01-03" },
        },
      }),
      { directory, nowMs: NOW },
    );
    expect(issued.restrictions).toEqual({
      projectRefs: [project!.projectRef],
      dateRange: { from: "2026-01-02", through: "2026-01-03" },
    });
  });

  it("issues limits:read beside other scopes for the HTTP API and refuses it for MCP", () => {
    const directory = seeded();
    const api = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/api/v1`, {
        scopes: ["limits:read", "sessions:read", "replay:read"],
      }),
      { directory, nowMs: NOW },
    );
    // Stored and reported in the canonical scope order, whatever order was asked for.
    expect(api.scopes).toEqual(["sessions:read", "replay:read", "limits:read"]);
    expect(listLocalIntegrationCredentials({ directory, nowMs: NOW + 1 }).credentials)
      .toEqual([expect.objectContaining({
        credentialRef: api.credentialRef,
        scopes: ["sessions:read", "replay:read", "limits:read"],
      })]);
    expect(() => issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/mcp/private`, { scopes: ["sessions:read", "limits:read"] }),
      { directory, nowMs: NOW + 2 },
    )).toThrow("limits:read is available to the private HTTP API only");
    // Account-wide: a project or date limit would leave it only ever unavailable.
    const [project] = listLocalIntegrationProjects({ directory, nowMs: NOW }).projects;
    for (const restrictions of [
      { projectRefs: [project!.projectRef] },
      { dateRange: { from: "2026-08-01", through: "2026-08-09" } },
    ]) {
      expect(() => issueLocalIntegrationCredential(
        ORIGIN,
        request(`${ORIGIN}/api/v1`, { scopes: ["sessions:read", "limits:read"], restrictions }),
        { directory, nowMs: NOW + 3 },
      )).toThrow("limits:read is account-wide and cannot be limited to a project or dates");
    }
  });

  it("refuses footprint:read and resources:read on a credential limited to projects or dates", () => {
    const directory = seeded();
    const [project] = listLocalIntegrationProjects({ directory, nowMs: NOW }).projects;
    const restrictionSets = [
      { projectRefs: [project!.projectRef], dateRange: { from: "2026-08-01", through: "2026-08-09" } },
      { projectRefs: [project!.projectRef] },
      { dateRange: { from: "2026-08-01", through: "2026-08-09" } },
    ];
    for (const scope of ["footprint:read", "resources:read"]) {
      for (const audience of [`${ORIGIN}/api/v1`, `${ORIGIN}/mcp/private`]) {
        for (const restrictions of restrictionSets) {
          expect(() => issueLocalIntegrationCredential(
            ORIGIN,
            request(audience, { scopes: ["sessions:read", scope], restrictions }),
            { directory, nowMs: NOW, localOnlyScopes: true },
          )).toThrow(`${scope} is machine-wide and cannot be limited to a project or dates`);
        }
      }
      // The store refuses it too, for a caller that skips management.
      for (const restriction of [
        { repoId: "a".repeat(64) },
        { dataNotBefore: "2026-08-01T00:00:00.000Z", dataNotAfter: "2026-08-09T23:59:59.999Z" },
      ]) {
        expect(() => createLocalIntegrationCredential({
          directory,
          audience: `${ORIGIN}/api/v1`,
          scopes: [scope as "footprint:read" | "resources:read"],
          expiresAt: "2026-09-08T12:00:00.000Z",
          nowMs: NOW,
          ...restriction,
        })).toThrow(`${scope} is machine-wide and cannot be limited to a project or dates`);
      }
    }
    // Unrestricted, both are issued.
    const issued = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/api/v1`, { scopes: ["footprint:read", "resources:read"] }),
      { directory, nowMs: NOW, localOnlyScopes: true },
    );
    expect(issued.scopes).toEqual(["footprint:read", "resources:read"]);
  });

  it("issues footprint:read and resources:read only where the binding serves them", () => {
    const directory = seeded();
    // Unless a binding says it serves the local-only reads, it does not.
    for (const options of [{}, { localOnlyScopes: false }]) {
      for (const scope of ["footprint:read", "resources:read"]) {
        for (const audience of [`${ORIGIN}/api/v1`, `${ORIGIN}/mcp/private`]) {
          expect(() => issueLocalIntegrationCredential(
            ORIGIN,
            request(audience, { scopes: ["sessions:read", scope] }),
            { directory, nowMs: NOW, ...options },
          )).toThrow(`${scope} is served on the loopback binding only`);
        }
      }
    }
    expect(listLocalIntegrationCredentials({ directory, nowMs: NOW }).credentials).toEqual([]);
  });

  it("issues live:read for the HTTP API, with restrictions, and refuses it for MCP", () => {
    const directory = seeded();
    const api = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/api/v1`, { scopes: ["live:read", "sessions:read"] }),
      { directory, nowMs: NOW },
    );
    expect(api.scopes).toEqual(["sessions:read", "live:read"]);
    expect(() => issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/mcp/private`, { scopes: ["sessions:read", "live:read"] }),
      { directory, nowMs: NOW + 1 },
    )).toThrow("live:read is available to the private HTTP API only");
    // Live sessions belong to projects and to time, so both limits apply to them.
    const [project] = listLocalIntegrationProjects({ directory, nowMs: NOW }).projects;
    const restricted = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/api/v1`, {
        scopes: ["live:read"],
        restrictions: {
          projectRefs: [project!.projectRef],
          dateRange: { from: "2026-08-01", through: "2026-08-09" },
        },
      }),
      { directory, nowMs: NOW + 2 },
    );
    expect(restricted.restrictions).toEqual({
      projectRefs: [project!.projectRef],
      dateRange: { from: "2026-08-01", through: "2026-08-09" },
    });
  });

  it("issues repos:read for the HTTP API and refuses it for MCP", () => {
    const directory = seeded();
    const api = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/api/v1`, { scopes: ["repos:read", "live:read"] }),
      { directory, nowMs: NOW },
    );
    expect(api.scopes).toEqual(["live:read", "repos:read"]);
    expect(() => issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/mcp/private`, { scopes: ["sessions:read", "repos:read"] }),
      { directory, nowMs: NOW + 1 },
    )).toThrow("repos:read is available to the private HTTP API only");
  });

  it("issues footprint:read and resources:read for both the HTTP API and MCP", () => {
    const directory = seeded();
    const api = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/api/v1`, { scopes: ["resources:read", "period:read", "footprint:read"] }),
      { directory, nowMs: NOW, localOnlyScopes: true },
    );
    expect(api.scopes).toEqual(["period:read", "footprint:read", "resources:read"]);
    const mcp = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/mcp/private`, { scopes: ["sessions:read", "resources:read", "footprint:read"] }),
      { directory, nowMs: NOW + 1, localOnlyScopes: true },
    );
    expect(mcp.scopes).toEqual(["sessions:read", "footprint:read", "resources:read"]);
    const inventory = listLocalIntegrationCredentials({ directory, nowMs: NOW + 2 });
    expect(inventory.credentials.map(({ scopes }) => scopes)).toEqual(
      expect.arrayContaining([
        ["period:read", "footprint:read", "resources:read"],
        ["sessions:read", "footprint:read", "resources:read"],
      ]),
    );

    const allowed = authorizeLocalIntegrationCredential(`Bearer ${mcp.secret}`, {
      audience: `${ORIGIN}/mcp/private`,
      scope: "resources:read",
      routeClass: "read",
      directory,
      nowMs: NOW + 3,
    });
    expect(allowed.ok && allowed.principal.scopes).toEqual([
      "sessions:read",
      "footprint:read",
      "resources:read",
    ]);
    const plain = issueLocalIntegrationCredential(
      ORIGIN,
      request(`${ORIGIN}/api/v1`, { scopes: ["period:read"] }),
      { directory, nowMs: NOW + 4 },
    );
    expect(
      authorizeLocalIntegrationCredential(`Bearer ${plain.secret}`, {
        audience: `${ORIGIN}/api/v1`,
        scope: "footprint:read",
        routeClass: "read",
        directory,
        nowMs: NOW + 5,
      }),
    ).toEqual({ ok: false, reason: "scope" });
  });

  it("issues no credential that could queue an action", () => {
    const directory = seeded();
    for (const scopes of [["actions:approve"], ["resources:read", "actions:approve"]]) {
      expect(() => issueLocalIntegrationCredential(
        ORIGIN,
        request(`${ORIGIN}/api/v1`, { scopes }),
        { directory, nowMs: NOW },
      )).toThrow(LocalIntegrationCredentialRequestError);
    }
    expect(() => createLocalIntegrationCredential({
      audience: `${ORIGIN}/api/v1`,
      scopes: ["actions:approve" as never],
      expiresAt: "2026-09-08T12:00:00.000Z",
      directory,
      nowMs: NOW,
    })).toThrow("integration scope invalid");
    expect(listLocalIntegrationCredentials({ directory, nowMs: NOW + 1 }).credentials).toEqual([]);
  });

  it("rejects aliases, foreign audiences, hidden keys, and noncanonical limits", () => {
    const directory = seeded();
    const invalid = [
      request(`${ORIGIN}/api/v1/`),
      request("http://localhost:4318/api/v1"),
      request(`${ORIGIN}/mcp/private?x=1`),
      request(`${ORIGIN}/api/v1`, { extra: true }),
      request(`${ORIGIN}/api/v1`, { rateLimit: { requestsPerMinute: 60, burst: 61 } }),
    ];
    for (const value of invalid) {
      expect(() => issueLocalIntegrationCredential(ORIGIN, value, {
        directory,
        nowMs: NOW,
      })).toThrow(LocalIntegrationCredentialRequestError);
    }
  });
});
