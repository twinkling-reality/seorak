/**
 * Opt-in local-only cached quota probe for connected Claude Code profiles.
 *
 * STRICT PRIVACY & RATE-LIMIT CONTRACT:
 *   - Default OFF per profile (`profile.quotaPollingEnabled` must be true, or
 *     `SEORAK_ACCOUNT_QUOTA_POLL=1` for explicit local testing).
 *   - Reads existing Claude Code CLI OAuth access tokens transiently in memory
 *     only. Never stores, logs, emits, returns over HTTP, or syncs access
 *     tokens, refresh tokens, API keys, emails, or raw provider responses.
 *   - Never calls an OAuth token refresh endpoint. On 401/403 or expired token,
 *     records `reauth-required` and backs off.
 *   - Enforces strict caching (5m active / 15m idle, 2m manual refresh floor),
 *     staggered profile polling, `Retry-After` honoring, and exponential backoff
 *     on 429/5xx so Seorak never triggers provider rate limits.
 *   - Persists only opaque timing/status metadata in `account-quota-cache.json`
 *     and emits standard content-free `agent.quota` events with `accountRef`.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import {
  ACCOUNT_QUOTA_CAPABILITIES,
  ACCOUNT_QUOTA_POLL_DEFAULTS,
  ACCOUNT_QUOTA_POLL_STATUSES,
  ACCOUNT_REF_PATTERN,
  type AccountProfileAgent,
  type AccountQuotaPollStatus,
  type AccountRef,
  type AgentQuotaEvent,
} from "@seorak/types";

type QuotaWindow = AgentQuotaEvent["windows"][number];
import { signalWithTimeout } from "./abort.ts";
import {
  canonicalizeConfigDir,
  defaultConfigDirForAgent,
  expandHomeDir,
  readAccountProfiles,
  type StoredAccountProfile,
} from "./accounts-registry.ts";
import { appendEvent } from "./append.ts";
import { resetInstant } from "./json-guards.ts";
import { openLocalHistory, readLocalAccountSessionsIn } from "./local-store.ts";
import { runCapture } from "./resources/platform/exec.ts";
import {
  accountQuotaCachePath,
  collectorDir,
  resolveEventLogPathContext,
} from "./paths.ts";

export const CLAUDE_OAUTH_USAGE_ENDPOINT = "https://api.anthropic.com/api/oauth/usage";
export const ACCOUNT_QUOTA_CACHE_VERSION = 1 as const;
const PROBE_TIMEOUT_MS = 5_000;
const REAUTH_BACKOFF_MS = 30 * 60 * 1000;
const NO_CREDENTIAL_BACKOFF_MS = 15 * 60 * 1000;
const MAX_BACKOFF_MS =
  ACCOUNT_QUOTA_POLL_DEFAULTS.backoffStepsMs[
    ACCOUNT_QUOTA_POLL_DEFAULTS.backoffStepsMs.length - 1
  ] ?? 60 * 60 * 1000;

export interface AccountQuotaCacheEntry {
  lastPolledAt: string | null;
  nextAllowedPollAt: string | null;
  backoffCount: number;
  lastStatus: AccountQuotaPollStatus;
  lastErrorCode: string | null;
  lastKnownResetsAt: {
    "5h"?: string;
    "7d"?: string;
  };
}

interface AccountQuotaCacheFile {
  version: typeof ACCOUNT_QUOTA_CACHE_VERSION;
  entries: Record<string, AccountQuotaCacheEntry>;
}

export type EphemeralTokenRead =
  | { kind: "token"; accessToken: string }
  | { kind: "missing" }
  | { kind: "keychain-denied" }
  | { kind: "reauth-required" };

export type EphemeralTokenReader = (
  profile: StoredAccountProfile,
  options: { nowMs: number; homeDir: string; signal?: AbortSignal | undefined },
) => EphemeralTokenRead | Promise<EphemeralTokenRead>;

export interface PollProfileOutcome {
  accountRef: AccountRef;
  label: string;
  status: AccountQuotaPollStatus;
  polled: boolean;
  emittedWindows: number;
  skippedReason?: "disabled" | "cached" | "backoff" | "manual-floor";
  nextAllowedPollAt: string | null;
}

export interface PollConnectedAccountQuotasOptions {
  directory?: string;
  homeDir?: string;
  nowMs?: number;
  /** Manual refresh requested by user: still obeys manual floor (2m) and active backoff. */
  manual?: boolean;
  /** Narrow polling to a single `accountRef`. */
  accountRef?: string;
  /** Injectable token reader for hermetic tests. */
  readAccessToken?: EphemeralTokenReader;
  /** Injectable fetch implementation for hermetic tests. */
  fetchImpl?: typeof fetch;
  /** Injectable endpoint URL for hermetic tests only. */
  endpointUrl?: string;
  /** Injectable stagger sleeper for hermetic tests. */
  sleepImpl?: (ms: number) => Promise<void>;
  /** Override stagger delay (default 1500ms). */
  staggerMs?: number;
  /** Ends the poll, and the question it waits for, without counting that as a failure. */
  signal?: AbortSignal;
}

