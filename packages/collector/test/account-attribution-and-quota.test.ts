import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_NOTIFICATION_SETTINGS, type SessionEvent, type SettingsDocument } from "@seorak/types";
import {
  classifyDarwinKeychainError,
  formatAccountQuotaDiagnostic,
  parseClaudeOAuthUsageResponse,
  pollConnectedAccountQuotas,
  readAccountQuotaCache,
} from "../src/account-quota-probe.ts";
import { reconcileLocalTailedSessionAccounts } from "../src/accounts-reconcile.ts";
import {
  addOrUpdateAccountProfile,
  resolveHookAccountRef,
} from "../src/accounts-registry.ts";
import {
  buildLocalAccountsSnapshot,
  selectMostHeadroomByAgent,
} from "../src/accounts-snapshot.ts";
import { pollAntigravityOnce } from "../src/antigravity-tailer.ts";
import { appendEvent } from "../src/append.ts";
import { sweepCodexRollouts } from "../src/codex-tailer.ts";
import { toSessionStart } from "../src/hooks.ts";
import { sweepLocalInterventions, listLocalInterventions } from "../src/local-intervention.ts";
import { recordLocalInterventionFire } from "../src/local-intervention-store.ts";
import { createLocalPlaneServer } from "../src/local-plane.ts";
import { queryLocalPrivateUsageLimits } from "../src/local-private-queries.ts";
import { buildLocalSessionPage } from "../src/local-projection.ts";
import {
  appendLocalEvents,
  openLocalHistory,
  readLocalSessionAccountsIn,
  recordLocalSessionAccount,
} from "../src/local-store.ts";
import { resolveEventLogPathContext } from "../src/paths.ts";

const tempDirs: string[] = [];
const prevEnv: Record<string, string | undefined> = {};

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setEnv(key: string, value: string | undefined): void {
  if (!(key in prevEnv)) prevEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete prevEnv[key];
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function walkAllFiles(root: string): string[] {
  const out: string[] = [];
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root)) {
    const full = join(root, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkAllFiles(full));
    else if (st.isFile()) out.push(full);
  }
  return out;
}

