import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACCOUNT_PROFILE_AGENTS,
  ACCOUNT_QUOTA_CAPABILITIES,
  ACCOUNT_REF_PATTERN,
  CAPABILITY_REGISTRY,
  canCountUsageWindow,
  hasProviderUsageRatio,
} from "../src/index.ts";
import {
  AgentQuotaEventSchema,
  SessionStartEventSchema,
} from "../src/event-validation.ts";

const VALID_REF = `acct_${"a1b2c3d4".repeat(4)}`;
const REPO_ID = "f".repeat(64);

test("ACCOUNT_REF_PATTERN admits opaque acct_<32 hex> and rejects emails, paths, and tokens", () => {
  assert.equal(ACCOUNT_REF_PATTERN.test(VALID_REF), true);
  assert.equal(ACCOUNT_REF_PATTERN.test("user@example.com"), false);
  assert.equal(ACCOUNT_REF_PATTERN.test("/Users/alice/.claude"), false);
  assert.equal(ACCOUNT_REF_PATTERN.test("sk-ant-oat01-secret"), false);
  assert.equal(ACCOUNT_REF_PATTERN.test("acct_short"), false);
  assert.equal(ACCOUNT_REF_PATTERN.test(`acct_${"A".repeat(32)}`), false);
});

test("SessionStartEventSchema and AgentQuotaEventSchema accept optional valid accountRef and reject invalid values", () => {
  const start = SessionStartEventSchema.safeParse({
    kind: "session.start",
    eventId: "ev-1",
    sessionId: "ses-1",
    at: "2026-12-19T12:00:00.000Z",
    repoId: REPO_ID,
    repoLabel: "seorak",
    agent: "claude-code",
    agentVersion: "2.0.0",
    capabilities: CAPABILITY_REGISTRY["claude-code"],
    accountRef: VALID_REF,
  });
  assert.equal(start.success, true);

  const badStart = SessionStartEventSchema.safeParse({
    kind: "session.start",
    eventId: "ev-2",
    sessionId: "ses-1",
    at: "2026-12-19T12:00:00.000Z",
    repoId: REPO_ID,
    repoLabel: "seorak",
    agent: "claude-code",
    agentVersion: "2.0.0",
    accountRef: "alice@example.com",
  });
  assert.equal(badStart.success, false);

  const quota = AgentQuotaEventSchema.safeParse({
    kind: "agent.quota",
    eventId: "ev-3",
    sessionId: "acct:probe",
    at: "2026-12-19T12:00:00.000Z",
    tool: "claude-code",
    accountRef: VALID_REF,
    windows: [
      {
        windowMinutes: 300,
        usedPercent: 42,
        resetsAt: "2026-12-19T16:00:00.000Z",
      },
    ],
  });
  assert.equal(quota.success, true);

  const badQuota = AgentQuotaEventSchema.safeParse({
    kind: "agent.quota",
    eventId: "ev-4",
    sessionId: "acct:probe",
    at: "2026-12-19T12:00:00.000Z",
    tool: "claude-code",
    accountRef: "/Users/alice/.claude-2",
    windows: [
      {
        windowMinutes: 300,
        usedPercent: 42,
        resetsAt: "2026-12-19T16:00:00.000Z",
      },
    ],
  });
  assert.equal(badQuota.success, false);
});

test("claude-code supports both count and provider ratio windows while cursor supports neither", () => {
  const claude = CAPABILITY_REGISTRY["claude-code"]!;
  const codex = CAPABILITY_REGISTRY.codex!;
  const cursor = CAPABILITY_REGISTRY.cursor!;

  assert.equal(claude.usageWindow, "both");
  assert.equal(canCountUsageWindow(claude), true);
  assert.equal(hasProviderUsageRatio(claude), true);

  assert.equal(canCountUsageWindow(codex), false);
  assert.equal(hasProviderUsageRatio(codex), true);

  assert.equal(canCountUsageWindow(cursor), false);
  assert.equal(hasProviderUsageRatio(cursor), false);
});

test("ACCOUNT_QUOTA_CAPABILITIES matches CAPABILITY_REGISTRY for every supported profile agent", () => {
  for (const agent of ACCOUNT_PROFILE_AGENTS) {
    const acctCap = ACCOUNT_QUOTA_CAPABILITIES[agent];
    const regCap = CAPABILITY_REGISTRY[agent];
    assert.ok(acctCap, `missing ACCOUNT_QUOTA_CAPABILITIES entry for ${agent}`);
    assert.ok(regCap, `missing CAPABILITY_REGISTRY entry for ${agent}`);
    assert.equal(acctCap.usageWindow, regCap.usageWindow);
    assert.equal(acctCap.hasTokens, regCap.hasTokens);
  }
  assert.equal(ACCOUNT_QUOTA_CAPABILITIES["claude-code"].supportsOptInQuotaPolling, true);
  assert.equal(ACCOUNT_QUOTA_CAPABILITIES.codex.supportsPassiveQuota, true);
  assert.equal(ACCOUNT_QUOTA_CAPABILITIES.codex.supportsOptInQuotaPolling, false);
  assert.equal(ACCOUNT_QUOTA_CAPABILITIES.antigravity.supportsPassiveQuota, false);
  assert.equal(ACCOUNT_QUOTA_CAPABILITIES.cursor.hasTokens, false);
});