function isPollStatus(value: unknown): value is AccountQuotaPollStatus {
  return (
    typeof value === "string" &&
    (ACCOUNT_QUOTA_POLL_STATUSES as readonly string[]).includes(value)
  );
}

function isValidIsoOrNull(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" && Number.isFinite(Date.parse(value)))
  );
}

function emptyCacheEntry(): AccountQuotaCacheEntry {
  return {
    lastPolledAt: null,
    nextAllowedPollAt: null,
    backoffCount: 0,
    lastStatus: "disabled",
    lastErrorCode: null,
    lastKnownResetsAt: {},
  };
}

function parseCacheEntry(raw: unknown): AccountQuotaCacheEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    !isValidIsoOrNull(record.lastPolledAt) ||
    !isValidIsoOrNull(record.nextAllowedPollAt) ||
    typeof record.backoffCount !== "number" ||
    !Number.isSafeInteger(record.backoffCount) ||
    record.backoffCount < 0 ||
    record.backoffCount > 100 ||
    !isPollStatus(record.lastStatus)
  ) {
    return null;
  }
  const lastErrorCode =
    record.lastErrorCode === null ||
    (typeof record.lastErrorCode === "string" &&
      /^[a-z0-9_-]{1,32}$/.test(record.lastErrorCode))
      ? record.lastErrorCode
      : null;

  const resets: { "5h"?: string; "7d"?: string } = {};
  if (
    record.lastKnownResetsAt &&
    typeof record.lastKnownResetsAt === "object" &&
    !Array.isArray(record.lastKnownResetsAt)
  ) {
    const rawResets = record.lastKnownResetsAt as Record<string, unknown>;
    if (typeof rawResets["5h"] === "string" && Number.isFinite(Date.parse(rawResets["5h"]))) {
      resets["5h"] = rawResets["5h"];
    }
    if (typeof rawResets["7d"] === "string" && Number.isFinite(Date.parse(rawResets["7d"]))) {
      resets["7d"] = rawResets["7d"];
    }
  }
  return {
    lastPolledAt: record.lastPolledAt,
    nextAllowedPollAt: record.nextAllowedPollAt,
    backoffCount: record.backoffCount,
    lastStatus: record.lastStatus,
    lastErrorCode,
    lastKnownResetsAt: resets,
  };
}