describe("per-account attribution, opt-in quota probe, privacy, loopback routes, and alerts", () => {
  it("resolves hook accountRef by argv, env, transcriptPath, and persists to SQLite local_session_account", async () => {
    const stateDir = makeTempDir("seorak-attr-state-");
    const home = makeTempDir("seorak-attr-home-");
    setEnv("SEORAK_DIR", stateDir);

    const dir1 = join(home, ".claude");
    const dir2 = join(home, ".claude-2");
    mkdirSync(join(dir2, "projects", "proj-a"), { recursive: true });
    mkdirSync(dir1, { recursive: true });

    const p1 = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dir1,
      label: "Claude 20x #1",
      installHooks: false,
      directory: stateDir,
      homeDir: home,
    });
    const p2 = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dir2,
      label: "Claude 20x #2",
      installHooks: false,
      directory: stateDir,
      homeDir: home,
    });

    // 1. argv marker wins over env and transcriptPath.
    expect(
      resolveHookAccountRef({
        agent: "claude-code",
        argv: ["node", "hook.mjs", `--seorak-account-ref=${p2.profile.accountRef}`],
        env: { CLAUDE_CONFIG_DIR: dir1 },
        directory: stateDir,
        homeDir: home,
      }),
    ).toBe(p2.profile.accountRef);

    // 2. CLAUDE_CONFIG_DIR matches registered profile.
    expect(
      resolveHookAccountRef({
        agent: "claude-code",
        argv: [],
        env: { CLAUDE_CONFIG_DIR: dir2 },
        directory: stateDir,
        homeDir: home,
      }),
    ).toBe(p2.profile.accountRef);

    // 3. transcriptPath prefix matches profile 2.
    expect(
      resolveHookAccountRef({
        agent: "claude-code",
        argv: [],
        env: {},
        transcriptPath: join(dir2, "projects", "proj-a", "session.jsonl"),
        directory: stateDir,
        homeDir: home,
      }),
    ).toBe(p2.profile.accountRef);

    // 4. toSessionStart attaches accountRef and appendEvent records local_session_account.
    const startEvent = toSessionStart({
      phase: "start",
      agent: "claude-code",
      sessionId: "sess-attr-01",
      cwd: stateDir,
      accountRef: p2.profile.accountRef,
    });
    expect(startEvent?.kind).toBe("session.start");
    if (startEvent?.kind === "session.start") {
      expect(startEvent.accountRef).toBe(p2.profile.accountRef);
    }
    await appendEvent(startEvent!, resolveEventLogPathContext(stateDir));

    const db = openLocalHistory(stateDir);
    try {
      const map = readLocalSessionAccountsIn(db, ["sess-attr-01"]);
      expect(map.get("sess-attr-01")).toBe(p2.profile.accountRef);
    } finally {
      db.close();
    }
  });

  it("attributes multi-root Codex rollouts to their registered accountRefs", async () => {
    const stateDir = makeTempDir("seorak-codex-multi-state-");
    const home = makeTempDir("seorak-codex-multi-home-");
    const workRepo = makeTempDir("seorak-codex-workrepo-");
    setEnv("SEORAK_DIR", stateDir);

    const codex1 = join(home, ".codex");
    const codex2 = join(home, ".codex-work");
    const sessions1 = join(codex1, "sessions", "2026", "12", "19");
    const sessions2 = join(codex2, "sessions", "2026", "12", "19");
    mkdirSync(sessions1, { recursive: true });
    mkdirSync(sessions2, { recursive: true });
    setEnv("SEORAK_CODEX_DIR", join(codex1, "sessions"));

    const p1 = addOrUpdateAccountProfile({
      agent: "codex",
      configDir: codex1,
      label: "Codex Personal",
      installHooks: false,
      directory: stateDir,
      homeDir: home,
    });
    const p2 = addOrUpdateAccountProfile({
      agent: "codex",
      configDir: codex2,
      label: "Codex Work",
      installHooks: false,
      directory: stateDir,
      homeDir: home,
    });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const reset5hSec = Math.floor((nowMs + 3 * 60 * 60_000) / 1000);
    const reset7dSec = Math.floor((nowMs + 4 * 24 * 60 * 60_000) / 1000);

    const writeRollout = (dir: string, id: string, used5h: number, used7d: number) => {
      const rows = [
        {
          timestamp: nowIso,
          type: "session_meta",
          payload: { id, timestamp: nowIso, cwd: workRepo, cli_version: "0.118.0" },
        },
        {
          timestamp: nowIso,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: null,
            rate_limits: {
              primary: { used_percent: used5h, window_minutes: 300, resets_at: reset5hSec },
              secondary: { used_percent: used7d, window_minutes: 10080, resets_at: reset7dSec },
            },
          },
        },
      ];
      writeFileSync(
        join(dir, `rollout-2026-12-19-${id}.jsonl`),
        rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      );
    };

    writeRollout(sessions1, "codex-sess-p1", 18, 22);
    writeRollout(sessions2, "codex-sess-p2", 74, 51);

    const emitted = await sweepCodexRollouts(nowIso);
    expect(emitted).toBeGreaterThanOrEqual(4);

    const snapshot = buildLocalAccountsSnapshot({
      directory: stateDir,
      homeDir: home,
      now: new Date(nowMs + 1_000),
    });
    const acct1 = snapshot.accounts.find((a) => a.accountRef === p1.profile.accountRef);
    const acct2 = snapshot.accounts.find((a) => a.accountRef === p2.profile.accountRef);
    expect(acct1?.windows.rolling5h?.usedPercent).toBe(18);
    expect(acct1?.windows.weekly?.usedPercent).toBe(22);
    expect(acct2?.windows.rolling5h?.usedPercent).toBe(74);
    expect(acct2?.windows.weekly?.usedPercent).toBe(51);
    expect(snapshot.mostHeadroom?.accountRef).toBe(p1.profile.accountRef);
  });

  it("enforces opt-in polling, cache/backoff, 401 reauth, and strict zero-credential-leak privacy", async () => {
    const stateDir = makeTempDir("seorak-probe-state-");
    const home = makeTempDir("seorak-probe-home-");
    setEnv("SEORAK_DIR", stateDir);

    const CANARY_ACCESS = "sk-ant-oat01-CANARY-ACCESS-TOKEN-999";
    const CANARY_REFRESH = "sk-ant-ort01-CANARY-REFRESH-TOKEN-888";
    const CANARY_EMAIL = "alice.canary.secret@example.com";
    const CANARY_API_KEY = "sk-ant-api03-CANARY-APIKEY-777";

    const dir1 = join(home, ".claude");
    const dir2 = join(home, ".claude-2");
    const dir3 = join(home, ".claude-3");
    for (const d of [dir1, dir2, dir3]) mkdirSync(d, { recursive: true });

    // Place realistic credentials file on disk (must NEVER leak anywhere under stateDir).
    writeFileSync(
      join(dir1, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: CANARY_ACCESS,
          refreshToken: CANARY_REFRESH,
          email: CANARY_EMAIL,
          apiKey: CANARY_API_KEY,
        },
      }),
    );

    const p1 = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dir1,
      label: "Claude 20x #1",
      quotaPollingEnabled: true,
      installHooks: false,
      directory: stateDir,
      homeDir: home,
    });
    const p2 = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dir2,
      label: "Claude 20x #2",
      quotaPollingEnabled: false, // opt-in OFF
      installHooks: false,
      directory: stateDir,
      homeDir: home,
    });
    const p3 = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dir3,
      label: "Claude 20x #3",
      quotaPollingEnabled: true,
      installHooks: false,
      directory: stateDir,
      homeDir: home,
    });

    const baseNow = Date.parse("2026-12-19T12:00:00.000Z");
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      fetchCalls += 1;
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === `Bearer ${CANARY_ACCESS}`) {
        return new Response(
          JSON.stringify({
            five_hour: { utilization: 88.4, resets_at: "2026-12-19T15:00:00.000Z" },
            seven_day: { utilization: 42.0, resets_at: "2026-12-24T00:00:00.000Z" },
            account_email: CANARY_EMAIL, // extra provider field must be discarded
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ error: `unauthorized for ${CANARY_EMAIL}` }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    };

    const outcomes1 = await pollConnectedAccountQuotas({
      directory: stateDir,
      homeDir: home,
      nowMs: baseNow,
      staggerMs: 0,
      readAccessToken: (profile) =>
        profile.accountRef === p1.profile.accountRef
          ? { kind: "token", accessToken: CANARY_ACCESS }
          : { kind: "token", accessToken: "expired-token-p3" },
      fetchImpl: mockFetch,
    });

    // p1 ok (2 windows), p2 disabled (never fetched), p3 reauth-required (401).
    expect(fetchCalls).toBe(2);
    expect(outcomes1.find((o) => o.accountRef === p1.profile.accountRef)?.status).toBe("ok");
    expect(outcomes1.find((o) => o.accountRef === p2.profile.accountRef)?.skippedReason).toBe("disabled");
    expect(outcomes1.find((o) => o.accountRef === p3.profile.accountRef)?.status).toBe("reauth-required");

    // 1 minute later: manual refresh respects the 2m floor -> zero fetches.
    const outcomesFloor = await pollConnectedAccountQuotas({
      directory: stateDir,
      homeDir: home,
      nowMs: baseNow + 60_000,
      manual: true,
      staggerMs: 0,
      readAccessToken: () => ({ kind: "token", accessToken: CANARY_ACCESS }),
      fetchImpl: mockFetch,
    });
    expect(fetchCalls).toBe(2);
    expect(
      outcomesFloor.find((o) => o.accountRef === p1.profile.accountRef)?.skippedReason,
    ).toBe("manual-floor");

    // 20 minutes later: 429 with Retry-After: 600 sets rate-limited backoff respected even on manual refresh.
    const outcomes429 = await pollConnectedAccountQuotas({
      directory: stateDir,
      homeDir: home,
      nowMs: baseNow + 20 * 60_000,
      staggerMs: 0,
      accountRef: p1.profile.accountRef,
      readAccessToken: () => ({ kind: "token", accessToken: CANARY_ACCESS }),
      fetchImpl: async () =>
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "600" },
        }),
    });
    expect(outcomes429[0]?.status).toBe("rate-limited");

    let calledDuringBackoff = false;
    const outcomesBlocked = await pollConnectedAccountQuotas({
      directory: stateDir,
      homeDir: home,
      nowMs: baseNow + 23 * 60_000, // 3m into 10m Retry-After window
      manual: true,
      staggerMs: 0,
      accountRef: p1.profile.accountRef,
      readAccessToken: () => ({ kind: "token", accessToken: CANARY_ACCESS }),
      fetchImpl: async () => {
        calledDuringBackoff = true;
        return new Response("{}", { status: 200 });
      },
    });
    expect(calledDuringBackoff).toBe(false);
    expect(outcomesBlocked[0]?.skippedReason).toBe("backoff");

    // Verify /api/v1/usage-limits returns opaque accountRef ONLY (never label or configDir).
    const privateLimits = queryLocalPrivateUsageLimits(
      {
        credentialId: "cred_test",
        audience: "http://127.0.0.1:4317/api/v1",
        authorizedAt: new Date(baseNow).toISOString(),
        expiresAt: new Date(baseNow + 24 * 60 * 60_000).toISOString(),
        scopes: ["limits:read"],
        restrictions: { repoId: null, dataNotBefore: null, dataNotAfter: null },
      },
      { directory: stateDir, now: new Date(baseNow + 2 * 60_000) },
    );
    expect(privateLimits.readings).toHaveLength(2);
    expect(privateLimits.readings[0]?.account).toEqual({
      state: "identified",
      ref: p1.profile.accountRef,
    });
    const privateJson = JSON.stringify(privateLimits);
    expect(privateJson).not.toContain("Claude 20x #1");
    expect(privateJson).not.toContain(dir1);

    // STRICT PRIVACY AUDIT: scan EVERY file under stateDir + snapshot + private API.
    const snapshot = buildLocalAccountsSnapshot({
      directory: stateDir,
      homeDir: home,
      now: new Date(baseNow + 2 * 60_000),
    });
    const canaries = [CANARY_ACCESS, CANARY_REFRESH, CANARY_EMAIL, CANARY_API_KEY];
    const serializedOutputs = [JSON.stringify(snapshot), privateJson];
    for (const canary of canaries) {
      for (const blob of serializedOutputs) {
        expect(blob).not.toContain(canary);
      }
    }
    for (const filePath of walkAllFiles(stateDir)) {
      const raw = readFileSync(filePath).toString("latin1");
      for (const canary of canaries) {
        expect(raw, `${filePath} leaked ${canary}`).not.toContain(canary);
      }
    }

    // Opt-in local account quota alerts: OFF by default, then fires high (85%) and reset!
    const defaultSettings = {
      notifications: DEFAULT_NOTIFICATION_SETTINGS,
    } as SettingsDocument;
    expect(
      sweepLocalInterventions(defaultSettings, {
        directory: stateDir,
        nowMs: baseNow + 2 * 60_000,
      }),
    ).toHaveLength(0);

    const enabledSettings = {
      notifications: {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        signals: {
          ...DEFAULT_NOTIFICATION_SETTINGS.signals,
          account_quota_high: { enabled: true },
          account_quota_reset: { enabled: true },
        },
      },
    } as SettingsDocument;
    const highFires = sweepLocalInterventions(enabledSettings, {
      directory: stateDir,
      nowMs: baseNow + 2 * 60_000,
    });
    expect(highFires).toHaveLength(1);
    expect(highFires[0]?.kind).toBe("account_quota_high");
    expect(highFires[0]?.project).toBe("Claude 20x #1");
    expect(highFires[0]?.body).toContain("88%");

    // Re-running before reset dedupes cleanly.
    expect(
      sweepLocalInterventions(enabledSettings, {
        directory: stateDir,
        nowMs: baseNow + 4 * 60_000,
      }),
    ).toHaveLength(0);

    // After the 5h window resets (past 15:00Z), account_quota_reset fires once!
    const afterResetMs = Date.parse("2026-12-19T15:05:00.000Z");
    const resetFires = sweepLocalInterventions(enabledSettings, {
      directory: stateDir,
      nowMs: afterResetMs,
    });
    expect(resetFires).toHaveLength(1);
    expect(resetFires[0]?.kind).toBe("account_quota_reset");
    expect(resetFires[0]?.project).toBe("Claude 20x #1");

    const history = listLocalInterventions({ directory: stateDir, nowMs: afterResetMs });
    expect(history.map((h) => h.kind)).toContain("account_quota_high");
    expect(history.map((h) => h.kind)).toContain("account_quota_reset");

    // The same reset is told once, also after the ledger's rolling day has passed
    // and while the warning is still on record.
    for (const hours of [1, 23, 24, 25, 48, 72, 96, 120, 144, 168]) {
      expect(
        sweepLocalInterventions(enabledSettings, {
          directory: stateDir,
          nowMs: afterResetMs + hours * 60 * 60_000,
        }),
        `${hours} hours after the reset`,
      ).toEqual([]);
    }
  });

  it("serves /accounts* on loopback with Origin + CSRF guards and refuses unguarded writes", async () => {
    const stateDir = makeTempDir("seorak-http-acct-state-");
    const home = makeTempDir("seorak-http-acct-home-");
    const claudeDir = join(home, ".claude-http-test");
    mkdirSync(claudeDir, { recursive: true });
    setEnv("SEORAK_DIR", stateDir);

    const server = createLocalPlaneServer({ directory: stateDir });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected numeric port");
    const origin = `http://127.0.0.1:${addr.port}`;
    try {
      // Fetch minted loopback CSRF token from GET /auth/check.
      const authRes = await fetch(`${origin}/auth/check`);
      expect(authRes.status).toBe(200);
      const { csrfToken } = (await authRes.json()) as { csrfToken: string };
      expect(csrfToken.length).toBeGreaterThanOrEqual(32);

      // GET /accounts starts empty.
      const get0 = await fetch(`${origin}/accounts`);
      expect(get0.status).toBe(200);
      const snap0 = (await get0.json()) as { accounts: unknown[] };
      expect(snap0.accounts).toEqual([]);

      // POST /accounts without Origin or CSRF is refused with 403.
      const refusedNoOrigin = await fetch(`${origin}/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: "claude-code", configDir: claudeDir }),
      });
      expect(refusedNoOrigin.status).toBe(403);

      const refusedBadCsrf = await fetch(`${origin}/accounts`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-seorak-csrf": "wrong-token",
        },
        body: JSON.stringify({ agent: "claude-code", configDir: claudeDir }),
      });
      expect(refusedBadCsrf.status).toBe(403);

      // Valid POST /accounts connects profile & binds hooks.
      const createdRes = await fetch(`${origin}/accounts`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-seorak-csrf": csrfToken,
        },
        body: JSON.stringify({
          agent: "claude-code",
          configDir: claudeDir,
          label: "Claude HTTP #1",
        }),
      });
      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json()) as {
        account: { accountRef: string; label: string };
        snapshot: { accounts: Array<{ label: string }> };
      };
      expect(created.account.label).toBe("Claude HTTP #1");
      expect(created.snapshot.accounts).toHaveLength(1);

      // PATCH /accounts/:ref renames and enables polling.
      const patchedRes = await fetch(`${origin}/accounts/${created.account.accountRef}`, {
        method: "PATCH",
        headers: {
          origin,
          "content-type": "application/json",
          "x-seorak-csrf": csrfToken,
        },
        body: JSON.stringify({
          label: "Claude HTTP Renamed",
          quotaPollingEnabled: true,
        }),
      });
      expect(patchedRes.status).toBe(200);
      const patched = (await patchedRes.json()) as {
        account: { label: string; quotaPollingEnabled: boolean };
      };
      expect(patched.account.label).toBe("Claude HTTP Renamed");
      expect(patched.account.quotaPollingEnabled).toBe(true);

      // DELETE /accounts/:ref disconnects cleanly.
      const delRes = await fetch(
        `${origin}/accounts/${created.account.accountRef}?stripHooks=1`,
        {
          method: "DELETE",
          headers: { origin, "x-seorak-csrf": csrfToken },
        },
      );
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as { snapshot: { accounts: unknown[] } };
      expect(delBody.snapshot.accounts).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("attributes Antigravity multi-profile transcripts to accountRef and filters /sessions by accountRef", async () => {
    const home = makeTempDir("seorak-agy-home-");
    const seorakDir = makeTempDir("seorak-agy-state-");
    setEnv("SEORAK_DIR", seorakDir);

    const agyOneDir = join(home, ".gemini", "antigravity");
    const agyTwoDir = join(home, ".gemini", "antigravity-work");
    const logOne = join(
      agyOneDir,
      "brain",
      "conv-agy-1",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const logTwo = join(
      agyTwoDir,
      "brain",
      "conv-agy-2",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    mkdirSync(join(agyOneDir, "brain", "conv-agy-1", ".system_generated", "logs"), {
      recursive: true,
    });
    mkdirSync(join(agyTwoDir, "brain", "conv-agy-2", ".system_generated", "logs"), {
      recursive: true,
    });

    const p1 = addOrUpdateAccountProfile({
      agent: "antigravity",
      configDir: agyOneDir,
      label: "Antigravity Personal",
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });
    const p2 = addOrUpdateAccountProfile({
      agent: "antigravity",
      configDir: agyTwoDir,
      label: "Antigravity Work",
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });

    const line = (at: string) =>
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        timestamp: at,
        model: "gemini-2.5-pro",
        input_tokens: 400,
        output_tokens: 120,
        cache_read_tokens: 50,
        tool_calls: [],
      })}\n`;
    writeFileSync(logOne, line("2026-12-19T12:00:00.000Z"));
    writeFileSync(logTwo, line("2026-12-19T12:05:00.000Z"));

    const emitted = await pollAntigravityOnce({
      antigravityDirs: [agyOneDir, agyTwoDir],
      collectorDirectory: seorakDir,
      nowIso: "2026-12-19T12:06:00.000Z",
      activatedAt: "2026-12-19T00:00:00.000Z",
    });
    expect(emitted).toBeGreaterThanOrEqual(2);

    const db = openLocalHistory(seorakDir);
    try {
      const mapping = readLocalSessionAccountsIn(db, ["conv-agy-1", "conv-agy-2"]);
      expect(mapping.get("conv-agy-1")).toBe(p1.profile.accountRef);
      expect(mapping.get("conv-agy-2")).toBe(p2.profile.accountRef);
    } finally {
      db.close();
    }

    const filtered = buildLocalSessionPage({
      directory: seorakDir,
      accountRef: p2.profile.accountRef,
      nowMs: Date.parse("2026-12-19T12:06:00.000Z"),
    });
    expect(filtered.sessions.map((s) => s.sessionId)).toEqual(["conv-agy-2"]);
    expect(filtered.sessions[0]?.accountRef).toBe(p2.profile.accountRef);
  });

  it("computes local monthly plan efficiency, weekly peak, cap hits, and passive mid-task switch tax", async () => {
    const home = makeTempDir("seorak-roi-home-");
    const seorakDir = makeTempDir("seorak-roi-state-");
    setEnv("SEORAK_DIR", seorakDir);

    const dir1 = join(home, ".claude");
    const dir2 = join(home, ".claude-2");
    mkdirSync(dir1, { recursive: true });
    mkdirSync(dir2, { recursive: true });

    const a1 = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dir1,
      label: "Claude 20x #1",
      monthlyCostUsd: 200,
      quotaPollingEnabled: true,
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });
    const a2 = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dir2,
      label: "Claude 20x #2",
      monthlyCostUsd: 200,
      quotaPollingEnabled: true,
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });

    const paths = resolveEventLogPathContext(seorakDir);
    const repoId = "a".repeat(64);
    const nowMs = Date.parse("2026-12-19T15:00:00.000Z");

    // Account #1 runs in repoId, hits 97% on 5h window (counted as 1 cap hit even with 2 polls).
    await appendEvent(
      {
        kind: "session.start",
        eventId: "s-roi-1-start",
        sessionId: "s-roi-1",
        at: "2026-12-19T14:00:00.000Z",
        repoId,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "2.1.0",
        accountRef: a1.profile.accountRef,
      },
      paths,
    );
    await appendEvent(
      {
        kind: "agent.quota",
        eventId: "q-roi-1a",
        sessionId: `acct:${a1.profile.accountRef}`,
        at: "2026-12-19T14:10:00.000Z",
        tool: "claude-code",
        accountRef: a1.profile.accountRef,
        windows: [
          { windowMinutes: 300, usedPercent: 97, resetsAt: "2026-12-19T17:00:00.000Z" },
          { windowMinutes: 10080, usedPercent: 84, resetsAt: "2026-12-23T12:00:00.000Z" },
        ],
      },
      paths,
    );
    await appendEvent(
      {
        kind: "agent.quota",
        eventId: "q-roi-1b",
        sessionId: `acct:${a1.profile.accountRef}`,
        at: "2026-12-19T14:12:00.000Z",
        tool: "claude-code",
        accountRef: a1.profile.accountRef,
        windows: [
          { windowMinutes: 300, usedPercent: 98, resetsAt: "2026-12-19T17:00:00.000Z" },
        ],
      },
      paths,
    );
    // Developer opens Account #2 in the SAME repo 5m later while Account #1 is at 98% -> 1 mid-task switch.
    await appendEvent(
      {
        kind: "session.start",
        eventId: "s-roi-2-start",
        sessionId: "s-roi-2",
        at: "2026-12-19T14:15:00.000Z",
        repoId,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "2.1.0",
        accountRef: a2.profile.accountRef,
      },
      paths,
    );
    // Account #2 has plenty of headroom (weekly peak 18% -> underutilized < 30%).
    await appendEvent(
      {
        kind: "agent.quota",
        eventId: "q-roi-2a",
        sessionId: `acct:${a2.profile.accountRef}`,
        at: "2026-12-19T14:16:00.000Z",
        tool: "claude-code",
        accountRef: a2.profile.accountRef,
        windows: [
          { windowMinutes: 300, usedPercent: 12, resetsAt: "2026-12-19T19:00:00.000Z" },
          { windowMinutes: 10080, usedPercent: 18, resetsAt: "2026-12-24T12:00:00.000Z" },
        ],
      },
      paths,
    );
    // Switching back from Account #2 (only 12% used) to Account #1 is NOT a limit-driven switch.
    await appendEvent(
      {
        kind: "session.start",
        eventId: "s-roi-3-start",
        sessionId: "s-roi-3",
        at: "2026-12-19T14:20:00.000Z",
        repoId,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "2.1.0",
        accountRef: a1.profile.accountRef,
      },
      paths,
    );

    const snapshot = buildLocalAccountsSnapshot({
      directory: seorakDir,
      homeDir: home,
      now: new Date(nowMs),
    });
    const acct1 = snapshot.accounts.find((a) => a.accountRef === a1.profile.accountRef);
    const acct2 = snapshot.accounts.find((a) => a.accountRef === a2.profile.accountRef);
    expect(acct1?.monthlyCostUsd).toBe(200);
    expect(acct1?.weeklyPeakUsedPercent).toBe(84);
    expect(acct1?.capHitCount7d).toBe(1);
    expect(acct2?.monthlyCostUsd).toBe(200);
    expect(acct2?.weeklyPeakUsedPercent).toBe(18);
    expect(acct2?.capHitCount7d).toBe(0);
    expect(snapshot.efficiency7d).toEqual({
      totalMonthlyPlanUsd: 400,
      pricedProfileCount: 2,
      underutilizedProfileCount: 1,
      capHitCount7d: 1,
      midTaskSwitchCount7d: 1,
    });
  });

  it("distinguishes macOS Keychain access denied, unauthenticated profile, expired token, and polling disabled without leaking secrets", async () => {
    const home = makeTempDir("seorak-diag-home-");
    const seorakDir = makeTempDir("seorak-diag-state-");
    setEnv("SEORAK_DIR", seorakDir);

    // Keychain error classification.
    expect(classifyDarwinKeychainError({ status: 44, stderr: "could not be found in the keychain" })).toBe(
      "not-found",
    );
    expect(classifyDarwinKeychainError({ status: 36, stderr: "User interaction is not allowed" })).toBe(
      "denied",
    );
    expect(classifyDarwinKeychainError({ status: 128 })).toBe("denied");
    expect(classifyDarwinKeychainError({ code: "ETIMEDOUT" })).toBe("denied");

    const dDenied = join(home, ".claude");
    const dMissing = join(home, ".claude-acct2");
    const dExpired = join(home, ".claude-acct3");
    const dOff = join(home, ".claude-acct4");
    for (const d of [dDenied, dMissing, dExpired, dOff]) mkdirSync(d, { recursive: true });

    const pDenied = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dDenied,
      label: "Claude Denied",
      quotaPollingEnabled: true,
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });
    const pMissing = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dMissing,
      label: "Claude Missing",
      quotaPollingEnabled: true,
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });
    const pExpired = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dExpired,
      label: "Claude Expired",
      quotaPollingEnabled: true,
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });
    const pOff = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: dOff,
      label: "Claude Off",
      quotaPollingEnabled: false,
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });

    const nowMs = Date.parse("2026-12-19T16:00:00.000Z");
    const outcomes = await pollConnectedAccountQuotas({
      directory: seorakDir,
      homeDir: home,
      nowMs,
      manual: true,
      readAccessToken: (profile) => {
        if (profile.accountRef === pDenied.profile.accountRef) return { kind: "keychain-denied" };
        if (profile.accountRef === pMissing.profile.accountRef) return { kind: "missing" };
        if (profile.accountRef === pExpired.profile.accountRef) return { kind: "reauth-required" };
        return { kind: "token", accessToken: "sk-ant-oat01-NEVER-PERSIST" };
      },
      fetchImpl: async () => {
        throw new Error("should not call network when no valid token");
      },
    });
    expect(outcomes).toHaveLength(4);

    const snapshot = buildLocalAccountsSnapshot({
      directory: seorakDir,
      homeDir: home,
      now: new Date(nowMs),
    });
    const byRef = new Map(snapshot.accounts.map((a) => [a.accountRef, a]));
    expect(byRef.get(pDenied.profile.accountRef)?.quotaPollError).toBe("keychain_denied");
    expect(byRef.get(pDenied.profile.accountRef)?.quotaPollDiagnostic).toMatch(/Keychain/i);
    expect(byRef.get(pMissing.profile.accountRef)?.quotaPollError).toBe("no_credentials");
    expect(byRef.get(pMissing.profile.accountRef)?.quotaPollDiagnostic).toMatch(/No CLI login/i);
    expect(byRef.get(pExpired.profile.accountRef)?.quotaPollError).toBe("token_expired");
    expect(byRef.get(pExpired.profile.accountRef)?.quotaPollDiagnostic).toMatch(/OAuth token expired/i);
    expect(byRef.get(pOff.profile.accountRef)?.quotaPollStatus).toBe("disabled");
    expect(byRef.get(pOff.profile.accountRef)?.quotaPollDiagnostic).toMatch(/polling is off/i);

    // Strict privacy check: zero credential strings on disk or snapshot.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("sk-ant-oat01-NEVER-PERSIST");
    expect(formatAccountQuotaDiagnostic({
      agent: "codex",
      quotaPollingEnabled: false,
      quotaPollStatus: "unavailable",
      quotaPollError: null,
      launchCommand: "codex",
    })).toBeNull();
  });

  it("asks for the quota of an account every 5 minutes also while its only session waits for the developer", async () => {
    const directory = makeTempDir("seorak-probe-waiting-");
    const homeDir = makeTempDir("seorak-probe-waiting-home-");
    setEnv("SEORAK_DIR", directory);
    const configDir = join(homeDir, ".claude");
    mkdirSync(configDir);
    const { accountRef } = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir,
      label: "waiting",
      quotaPollingEnabled: true,
      installHooks: false,
      directory,
      homeDir,
    }).profile;
    const nowMs = Date.parse("2026-08-10T12:00:00.000Z");
    const at = new Date(nowMs).toISOString();
    const call = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, errored: false };
    appendLocalEvents(
      [
        { kind: "session.start", eventId: "w-1", sessionId: "waits", at, repoId: "a".repeat(64), repoLabel: "api", agent: "claude-code", agentVersion: "1.0.0" },
        { kind: "tool.call", eventId: "w-2", sessionId: "waits", at, toolName: "Bash", ...call },
        { kind: "session.notification", eventId: "w-3", sessionId: "waits", at, notificationType: "permission_prompt" },
      ] as SessionEvent[],
      directory,
    );
    recordLocalSessionAccount("waits", accountRef, directory);
    const polled = async (minutes: number) =>
      (
        await pollConnectedAccountQuotas({
          directory,
          homeDir,
          nowMs: nowMs + minutes * 60_000,
          staggerMs: 0,
          readAccessToken: () => ({ kind: "token", accessToken: "t" }),
          fetchImpl: async () =>
            Response.json({ five_hour: { utilization: 10, resets_at: "2026-08-10T16:00:00Z" } }),
        })
      )[0]?.polled;
    expect([await polled(1), await polled(4), await polled(7)]).toEqual([true, false, true]);
  });

  it("gives the event loop back before it reads each profile's token", async () => {
    const home = makeTempDir("seorak-quota-turn-home-");
    const seorakDir = makeTempDir("seorak-quota-turn-state-");
    setEnv("SEORAK_DIR", seorakDir);
    for (const name of [".claude", ".claude-acct2", ".claude-acct3"]) {
      mkdirSync(join(home, name), { recursive: true });
      addOrUpdateAccountProfile({
        agent: "claude-code",
        configDir: join(home, name),
        label: name,
        quotaPollingEnabled: true,
        installHooks: false,
        directory: seorakDir,
        homeDir: home,
      });
    }
    const happened: string[] = [];
    await pollConnectedAccountQuotas({
      directory: seorakDir,
      homeDir: home,
      nowMs: Date.parse("2026-12-19T16:00:00.000Z"),
      manual: true,
      readAccessToken: () => {
        happened.push("read");
        setImmediate(() => happened.push("others"));
        return { kind: "missing" };
      },
    });
    expect(happened.slice(0, 5)).toEqual(["read", "others", "read", "others", "read"]);
  });

  it("reads no token twice when a refresh from the page meets a poll, and keeps what both learned", async () => {
    const home = makeTempDir("seorak-quota-meet-home-");
    const seorakDir = makeTempDir("seorak-quota-meet-state-");
    setEnv("SEORAK_DIR", seorakDir);
    const [, , last] = [".claude", ".claude-acct2", ".claude-acct3"].map((name) => {
      mkdirSync(join(home, name), { recursive: true });
      return addOrUpdateAccountProfile({
        agent: "claude-code",
        configDir: join(home, name),
        label: name,
        quotaPollingEnabled: true,
        installHooks: false,
        directory: seorakDir,
        homeDir: home,
      });
    });
    const read: string[] = [];
    const poll = (at: string, more: object = {}): Promise<unknown> =>
      pollConnectedAccountQuotas({
        directory: seorakDir,
        homeDir: home,
        nowMs: Date.parse(at),
        readAccessToken: (profile) => {
          read.push(profile.label);
          if (read.length === 1) {
            refresh = poll("2026-12-19T16:00:01.000Z", { manual: true, accountRef: last!.profile.accountRef });
          }
          return { kind: "missing" };
        },
        ...more,
      });
    let refresh: Promise<unknown> | undefined;
    await poll("2026-12-19T16:00:00.000Z");
    await refresh;
    expect(read.sort()).toEqual([".claude", ".claude-acct2", ".claude-acct3"]);
    const cache = readAccountQuotaCache(seorakDir);
    expect(Object.keys(cache)).toHaveLength(3);
    expect(cache[last!.profile.accountRef]!.lastPolledAt).toBe("2026-12-19T16:00:01.000Z");
  });

  it("lets a refresh of an account that a poll is asking about wait for that answer", async () => {
    const home = makeTempDir("seorak-quota-same-home-");
    const seorakDir = makeTempDir("seorak-quota-same-state-");
    setEnv("SEORAK_DIR", seorakDir);
    mkdirSync(join(home, ".claude"));
    addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: join(home, ".claude"),
      label: "Claude",
      quotaPollingEnabled: true,
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });
    let reads = 0;
    const poll = (at: string, answer: () => Promise<Response>, manual: boolean) =>
      pollConnectedAccountQuotas({
        directory: seorakDir,
        homeDir: home,
        nowMs: Date.parse(at),
        manual,
        readAccessToken: () => {
          reads += 1;
          return { kind: "token", accessToken: "t" };
        },
        fetchImpl: answer as typeof fetch,
      });
    let answerDaemon!: (response: Response) => void;
    let page: ReturnType<typeof poll> | undefined;
    const daemon = poll("2026-12-19T16:00:00.000Z", () => {
      page = poll("2026-12-19T16:00:01.000Z", async () => Response.json({}), true);
      return new Promise((resolve) => { answerDaemon = resolve; });
    }, false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    answerDaemon(new Response("", { status: 401 }));
    expect(await daemon).toMatchObject([{ status: "reauth-required", polled: true }]);
    expect(await page).toMatchObject([
      { status: "reauth-required", polled: false, skippedReason: "manual-floor" },
    ]);
    expect(reads).toBe(1);
  });

  it("ends with the question it waits for when it is stopped, and counts that as no failure", async () => {
    const home = makeTempDir("seorak-quota-stop-home-");
    const seorakDir = makeTempDir("seorak-quota-stop-state-");
    setEnv("SEORAK_DIR", seorakDir);
    for (const name of [".claude", ".claude-acct2"]) {
      mkdirSync(join(home, name), { recursive: true });
      addOrUpdateAccountProfile({
        agent: "claude-code",
        configDir: join(home, name),
        label: name,
        quotaPollingEnabled: true,
        installHooks: false,
        directory: seorakDir,
        homeDir: home,
      });
    }
    const stopWhile = async (answer: (asked: number) => Response | null, staggerMs: number) => {
      const stop = new AbortController();
      let asked = 0;
      await pollConnectedAccountQuotas({
        directory: seorakDir,
        homeDir: home,
        nowMs: Date.parse("2026-12-19T16:00:00.000Z"),
        manual: true,
        staggerMs,
        signal: stop.signal,
        readAccessToken: () => ({ kind: "token", accessToken: "t" }),
        fetchImpl: (async (_url: string, init: RequestInit) => {
          asked += 1;
          setTimeout(() => stop.abort(), 50);
          return (
            answer(asked) ??
            (await new Promise((_, reject) => {
              init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
            }))
          );
        }) as typeof fetch,
      });
      return { asked, kept: Object.values(readAccountQuotaCache(seorakDir)).map((entry) => entry.lastStatus) };
    };

    expect(await stopWhile(() => null, 0)).toEqual({ asked: 1, kept: [] });
    // Stopped while it waits before the second profile: what the first one answered is kept.
    expect(await stopWhile(() => new Response("", { status: 401 }), 60_000)).toEqual({
      asked: 1,
      kept: ["reauth-required"],
    });
  });

  it("computes per-agent headroom without blending providers and enriches high/reset alerts with same-agent sibling headroom", async () => {
    const home = makeTempDir("seorak-headroom-home-");
    const seorakDir = makeTempDir("seorak-headroom-state-");
    setEnv("SEORAK_DIR", seorakDir);

    const claude1Dir = join(home, ".claude");
    const claude2Dir = join(home, ".claude-acct2");
    const codexDir = join(home, ".codex");
    for (const d of [claude1Dir, claude2Dir, codexDir]) mkdirSync(d, { recursive: true });

    const c1 = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: claude1Dir,
      label: "Claude Code Default",
      quotaPollingEnabled: true,
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });
    const c2 = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: claude2Dir,
      label: "Claude Code #2",
      quotaPollingEnabled: true,
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });
    const cx = addOrUpdateAccountProfile({
      agent: "codex",
      configDir: codexDir,
      label: "Codex Default",
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });

    const paths = resolveEventLogPathContext(seorakDir);
    const nowMs = Date.parse("2026-12-19T18:00:00.000Z");

    // Claude #1 is at 91% used (9% left), Claude #2 is at 24% used (76% left), Codex is at 5% used (95% left).
    await appendEvent(
      {
        kind: "agent.quota",
        eventId: "q-multi-c1",
        sessionId: `acct:${c1.profile.accountRef}`,
        at: "2026-12-19T17:58:00.000Z",
        tool: "claude-code",
        accountRef: c1.profile.accountRef,
        windows: [{ windowMinutes: 300, usedPercent: 91, resetsAt: "2026-12-19T20:00:00.000Z" }],
      },
      paths,
    );
    await appendEvent(
      {
        kind: "agent.quota",
        eventId: "q-multi-c2",
        sessionId: `acct:${c2.profile.accountRef}`,
        at: "2026-12-19T17:58:30.000Z",
        tool: "claude-code",
        accountRef: c2.profile.accountRef,
        windows: [{ windowMinutes: 300, usedPercent: 24, resetsAt: "2026-12-19T21:00:00.000Z" }],
      },
      paths,
    );
    await appendEvent(
      {
        kind: "agent.quota",
        eventId: "q-multi-cx",
        sessionId: `acct:${cx.profile.accountRef}`,
        at: "2026-12-19T17:59:00.000Z",
        tool: "codex",
        accountRef: cx.profile.accountRef,
        windows: [{ windowMinutes: 300, usedPercent: 5, resetsAt: "2026-12-19T22:00:00.000Z" }],
      },
      paths,
    );

    const snapshot = buildLocalAccountsSnapshot({
      directory: seorakDir,
      homeDir: home,
      now: new Date(nowMs),
    });
    const byAgent = selectMostHeadroomByAgent(snapshot.accounts);
    expect(byAgent).toHaveLength(2);
    expect(snapshot.mostHeadroomByAgent).toEqual(byAgent);
    const claudeHint = byAgent.find((h) => h.agent === "claude-code");
    const codexHint = byAgent.find((h) => h.agent === "codex");
    expect(claudeHint?.label).toBe("Claude Code #2");
    expect(claudeHint?.remainingUpperBoundPercent).toBe(76);
    expect(codexHint?.label).toBe("Codex Default");
    expect(codexHint?.remainingUpperBoundPercent).toBe(95);

    // High-quota alert for Claude #1 names Claude #2 (same agent), NOT Codex Default!
    const settings = {
      notifications: {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        signals: {
          ...DEFAULT_NOTIFICATION_SETTINGS.signals,
          account_quota_high: { enabled: true },
          account_quota_reset: { enabled: true },
        },
      },
    } as SettingsDocument;
    const fires = sweepLocalInterventions(settings, { directory: seorakDir, nowMs });
    const highFire = fires.find((f) => f.kind === "account_quota_high");
    expect(highFire).toBeDefined();
    expect(highFire!.body).toContain("Claude Code Default 5h usage reached 91%");
    expect(highFire!.body).toContain("Most headroom: Claude Code #2 (76% left on 5h).");
    expect(highFire!.body).not.toContain("Codex");

    // Once Claude #1 resets while Claude #2 is now high (89%), reset alert names Claude #2.
    const laterMs = Date.parse("2026-12-19T20:05:00.000Z");
    await appendEvent(
      {
        kind: "agent.quota",
        eventId: "q-multi-c1-reset",
        sessionId: `acct:${c1.profile.accountRef}`,
        at: "2026-12-19T20:02:00.000Z",
        tool: "claude-code",
        accountRef: c1.profile.accountRef,
        windows: [{ windowMinutes: 300, usedPercent: 2, resetsAt: "2026-12-20T01:00:00.000Z" }],
      },
      paths,
    );
    await appendEvent(
      {
        kind: "agent.quota",
        eventId: "q-multi-c2-high",
        sessionId: `acct:${c2.profile.accountRef}`,
        at: "2026-12-19T20:03:00.000Z",
        tool: "claude-code",
        accountRef: c2.profile.accountRef,
        windows: [{ windowMinutes: 300, usedPercent: 89, resetsAt: "2026-12-19T23:00:00.000Z" }],
      },
      paths,
    );
    const laterFires = sweepLocalInterventions(settings, { directory: seorakDir, nowMs: laterMs });
    const resetFire = laterFires.find((f) => f.kind === "account_quota_reset");
    expect(resetFire).toBeDefined();
    expect(resetFire!.body).toContain("Claude Code Default 5h window reset and is back at 2% used.");
    expect(resetFire!.body).toContain("Claude Code #2 is at 89% on 5h.");
  });

  it("tells a reset once when another account's alert clears the old ledger rows in the same sweep", async () => {
    const seorakDir = makeTempDir("seorak-reset-once-state-");
    setEnv("SEORAK_DIR", seorakDir);
    const paths = resolveEventLogPathContext(seorakDir);
    const startMs = Date.parse("2026-12-17T12:00:00.000Z");
    const hour = (hours: number): string => new Date(startMs + hours * 60 * 60_000).toISOString();
    const reading = (tool: "claude-code" | "codex", hours: number, resetsIn = 2) =>
      appendEvent(
        {
          kind: "agent.quota",
          eventId: `q-once-${tool}-${hours}`,
          sessionId: `quota-${tool}`,
          at: hour(hours),
          tool,
          windows: [
            {
              windowMinutes: resetsIn > 5 ? 10_080 : 300,
              usedPercent: 91,
              resetsAt: hour(hours + resetsIn),
            },
          ],
        },
        paths,
      );
    const settings = {
      notifications: {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        signals: {
          ...DEFAULT_NOTIFICATION_SETTINGS.signals,
          account_quota_high: { enabled: true },
          account_quota_reset: { enabled: true },
        },
      },
    } as SettingsDocument;
    const told = (hours: number) =>
      sweepLocalInterventions(settings, {
        directory: seorakDir,
        nowMs: startMs + hours * 60 * 60_000,
      }).map((fire) => [fire.kind, fire.project]);

    await reading("claude-code", 0);
    expect(told(0)).toEqual([["account_quota_high", "claude-code"]]);
    expect(told(3)).toEqual([["account_quota_reset", "claude-code"]]);
    // Recording this warning deletes old rows, and must not make the told reset new again.
    await reading("codex", 40);
    expect(told(40)).toEqual([["account_quota_high", "codex"]]);
    expect(told(43)).toEqual([["account_quota_reset", "codex"]]);

    // The limit of a week resets while the daemon is off, and what the daemon records first
    // when it is back is the alert of another watch.
    await reading("claude-code", 50, 100);
    expect(told(50)).toEqual([["account_quota_high", "claude-code"]]);
    const other = { kind: "full_machine", sessionId: "", repoId: "", triggeredAt: hour(151) };
    recordLocalInterventionFire(other, "{}", "machine", false, { nowMs: Date.parse(hour(151)) });
    expect(told(151)).toEqual([["account_quota_reset", "claude-code"]]);
    expect(told(152)).toEqual([]);
  });

  it("gives a reset the figure of a new reading only, and tells none beside a new warning", async () => {
    const seorakDir = makeTempDir("seorak-reset-figure-state-");
    setEnv("SEORAK_DIR", seorakDir);
    const paths = resolveEventLogPathContext(seorakDir);
    const reading = (at: string, usedPercent: number, resetsAt: string) =>
      appendEvent(
        {
          kind: "agent.quota",
          eventId: `q-figure-${at}`,
          sessionId: "quota",
          at,
          tool: "claude-code",
          windows: [{ windowMinutes: 300, usedPercent, resetsAt }],
        },
        paths,
      );
    const settings = {
      notifications: {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        signals: {
          ...DEFAULT_NOTIFICATION_SETTINGS.signals,
          account_quota_high: { enabled: true },
          account_quota_reset: { enabled: true },
        },
      },
    } as SettingsDocument;
    const told = (at: string) =>
      sweepLocalInterventions(settings, { directory: seorakDir, nowMs: Date.parse(at) }).map(
        ({ body }) => body,
      );
    const high = (percent: number, alert: number) =>
      `claude-code 5h usage reached ${percent}%, past your ${alert}% alert.`;

    await reading("2026-12-18T10:00:00.000Z", 96, "2026-12-18T12:00:00.000Z");
    expect(told("2026-12-18T10:01:00.000Z")).toEqual([high(96, 95)]);
    // The next window is over the warning too, so there is no headroom to tell of.
    await reading("2026-12-18T15:00:00.000Z", 97, "2026-12-18T17:00:00.000Z");
    expect(told("2026-12-18T15:01:00.000Z")).toEqual([high(97, 95)]);
    // One reset for the two of them, and nobody has read what the account is at now.
    expect(told("2026-12-18T17:01:00.000Z")).toEqual(["claude-code 5h window reset."]);

    await reading("2026-12-18T18:00:00.000Z", 88, "2026-12-18T22:00:00.000Z");
    expect(told("2026-12-18T18:01:00.000Z")).toEqual([high(88, 85)]);
    await reading("2026-12-18T22:05:00.000Z", 3, "2026-12-19T03:00:00.000Z");
    expect(told("2026-12-18T22:06:00.000Z")).toEqual([
      "claude-code 5h window reset and is back at 3% used.",
    ]);
  });

  it.each([
    ["within two seconds", [0, 412, 1203, 77, 1850, 640]],
    ["on both sides of a minute", [59_600, 60_200, 59_800, 60_100, 59_900, 60_400]],
  ])("takes one window for one when the provider dates its reset anew each time: %s", async (_what, offsets) => {
    const seorakDir = makeTempDir("seorak-reset-minute-state-");
    setEnv("SEORAK_DIR", seorakDir);
    const paths = resolveEventLogPathContext(seorakDir);
    const settings = {
      notifications: {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        signals: {
          ...DEFAULT_NOTIFICATION_SETTINGS.signals,
          account_quota_high: { enabled: true },
          account_quota_reset: { enabled: true },
        },
      },
    } as SettingsDocument;
    const kinds = (nowMs: number) =>
      sweepLocalInterventions(settings, { directory: seorakDir, nowMs }).map(({ kind }) => kind);
    const startMs = Date.parse("2026-12-18T15:00:00.000Z");
    const resetMs = Date.parse("2026-12-18T17:00:00.000Z");
    const told: string[] = [];
    for (const [index, offset] of offsets.entries()) {
      const atMs = startMs + index * 5 * 60_000;
      const windows = parseClaudeOAuthUsageResponse(
        { five_hour: { utilization: 97, resets_at: new Date(resetMs + offset).toISOString() } },
        atMs,
      );
      await appendEvent(
        {
          kind: "agent.quota",
          eventId: `q-minute-${index}`,
          sessionId: "quota",
          at: new Date(atMs).toISOString(),
          tool: "claude-code",
          windows,
        },
        paths,
      );
      told.push(...kinds(atMs + 1000));
    }
    const { efficiency7d } = buildLocalAccountsSnapshot({
      directory: seorakDir,
      now: new Date(startMs + 60 * 60_000),
    });
    expect(efficiency7d?.capHitCount7d).toBe(1);
    expect([...told, ...kinds(resetMs + 5 * 60_000)]).toEqual([
      "account_quota_high",
      "account_quota_reset",
    ]);
  });

  it("counts a window once that an older version stored with the seconds of its reset", async () => {
    const seorakDir = makeTempDir("seorak-reset-seconds-state-");
    setEnv("SEORAK_DIR", seorakDir);
    const resets = [
      "2026-12-18T17:00:00.412Z",
      "2026-12-18T17:00:01.203Z",
      "2026-12-18T17:00:00.000Z",
      "2026-12-18T22:00:00.000Z",
    ];
    for (const [index, resetsAt] of resets.entries()) {
      await appendEvent(
        {
          kind: "agent.quota",
          eventId: `q-seconds-${index}`,
          sessionId: "quota",
          at: `2026-12-18T1${5 + index}:30:00.000Z`,
          tool: "claude-code",
          windows: [{ windowMinutes: 300, usedPercent: 97, resetsAt }],
        },
        resolveEventLogPathContext(seorakDir),
      );
    }
    const { efficiency7d } = buildLocalAccountsSnapshot({
      directory: seorakDir,
      now: new Date("2026-12-18T19:00:00.000Z"),
    });
    expect(efficiency7d?.capHitCount7d).toBe(2);
  });

  it("attributes already-running sessions via fallbackAccountRef and reconciles existing tailed sessions deterministically", async () => {
    const home = makeTempDir("seorak-reconcile-home-");
    const seorakDir = makeTempDir("seorak-reconcile-state-");
    setEnv("SEORAK_DIR", seorakDir);

    const claudeDir = join(home, ".claude");
    const agyDir = join(home, ".gemini", "antigravity");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    const paths = resolveEventLogPathContext(seorakDir);
    const repoId = "b".repeat(64);

    // 1. Session started BEFORE accounts.json existed (no accountRef on session.start).
    await appendEvent(
      {
        kind: "session.start",
        eventId: "pre-start-1",
        sessionId: "ses-pre-1",
        at: "2026-12-19T12:00:00.000Z",
        repoId,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "2.1.0",
      },
      paths,
    );

    const claudeProf = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: claudeDir,
      label: "Claude Code Default",
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });
    const agyProf = addOrUpdateAccountProfile({
      agent: "antigravity",
      configDir: agyDir,
      label: "Antigravity Default",
      installHooks: false,
      directory: seorakDir,
      homeDir: home,
    });

    // Subsequent non-start hook with fallbackAccountRef attributes the already-running session.
    await appendEvent(
      {
        kind: "session.prompt",
        eventId: "pre-prompt-1",
        sessionId: "ses-pre-1",
        at: "2026-12-19T12:05:00.000Z",
      },
      paths,
      { fallbackAccountRef: claudeProf.profile.accountRef },
    );

    // 2. Existing tailed Antigravity transcript in antigravity-tail.json gets reconciled deterministically.
    writeFileSync(
      join(seorakDir, "antigravity-tail.json"),
      JSON.stringify({
        version: 1,
        activatedAt: "2026-12-19T00:00:00.000Z",
        files: {
          [join(agyDir, "brain", "conv-existing", ".system_generated", "logs", "transcript.jsonl")]: {
            sessionId: "conv-existing",
            lastActivityAt: "2026-12-19T12:10:00.000Z",
          },
        },
      }),
    );

    const reconciled = reconcileLocalTailedSessionAccounts({
      directory: seorakDir,
      homeDir: home,
    });
    expect(reconciled).toBe(1);

    const db = openLocalHistory(seorakDir);
    try {
      const mapping = readLocalSessionAccountsIn(db, ["ses-pre-1", "conv-existing"]);
      expect(mapping.get("ses-pre-1")).toBe(claudeProf.profile.accountRef);
      expect(mapping.get("conv-existing")).toBe(agyProf.profile.accountRef);
    } finally {
      db.close();
    }
  });

  it("supports 1-click connectAll over loopback POST /accounts with CSRF enforcement", async () => {
    const home = makeTempDir("seorak-loop-conn-home-");
    const seorakDir = makeTempDir("seorak-loop-conn-state-");
    setEnv("SEORAK_DIR", seorakDir);
    setEnv("HOME", home);

    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".claude-acct2"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });

    const server = createLocalPlaneServer({
      directory: seorakDir,
      assetsDirectory: null,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected numeric port");
    const origin = `http://127.0.0.1:${addr.port}`;
    try {
      const sessRes = await fetch(`${origin}/auth/check`, { method: "GET" });
      expect(sessRes.status).toBe(200);
      const { csrfToken } = (await sessRes.json()) as { csrfToken: string };

      const res = await fetch(`${origin}/accounts`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-seorak-csrf": csrfToken,
        },
        body: JSON.stringify({ connectAll: true, quotaPollingEnabled: false }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        connected: Array<{ label: string; agent: string }>;
        errors: unknown[];
        snapshot: { accounts: Array<{ label: string; quotaPollingEnabled: boolean }> };
      };
      expect(body.errors).toEqual([]);
      expect(body.connected.length).toBeGreaterThanOrEqual(4);
      expect(body.snapshot.accounts.some((a) => a.label === "Claude Code #2")).toBe(true);
      expect(body.snapshot.accounts.some((a) => a.label === "Antigravity CLI")).toBe(true);
      expect(body.snapshot.accounts.every((a) => a.quotaPollingEnabled === false)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