/** Read the local-only quota poll cache (`account-quota-cache.json`). */
export function readAccountQuotaCache(
  directory?: string,
): Record<string, AccountQuotaCacheEntry> {
  const path = accountQuotaCachePath(directory);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    if (
      record.version !== ACCOUNT_QUOTA_CACHE_VERSION ||
      !record.entries ||
      typeof record.entries !== "object" ||
      Array.isArray(record.entries)
    ) {
      return {};
    }
    const out: Record<string, AccountQuotaCacheEntry> = {};
    for (const [ref, value] of Object.entries(
      record.entries as Record<string, unknown>,
    )) {
      if (!ACCOUNT_REF_PATTERN.test(ref)) continue;
      const entry = parseCacheEntry(value);
      if (entry) out[ref] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

function writeAccountQuotaCache(
  entries: Record<string, AccountQuotaCacheEntry>,
  directory?: string,
): void {
  const path = accountQuotaCachePath(directory);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sanitized: Record<string, AccountQuotaCacheEntry> = {};
  for (const [ref, entry] of Object.entries(entries)) {
    if (!ACCOUNT_REF_PATTERN.test(ref)) continue;
    sanitized[ref] = {
      lastPolledAt: entry.lastPolledAt,
      nextAllowedPollAt: entry.nextAllowedPollAt,
      backoffCount: Math.max(0, Math.min(100, Math.floor(entry.backoffCount))),
      lastStatus: entry.lastStatus,
      lastErrorCode: entry.lastErrorCode,
      lastKnownResetsAt: {
        ...(entry.lastKnownResetsAt["5h"] ? { "5h": entry.lastKnownResetsAt["5h"] } : {}),
        ...(entry.lastKnownResetsAt["7d"] ? { "7d": entry.lastKnownResetsAt["7d"] } : {}),
      },
    };
  }
  const payload: AccountQuotaCacheFile = {
    version: ACCOUNT_QUOTA_CACHE_VERSION,
    entries: sanitized,
  };
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  renameSync(tmp, path);
}

/**
 * Compute Claude Code's macOS Keychain service name for a given profile directory.
 * Default `~/.claude` uses `"Claude Code-credentials"`; custom `CLAUDE_CONFIG_DIR`
 * uses `"Claude Code-credentials-<sha256(canonicalDir).slice(0, 8)>"`.
 */
export function claudeKeychainServiceName(
  configDir: string,
  home: string = homedir(),
): string {
  const canonical = canonicalizeConfigDir(configDir, home);
  const canonicalDefault = canonicalizeConfigDir(
    defaultConfigDirForAgent("claude-code", home),
    home,
  );
  if (canonical === canonicalDefault) return "Claude Code-credentials";
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}

function extractTokenFromCredentialsPayload(
  rawText: string,
  nowMs: number,
): EphemeralTokenRead {
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "missing" };
    }
    const root = parsed as Record<string, unknown>;
    const container =
      root.claudeAiOauth &&
      typeof root.claudeAiOauth === "object" &&
      !Array.isArray(root.claudeAiOauth)
        ? (root.claudeAiOauth as Record<string, unknown>)
        : root.oauth && typeof root.oauth === "object" && !Array.isArray(root.oauth)
          ? (root.oauth as Record<string, unknown>)
          : root;

    const token =
      typeof container.accessToken === "string"
        ? container.accessToken.trim()
        : typeof container.access_token === "string"
          ? container.access_token.trim()
          : "";
    if (!token) return { kind: "missing" };

    const rawExpires = container.expiresAt ?? container.expires_at;
    if (typeof rawExpires === "number" && Number.isFinite(rawExpires)) {
      const expiresMs = rawExpires < 1_000_000_000_000 ? rawExpires * 1000 : rawExpires;
      if (expiresMs <= nowMs) return { kind: "reauth-required" };
    } else if (typeof rawExpires === "string") {
      const parsedMs = Date.parse(rawExpires);
      if (Number.isFinite(parsedMs) && parsedMs <= nowMs) {
        return { kind: "reauth-required" };
      }
    }

    return { kind: "token", accessToken: token };
  } catch {
    return { kind: "missing" };
  }
}

type KeychainSecretRead =
  | { kind: "found"; secret: string }
  | { kind: "not-found" }
  | { kind: "denied" };

/**
 * Classify `/usr/bin/security find-generic-password` results without ever
 * logging stdout or stderr credential bytes.
 *
 * macOS `security` exit codes:
 *   - 44 (errSecItemNotFound): profile has no Keychain credentials yet.
 *   - 36 (errSecAuthFailed), 51 (errSecInteractionNotAllowed), 128 (errSecUserCanceled),
 *     or ETIMEDOUT: Keychain is locked, denied by user, or blocked in background.
 */
export function classifyDarwinKeychainError(error: unknown): "not-found" | "denied" {
  const err = error as { status?: unknown; code?: unknown; stderr?: unknown } | null;
  if (err?.code === "ETIMEDOUT") return "denied";
  const status = typeof err?.status === "number" ? err.status : null;
  if (status === 44) return "not-found";
  if (status === 36 || status === 51 || status === 128) return "denied";
  const stderrText =
    typeof err?.stderr === "string"
      ? err.stderr
      : Buffer.isBuffer(err?.stderr)
        ? err.stderr.toString("utf8")
        : "";
  if (/could not be found in the keychain/i.test(stderrText)) {
    return "not-found";
  }
  if (
    /user interaction is not allowed|denied|canceled|cancelled|locked|authorization failed/i.test(
      stderrText,
    )
  ) {
    return "denied";
  }
  return "not-found";
}

async function readDarwinKeychainSecret(
  serviceName: string,
  signal: AbortSignal | undefined,
): Promise<KeychainSecretRead> {
  let late = false;
  const read = await runCapture(
    "/usr/bin/security",
    ["find-generic-password", "-s", serviceName, "-w"],
    { timeoutMs: 2_000, withStderr: true, signal, onLimit: () => { late = true; } },
  );
  // No answer in time: a question to the person that nobody answers.
  if (late) return { kind: classifyDarwinKeychainError({ code: "ETIMEDOUT" }) };
  if (read === null) return { kind: "not-found" };
  if (read.status !== 0) return { kind: classifyDarwinKeychainError(read) };
  const trimmed = read.stdout.trim();
  return trimmed.length > 0 ? { kind: "found", secret: trimmed } : { kind: "not-found" };
}

/**
 * Build a clear, actionable, local-only diagnostic message for a profile's
 * quota poll state. Never includes tokens, keys, stderr, or provider emails.
 */
export function formatAccountQuotaDiagnostic(input: {
  agent: AccountProfileAgent;
  quotaPollingEnabled: boolean;
  quotaPollStatus: AccountQuotaPollStatus;
  quotaPollError: string | null;
  launchCommand: string | null;
}): string | null {
  const cap = ACCOUNT_QUOTA_CAPABILITIES[input.agent];
  if (!cap.supportsOptInQuotaPolling) {
    return null;
  }
  const launch = input.launchCommand ?? "claude";
  if (!input.quotaPollingEnabled) {
    return "Quota polling is off. Enable it to check cached 5h and 7d limits.";
  }
  if (input.quotaPollStatus === "ok") {
    return null;
  }
  switch (input.quotaPollError) {
    case "keychain_denied":
      return "macOS Keychain access was denied or locked. Unlock Keychain or allow access to Claude Code credentials, then refresh.";
    case "no_credentials":
      return `No CLI login found for this profile. Run \`${launch}\` and sign in, then refresh.`;
    case "token_expired":
      return `Local CLI OAuth token expired. Run \`${launch}\` once so Claude Code refreshes its token, then refresh.`;
    case "http_401":
    case "http_403":
      return `CLI session needs re-authentication. Run \`${launch}\` to sign in again, then refresh.`;
    case "rate_limited":
      return "Provider rate limit reached for quota checks. Automatic retry is scheduled after backoff.";
    case "network_error":
    case "parse_error":
      return "Could not reach the quota endpoint. Automatic retry is scheduled after backoff.";
    default:
      if (input.quotaPollStatus === "reauth-required") {
        return `CLI login expired. Run \`${launch}\` once to refresh credentials, then retry.`;
      }
      if (input.quotaPollStatus === "rate-limited") {
        return "Provider rate limit reached for quota checks. Automatic retry is scheduled after backoff.";
      }
      if (input.quotaPollStatus === "unavailable") {
        return `No CLI login found for this profile. Run \`${launch}\` and sign in, then refresh.`;
      }
      if (input.quotaPollStatus === "error") {
        return "Quota probe failed temporarily. Automatic retry is scheduled after backoff.";
      }
      return null;
  }
}

/**
 * Default ephemeral token reader for Claude Code profiles.
 * Reads transiently into memory from macOS Keychain or `<configDir>/.credentials.json`
 * and never logs or persists credential bytes.
 */
export async function defaultReadClaudeAccessToken(
  profile: StoredAccountProfile,
  options: { nowMs: number; homeDir: string; signal?: AbortSignal | undefined },
): Promise<EphemeralTokenRead> {
  if (!ACCOUNT_QUOTA_CAPABILITIES[profile.agent].supportsOptInQuotaPolling) {
    return { kind: "missing" };
  }

  let sawKeychainDenied = false;

  if (process.platform === "darwin") {
    const serviceNames = new Set<string>([
      claudeKeychainServiceName(profile.configDir, options.homeDir),
    ]);
    // If configDir was originally symlinked, Claude Code may have hashed the
    // unresolved resolved path rather than realpathSync; check both safely.
    try {
      const unresolved = normalize(resolve(expandHomeDir(profile.configDir, options.homeDir)));
      const canonical = canonicalizeConfigDir(profile.configDir, options.homeDir);
      if (unresolved !== canonical) {
        const hash = createHash("sha256").update(unresolved).digest("hex").slice(0, 8);
        serviceNames.add(`Claude Code-credentials-${hash}`);
      }
    } catch {
      // Ignore path resolution failure.
    }

    for (const serviceName of serviceNames) {
      const keychainRead = await readDarwinKeychainSecret(serviceName, options.signal);
      if (keychainRead.kind === "denied") {
        sawKeychainDenied = true;
        continue;
      }
      if (keychainRead.kind === "found") {
        const extracted = extractTokenFromCredentialsPayload(
          keychainRead.secret,
          options.nowMs,
        );
        if (extracted.kind !== "missing") return extracted;
      }
    }
  }

  for (const filename of [".credentials.json", "credentials.json"]) {
    const filePath = join(profile.configDir, filename);
    if (!existsSync(filePath)) continue;
    try {
      const raw = readFileSync(filePath, "utf8");
      const extracted = extractTokenFromCredentialsPayload(raw, options.nowMs);
      if (extracted.kind !== "missing") return extracted;
    } catch {
      // Unreadable credential file; treat as missing.
    }
  }

  return sawKeychainDenied ? { kind: "keychain-denied" } : { kind: "missing" };
}

/** Parse ONLY the numeric 5h & 7d utilization ratios and reset timestamps from Anthropic's usage response. */
export function parseClaudeOAuthUsageResponse(
  body: unknown,
  nowMs: number,
): QuotaWindow[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const root = body as Record<string, unknown>;
  const specs: Array<{ key: "five_hour" | "seven_day"; windowMinutes: number }> = [
    { key: "five_hour", windowMinutes: 300 },
    { key: "seven_day", windowMinutes: 10080 },
  ];
  const windows: QuotaWindow[] = [];
  for (const spec of specs) {
    const item = root[spec.key];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const rawUtil = record.utilization;
    if (typeof rawUtil !== "number" || !Number.isFinite(rawUtil)) continue;
    if (rawUtil < 0 || rawUtil > 100) continue;
    const usedPercent = Math.round(rawUtil * 10) / 10;

    let resetsAtIso: string | null = null;
    if (typeof record.resets_at === "string" && record.resets_at.trim().length > 0) {
      const parsedMs = Date.parse(record.resets_at);
      if (Number.isFinite(parsedMs) && parsedMs > nowMs) {
        resetsAtIso = resetInstant(parsedMs);
      }
    } else if (record.resets_at === null && usedPercent === 0) {
      // An unused 0% window has not started ticking yet; the earliest it can
      // reset once started is one full window from now.
      resetsAtIso = new Date(nowMs + spec.windowMinutes * 60_000).toISOString();
    }

    if (!resetsAtIso) continue;
    windows.push({
      windowMinutes: spec.windowMinutes,
      usedPercent,
      resetsAt: resetsAtIso,
    });
  }
  return windows;
}

function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.max(
      60_000,
      Math.min(MAX_BACKOFF_MS, Math.ceil(seconds * 1000)),
    );
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    return Math.max(
      60_000,
      Math.min(MAX_BACKOFF_MS, dateMs - nowMs),
    );
  }
  return null;
}

function backoffDelayMs(backoffCount: number): number {
  const steps = ACCOUNT_QUOTA_POLL_DEFAULTS.backoffStepsMs;
  const index = Math.max(0, Math.min(steps.length - 1, backoffCount - 1));
  return steps[index] ?? MAX_BACKOFF_MS;
}

function knownResetPassedSinceLastPoll(
  entry: AccountQuotaCacheEntry,
  nowMs: number,
): boolean {
  const lastPolledMs = entry.lastPolledAt ? Date.parse(entry.lastPolledAt) : NaN;
  for (const iso of [entry.lastKnownResetsAt["5h"], entry.lastKnownResetsAt["7d"]]) {
    if (!iso) continue;
    const resetMs = Date.parse(iso);
    if (!Number.isFinite(resetMs)) continue;
    if (resetMs <= nowMs && (!Number.isFinite(lastPolledMs) || lastPolledMs < resetMs)) {
      return true;
    }
  }
  return false;
}

function decidePollEligibility(
  entry: AccountQuotaCacheEntry,
  options: { nowMs: number; isActive: boolean; manual: boolean },
): { allowed: true } | { allowed: false; reason: "cached" | "backoff" | "manual-floor" } {
  const { nowMs, isActive, manual } = options;
  const lastPolledMs = entry.lastPolledAt ? Date.parse(entry.lastPolledAt) : NaN;
  const nextAllowedMs = entry.nextAllowedPollAt ? Date.parse(entry.nextAllowedPollAt) : NaN;

  // Hard rate-limit backoff is ALWAYS respected, even on manual refresh.
  if (
    entry.lastStatus === "rate-limited" &&
    Number.isFinite(nextAllowedMs) &&
    nowMs < nextAllowedMs
  ) {
    return { allowed: false, reason: "backoff" };
  }

  // Manual refresh enforces the 2-minute floor regardless of activity.
  if (manual) {
    if (
      Number.isFinite(lastPolledMs) &&
      nowMs - lastPolledMs < ACCOUNT_QUOTA_POLL_DEFAULTS.minRefreshFloorMs
    ) {
      return { allowed: false, reason: "manual-floor" };
    }
    return { allowed: true };
  }

  // Respect explicit backoff windows for reauth-required / unavailable / errors.
  if (Number.isFinite(nextAllowedMs) && nowMs < nextAllowedMs) {
    // Allow a one-shot refresh if a previously-known reset timer just crossed
    // and we are past the 2m floor (and not in error/reauth/unavailable state).
    const resetJustCrossed =
      entry.lastStatus === "ok" &&
      knownResetPassedSinceLastPoll(entry, nowMs) &&
      (!Number.isFinite(lastPolledMs) ||
        nowMs - lastPolledMs >= ACCOUNT_QUOTA_POLL_DEFAULTS.minRefreshFloorMs);
    if (!resetJustCrossed) {
      return { allowed: false, reason: "cached" };
    }
  }

  // Standard active (5m) vs idle (15m) interval check.
  if (Number.isFinite(lastPolledMs)) {
    const interval = isActive
      ? ACCOUNT_QUOTA_POLL_DEFAULTS.activeIntervalMs
      : ACCOUNT_QUOTA_POLL_DEFAULTS.idleIntervalMs;
    if (nowMs - lastPolledMs < interval && !knownResetPassedSinceLastPoll(entry, nowMs)) {
      return { allowed: false, reason: "cached" };
    }
  }

  return { allowed: true };
}

/** Over early when `signal` ends it. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal }).catch(() => {});
}

function buildQuotaEventId(
  accountRef: AccountRef,
  atIso: string,
  windows: readonly QuotaWindow[],
): string {
  const digest = createHash("sha256")
    .update(`claude-oauth-usage\0${accountRef}\0${atIso}\0${JSON.stringify(windows)}`)
    .digest("hex")
    .slice(0, 24);
  return `quota_${digest}`;
}

/**
 * Poll opted-in connected Claude Code profiles for live 5h/7d utilization.
 * Without a connected Claude Code profile it ends at once, and where none has quota
 * polling enabled it asks nobody.
 */
export async function pollConnectedAccountQuotas(
  options: PollConnectedAccountQuotasOptions = {},
): Promise<PollProfileOutcome[]> {
  const dir = options.directory ?? collectorDir();
  let letGo = (): void => {};
  try {
    return await pollProfiles(dir, options, async (accountRef) => {
      letGo();
      const key = `${dir}\0${accountRef}`;
      while (accountsAtWork.has(key)) await accountsAtWork.get(key);
      let done!: () => void;
      accountsAtWork.set(key, new Promise((resolveDone) => { done = resolveDone; }));
      letGo = () => {
        accountsAtWork.delete(key);
        done();
        letGo = () => {};
      };
    });
  } finally {
    letGo();
  }
}

/** The accounts a poll of this process is at. Another poll waits, and then finds the answer kept. */
const accountsAtWork = new Map<string, Promise<void>>();

async function pollProfiles(
  dir: string,
  options: PollConnectedAccountQuotasOptions,
  /** Resolves when no other poll is at this account, and lets go of the one before it. */
  goTo: (accountRef: AccountRef) => Promise<void>,
): Promise<PollProfileOutcome[]> {
  const home = options.homeDir ?? homedir();
  const nowMs = options.nowMs ?? Date.now();
  const manual = options.manual === true;
  const envForcePoll = process.env.SEORAK_ACCOUNT_QUOTA_POLL === "1";

  const allProfiles = readAccountProfiles(dir).filter(
    (profile) =>
      ACCOUNT_QUOTA_CAPABILITIES[profile.agent].supportsOptInQuotaPolling &&
      (options.accountRef === undefined || profile.accountRef === options.accountRef),
  );
  if (allProfiles.length === 0) return [];

  const activeByAccount = new Map<AccountRef, boolean>();
  try {
    const db = openLocalHistory(dir);
    try {
      const sessions = readLocalAccountSessionsIn(db, nowMs);
      for (const [ref, row] of sessions.entries()) {
        activeByAccount.set(ref, row.hasOpenSession);
      }
    } finally {
      db.close();
    }
  } catch {
    // If history.sqlite is absent or unreadable, treat profiles as idle.
  }

  /** Kept at once and into the file as it is now: another poll can be at work beside this one. */
  const remember = (accountRef: AccountRef, entry: AccountQuotaCacheEntry): void => {
    writeAccountQuotaCache({ ...readAccountQuotaCache(dir), [accountRef]: entry }, dir);
  };
  const readToken = options.readAccessToken ?? defaultReadClaudeAccessToken;
  const fetchFn = options.fetchImpl ?? fetch;
  const endpoint = options.endpointUrl ?? CLAUDE_OAUTH_USAGE_ENDPOINT;
  const sleepFn = options.sleepImpl ?? ((ms: number) => defaultSleep(ms, options.signal));
  const staggerMs = options.staggerMs ?? ACCOUNT_QUOTA_POLL_DEFAULTS.staggerMs;

  const outcomes: PollProfileOutcome[] = [];
  let networkAttempts = 0;

  for (const profile of allProfiles) {
    const enabled = profile.quotaPollingEnabled || envForcePoll;
    if (enabled) {
      // One profile at a time, with a turn for others before each.
      await nextTurn();
      await goTo(profile.accountRef);
      if (options.signal?.aborted) break;
    }
    const prev = readAccountQuotaCache(dir)[profile.accountRef] ?? emptyCacheEntry();
    if (!enabled) {
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: "disabled",
        polled: false,
        emittedWindows: 0,
        skippedReason: "disabled",
        nextAllowedPollAt: prev.nextAllowedPollAt,
      });
      continue;
    }

    const isActive = activeByAccount.get(profile.accountRef) === true;
    const eligibility = decidePollEligibility(prev, { nowMs, isActive, manual });
    if (!eligibility.allowed) {
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: prev.lastStatus,
        polled: false,
        emittedWindows: 0,
        skippedReason: eligibility.reason,
        nextAllowedPollAt: prev.nextAllowedPollAt,
      });
      continue;
    }

    const tokenRead = await readToken(profile, { nowMs, homeDir: home, signal: options.signal });
    // A read that the stop ended says nothing about the login.
    if (options.signal?.aborted) break;
    const nowIso = new Date(nowMs).toISOString();
    if (tokenRead.kind === "keychain-denied") {
      const nextAt = new Date(nowMs + NO_CREDENTIAL_BACKOFF_MS).toISOString();
      remember(profile.accountRef, {
        ...prev,
        lastPolledAt: nowIso,
        nextAllowedPollAt: nextAt,
        lastStatus: "error",
        lastErrorCode: "keychain_denied",
      });
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: "error",
        polled: false,
        emittedWindows: 0,
        nextAllowedPollAt: nextAt,
      });
      continue;
    }
    if (tokenRead.kind === "missing") {
      const nextAt = new Date(nowMs + NO_CREDENTIAL_BACKOFF_MS).toISOString();
      remember(profile.accountRef, {
        ...prev,
        lastPolledAt: nowIso,
        nextAllowedPollAt: nextAt,
        lastStatus: "unavailable",
        lastErrorCode: "no_credentials",
      });
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: "unavailable",
        polled: false,
        emittedWindows: 0,
        nextAllowedPollAt: nextAt,
      });
      continue;
    }
    if (tokenRead.kind === "reauth-required") {
      const nextAt = new Date(nowMs + REAUTH_BACKOFF_MS).toISOString();
      remember(profile.accountRef, {
        ...prev,
        lastPolledAt: nowIso,
        nextAllowedPollAt: nextAt,
        lastStatus: "reauth-required",
        lastErrorCode: "token_expired",
      });
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: "reauth-required",
        polled: false,
        emittedWindows: 0,
        nextAllowedPollAt: nextAt,
      });
      continue;
    }

    if (networkAttempts > 0 && staggerMs > 0) {
      await sleepFn(staggerMs);
      if (options.signal?.aborted) break;
    }
    // Polling can be switched off, or the profile removed, while the token was read.
    const now = readAccountProfiles(dir).find(({ accountRef }) => accountRef === profile.accountRef);
    if (now === undefined || !(now.quotaPollingEnabled || envForcePoll)) {
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: "disabled",
        polled: false,
        emittedWindows: 0,
        skippedReason: "disabled",
        nextAllowedPollAt: prev.nextAllowedPollAt,
      });
      continue;
    }
    networkAttempts += 1;

    // Ephemeral bearer header: token stays strictly in local call scope.
    let response: Response;
    try {
      response = await fetchFn(endpoint, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${tokenRead.accessToken}`,
          "anthropic-beta": "oauth-2025-04-20",
          Accept: "application/json",
          "User-Agent": "seorak-collector",
        },
        signal: signalWithTimeout(options.signal, PROBE_TIMEOUT_MS),
      });
    } catch {
      if (options.signal?.aborted) break;
      const backoffCount = prev.backoffCount + 1;
      const nextAt = new Date(nowMs + backoffDelayMs(backoffCount)).toISOString();
      remember(profile.accountRef, {
        ...prev,
        lastPolledAt: nowIso,
        nextAllowedPollAt: nextAt,
        backoffCount,
        lastStatus: "error",
        lastErrorCode: "network_error",
      });
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: "error",
        polled: true,
        emittedWindows: 0,
        nextAllowedPollAt: nextAt,
      });
      continue;
    }

    if (response.status === 401 || response.status === 403) {
      const nextAt = new Date(nowMs + REAUTH_BACKOFF_MS).toISOString();
      remember(profile.accountRef, {
        ...prev,
        lastPolledAt: nowIso,
        nextAllowedPollAt: nextAt,
        backoffCount: 0,
        lastStatus: "reauth-required",
        lastErrorCode: `http_${response.status}`,
      });
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: "reauth-required",
        polled: true,
        emittedWindows: 0,
        nextAllowedPollAt: nextAt,
      });
      continue;
    }

    if (response.status === 429 || response.status >= 500) {
      const backoffCount = prev.backoffCount + 1;
      const retryMs =
        parseRetryAfterMs(response.headers.get("retry-after"), nowMs) ??
        backoffDelayMs(backoffCount);
      const nextAt = new Date(nowMs + retryMs).toISOString();
      const nextStatus: AccountQuotaPollStatus =
        response.status === 429 ? "rate-limited" : "error";
      remember(profile.accountRef, {
        ...prev,
        lastPolledAt: nowIso,
        nextAllowedPollAt: nextAt,
        backoffCount,
        lastStatus: nextStatus,
        lastErrorCode: response.status === 429 ? "rate_limited" : `http_${response.status}`,
      });
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: nextStatus,
        polled: true,
        emittedWindows: 0,
        nextAllowedPollAt: nextAt,
      });
      continue;
    }

    if (!response.ok) {
      const backoffCount = prev.backoffCount + 1;
      const nextAt = new Date(nowMs + backoffDelayMs(backoffCount)).toISOString();
      remember(profile.accountRef, {
        ...prev,
        lastPolledAt: nowIso,
        nextAllowedPollAt: nextAt,
        backoffCount,
        lastStatus: "error",
        lastErrorCode: `http_${response.status}`,
      });
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: "error",
        polled: true,
        emittedWindows: 0,
        nextAllowedPollAt: nextAt,
      });
      continue;
    }

    let payload: unknown;
    try {
      payload = (await response.json()) as unknown;
    } catch {
      if (options.signal?.aborted) break;
      const backoffCount = prev.backoffCount + 1;
      const nextAt = new Date(nowMs + backoffDelayMs(backoffCount)).toISOString();
      remember(profile.accountRef, {
        ...prev,
        lastPolledAt: nowIso,
        nextAllowedPollAt: nextAt,
        backoffCount,
        lastStatus: "error",
        lastErrorCode: "parse_error",
      });
      outcomes.push({
        accountRef: profile.accountRef,
        label: profile.label,
        status: "error",
        polled: true,
        emittedWindows: 0,
        nextAllowedPollAt: nextAt,
      });
      continue;
    }

    const windows = parseClaudeOAuthUsageResponse(payload, nowMs);
    const intervalMs = isActive
      ? ACCOUNT_QUOTA_POLL_DEFAULTS.activeIntervalMs
      : ACCOUNT_QUOTA_POLL_DEFAULTS.idleIntervalMs;
    const nextAt = new Date(nowMs + intervalMs).toISOString();
    const resets: { "5h"?: string; "7d"?: string } = {};
    for (const win of windows) {
      if (win.windowMinutes === 300) resets["5h"] = win.resetsAt;
      else if (win.windowMinutes === 10080) resets["7d"] = win.resetsAt;
    }

    if (windows.length > 0) {
      const event: AgentQuotaEvent = {
        kind: "agent.quota",
        eventId: buildQuotaEventId(profile.accountRef, nowIso, windows),
        sessionId: `acct:${profile.accountRef}`,
        at: nowIso,
        tool: "claude-code",
        accountRef: profile.accountRef,
        windows,
      };
      await appendEvent(event, resolveEventLogPathContext(dir));
    }

    remember(profile.accountRef, {
      lastPolledAt: nowIso,
      nextAllowedPollAt: nextAt,
      backoffCount: 0,
      lastStatus: "ok",
      lastErrorCode: null,
      lastKnownResetsAt: resets,
    });
    outcomes.push({
      accountRef: profile.accountRef,
      label: profile.label,
      status: "ok",
      polled: true,
      emittedWindows: windows.length,
      nextAllowedPollAt: nextAt,
    });
  }

  return outcomes;
}
