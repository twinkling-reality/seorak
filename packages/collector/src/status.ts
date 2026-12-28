/**
 * status.ts — `seorak status`: the ✓/✗ checklist answering
 * "is it actually working?", extracted from cli.ts so the checklist assembly is
 * a PURE, unit-tested function instead of untested console glue (the two P0s
 * this surface shipped with — probing the wrong worker URL and probing an
 * owner-locked worker without its token — both lived in that glue).
 *
 * Contract:
 *   - Worker URL + access token resolve through worker-url.ts `resolveTargets`,
 *     the SAME path the live session uses. `--worker-url` and SEORAK_WORKER_URL
 *     now work here exactly as they do for `seorak`.
 *   - Three glyph tiers, one meaning each: ✓ a passing critical check, ✘ a
 *     failing critical check (these decide the exit code), • informational.
 *   - Every ✘ carries its remedy in the same line.
 *   - Exit 0 iff no line carries ✘. `ok` at the end of `buildStatusReport` lists
 *     every condition: besides hooks, service, worker and daemon also shipping,
 *     capture gaps, settings and history that cannot be used, and an old daemon.
 *     Heartbeat-absent, events-log staleness, and the codex line never fail the
 *     exit code; they are reported for the eye, not for CI.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { collectorVersion } from "./package-layout.ts";
import { homedir, platform } from "node:os";
import {
  bearerHeader,
  parseEventIngestErrorResponse,
  seorakRoutes,
  type AccountProfileAgent,
} from "@seorak/types";
import type { ManagedSyncCoverage, ManagedSyncErrorReason } from "@seorak/types/data-plane";
import { readAccountProfiles } from "./accounts/read.ts";
import { antigravityRoots, antigravityTailEnabled } from "./antigravity-tailer.ts";
import {
  readCaptureFailure,
  type CaptureFailureRead,
  type CaptureFailureReason,
} from "./capture-failure.ts";
import {
  CODEX_EXTRA_DIRS_ENV,
  codexRootEntries,
  codexTailEnabled,
  expandCodexRootEntry,
  unknownCodexItems,
} from "./codex-tailer.ts";
import { realPath } from "./accounts/hook-files.ts";
import { shellQuoteIfNeeded } from "./accounts/types.ts";
import {
  collectorCaptureState,
  daemonLeaseTakenAtMs,
  resolveCollectorLifecyclePaths,
} from "./collector-lifecycle.ts";
import { loadSavedConnection } from "./connection.ts";
import { hookCaptureEnabled } from "./hook-capture.ts";
import {
  readCurrentEventRejections,
  type CurrentEventRejections,
} from "./event-rejections.ts";
import {
  CURSOR_SEORAK_EVENTS,
  GEMINI_SEORAK_EVENTS,
  defaultCursorHooksPath,
  defaultGeminiSettingsPath,
  defaultSettingsPath,
  presentCursorEvents,
  presentEvents,
  claudeCodeVersionFor,
  defaultHookFiles,
  hookFileProblem,
  inspectProfileHooks,
  presentGeminiEvents,
  profileHookFiles,
  seorakHookPaths,
  settingsRemedy,
} from "./install.ts";
import { BINARY_INVOCATION, currentCollectorInvocation } from "./invocation.ts";
import { parseJsonText } from "./json-text.ts";
import { launchdServiceLoaded, servicedDaemonProgram } from "./launchd.ts";
import { openCodeDatabasePath, openCodeTailEnabled } from "./opencode-tailer.ts";
import {
  ACTIONS_LAUNCHD_LABEL,
  LAUNCHD_LABEL,
  actionsLaunchAgentPlistPath,
  collectorDir,
  eventsLogPath,
  heartbeatPath,
  launchAgentPlistPath,
  localHistoryDatabasePath,
} from "./paths.ts";
import { readBeat } from "./heartbeat.ts";
import { creditFilesOnHold, owedRecords, unwritableCreditFiles } from "./repo-sweep.ts";
import {
  readShippingStatus,
  type ShippingStatusRead,
} from "./shipping-status.ts";
import { localHistoryLacksWal, localHistoryState, NEWER_HISTORY } from "./local-store/schema.ts";
import { daemonRuns } from "./other-install.ts";
import { DEFAULT_LOCAL_PLANE_PORT } from "./local-plane-defaults.ts";
import { skippedRepositoriesNote } from "./resources/skipped.ts";
import { unusableSettingsFiles, type UnusableSettingsFile } from "./local-plane/settings.ts";
import {
  hasWorkerConnection,
  resolveIngestToken,
  resolveTargets,
  servicePlistEnv,
} from "./worker-url.ts";

/** The port the daemon serves the loopback plane on, so status names the same
 *  URL the daemon logs. */
function localPlanePort(): number {
  const raw = Number.parseInt(process.env.SEORAK_LOCAL_PLANE_PORT ?? "", 10);
  return Number.isSafeInteger(raw) && raw >= 1 && raw <= 65_535
    ? raw
    : DEFAULT_LOCAL_PLANE_PORT;
}

/** Consider the events log "stale" past this age (the daemon flushes far more
 *  often, so a fresh-but-old mtime means nothing has been captured lately). */
export const EVENTS_LOG_STALE_MS = 24 * 60 * 60 * 1000;
/** Consider the daemon heartbeat "stale" past this age (FOLLOW-UP #4). The daemon
 *  beats every 30s, so 90s tolerates two missed ticks before status calls it
 *  wedged — long enough to avoid a false alarm, short enough to catch a real hang. */
export const HEARTBEAT_STALE_MS = 90 * 1000;

// ---------------------------------------------------------------------------
// PURE evaluators (unit-tested directly)
// ---------------------------------------------------------------------------

export interface HookCheck {
  ok: boolean;
  present: string[];
  missing: string[];
}

/**
 * evaluateHooks: PURE. Given a parsed settings object (or null), report which of
 * the Seorak events are present. ok only when every one is bound: a file that
 * misses one (e.g. PostToolUseFailure) reports ok=false and names the gap. One
 * that this version of Claude Code does not know is not missing.
 */
export function evaluateHooks(settings: unknown, claudeCodeVersion: string | null = null): HookCheck {
  const { present, missing } = presentEvents(settings ?? {}, claudeCodeVersion);
  return { ok: missing.length === 0, present, missing };
}

export interface ServiceCheck {
  ok: boolean;
  plistPresent: boolean;
  loaded: boolean;
  /** Set when the platform has no launchd service path (non-macOS). */
  unsupported: boolean;
}

/**
 * evaluateService — PURE. Given the plist-present flag and the launchctl-loaded
 * flag, decide whether the background service is healthy. On a non-macOS platform
 * (`supported=false`) the service is N/A, so ok=true (the user runs `seorak start`
 * in the foreground instead — it is not a failure).
 */
export function evaluateService(plistPresent: boolean, loaded: boolean, supported = true): ServiceCheck {
  if (!supported) {
    return { ok: true, plistPresent, loaded, unsupported: true };
  }
  return { ok: plistPresent && loaded, plistPresent, loaded, unsupported: false };
}

export interface EventsLogCheck {
  ok: boolean;
  present: boolean;
  fresh: boolean;
  ageMs: number | null;
  /** Set when something that is not a file stands where the log belongs. */
  blockedPath?: string;
}

/**
 * evaluateEventsLog — PURE. Given the log's mtime (ms, or null when absent) and
 * "now", report present + fresh (modified within EVENTS_LOG_STALE_MS). A missing
 * log is not-ok; a present-but-stale log is present-but-not-fresh (ok=false) so
 * status can say "no events captured recently". Informational either way — a
 * quiet week is not a broken install.
 */
export function evaluateEventsLog(mtimeMs: number | null, nowMs: number, staleMs = EVENTS_LOG_STALE_MS): EventsLogCheck {
  if (mtimeMs === null) {
    return { ok: false, present: false, fresh: false, ageMs: null };
  }
  const ageMs = nowMs - mtimeMs;
  const fresh = ageMs <= staleMs;
  return { ok: fresh, present: true, fresh, ageMs };
}

export interface HeartbeatCheck {
  ok: boolean;
  present: boolean;
  fresh: boolean;
  ageMs: number | null;
  /** How much of an older log the daemon has imported, while it does so. */
  importedPercent?: number;
  /** The daemon could not open the port of the dashboard, so nothing of Seorak answers there. */
  dashboardIsDown?: boolean;
}

/**
 * evaluateHeartbeat — PURE (FOLLOW-UP #4). Given the heartbeat's written epoch-ms
 * (or null when absent) and "now", report present + fresh (beaten within
 * HEARTBEAT_STALE_MS). This is the REAL daemon-liveness signal: launchd's KeepAlive
 * restarts only on process EXIT, so a loaded-but-hung daemon shows a STALE
 * heartbeat (present, not fresh → ok=false), distinct from a never-started daemon
 * (absent → ok=false) and a healthy one (fresh → ok=true). A future-dated beat
 * (clock skew) reads as fresh rather than failing.
 */
export function evaluateHeartbeat(writtenMs: number | null, nowMs: number, staleMs = HEARTBEAT_STALE_MS): HeartbeatCheck {
  if (writtenMs === null) {
    return { ok: false, present: false, fresh: false, ageMs: null };
  }
  const ageMs = nowMs - writtenMs;
  const fresh = ageMs <= staleMs;
  return { ok: fresh, present: true, fresh, ageMs };
}

/**
 * isDaemonWedged — PURE (FOLLOW-UP #4 review fixup). A loaded launchd service whose
 * heartbeat is PRESENT-BUT-STALE is genuinely hung (launchd reports it "loaded"
 * while it hangs) → wedged. An ABSENT heartbeat is NOT wedged: a just-loaded daemon
 * hasn't written its first beat yet (a race right after `seorak setup`), so absent
 * reads as "still starting", reported but never failing the exit code. On a
 * platform with no launchd (foreground), the heartbeat is informational only.
 */
export function isDaemonWedged(service: ServiceCheck, heartbeat: HeartbeatCheck): boolean {
  return !service.unsupported && service.loaded && heartbeat.present && !heartbeat.fresh;
}

export type CaptureSwitch = "on" | "off";

/**
 * evaluateCaptureSwitch: PURE. `SEORAK_CAPTURE=0` makes every installed hook
 * exit having recorded nothing, which looks identical to a broken install: the
 * hooks line still says all are bound, the events log just stops growing. So the
 * checklist says it out loud, the same way it says the Codex tailer is off.
 *
 * Reported for the eye, never for the exit code: refusing to capture is a thing
 * someone asked for, not a fault. Only the "off" state prints, because the ✓/•
 * lines around it already describe a capturing install and a permanent
 * an always-on "capture" line would say nothing the reader did not have.
 *
 * Honest about its reach: this reads the environment of THIS process, so it
 * answers for the shell you typed the command in. A program that sets the
 * variable only for the agents it spawns is invisible here, correctly, because
 * it has not turned off capture for your own sessions.
 */
export function evaluateCaptureSwitch(enabled: boolean): CaptureSwitch {
  return enabled ? "on" : "off";
}

/** What `collectorCaptureState` found in the record that a purge keeps. */
export type CaptureState = ReturnType<typeof collectorCaptureState>;

export type CodexState = "tailing" | "off" | "no-root";

/** evaluateCodex — PURE. The tailer is invisible plumbing (default on, kill
 *  switch SEORAK_CODEX=0), so status states which of the three worlds this
 *  machine is in. Always informational: an absent ~/.codex is not a failure. */
export function evaluateCodex(enabled: boolean, rootExists: boolean): CodexState {
  if (!enabled) return "off";
  return rootExists ? "tailing" : "no-root";
}

export interface AntigravityCheck {
  state: CodexState;
  roots: string[];
}

export function evaluateAntigravity(
  enabled: boolean,
  detectedRoots: readonly string[],
): AntigravityCheck {
  if (!enabled) return { state: "off", roots: [...detectedRoots] };
  return {
    state: detectedRoots.length > 0 ? "tailing" : "no-root",
    roots: [...detectedRoots],
  };
}

export function evaluateOpenCode(enabled: boolean, dbExists: boolean): CodexState {
  if (!enabled) return "off";
  return dbExists ? "tailing" : "no-root";
}

export interface SecondaryHookAgentCheck {
  state: "not-detected" | "invalid-json" | "bound" | "unbound";
  present: string[];
  missing: string[];
  settingsPath: string;
}

export function evaluateGeminiHooks(
  dirExists: boolean,
  settings: Record<string, unknown> | null,
  settingsPath: string,
): SecondaryHookAgentCheck {
  if (!dirExists) {
    return {
      state: "not-detected",
      present: [],
      missing: [...GEMINI_SEORAK_EVENTS],
      settingsPath,
    };
  }
  if (settings === null) {
    return {
      state: "invalid-json",
      present: [],
      missing: [...GEMINI_SEORAK_EVENTS],
      settingsPath,
    };
  }
  const { present, missing } = presentGeminiEvents(settings);
  return {
    state: missing.length === 0 ? "bound" : "unbound",
    present,
    missing,
    settingsPath,
  };
}

export function evaluateCursorHooks(
  dirExists: boolean,
  config: Record<string, unknown> | null,
  settingsPath: string,
): SecondaryHookAgentCheck {
  if (!dirExists) {
    return {
      state: "not-detected",
      present: [],
      missing: [...CURSOR_SEORAK_EVENTS],
      settingsPath,
    };
  }
  if (config === null) {
    return {
      state: "invalid-json",
      present: [],
      missing: [...CURSOR_SEORAK_EVENTS],
      settingsPath,
    };
  }
  const { present, missing } = presentCursorEvents(config);
  return {
    state: missing.length === 0 ? "bound" : "unbound",
    present,
    missing,
    settingsPath,
  };
}

export interface WorkerProbe {
  ok: boolean;
  status?: number;
  /** The worker answered, but rejected the (missing or wrong) access token. A
   *  distinct state from unreachable: the network is fine, the key is not. */
  authRejected: boolean;
  error?: string;
}

/** Human age like "42s" / "3m" / "5h" / "2d". */
export function formatAge(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

// ---------------------------------------------------------------------------
// The probe (impure, fetch injectable for tests)
// ---------------------------------------------------------------------------

/** Whether a data plane wrote this 501, and not some other server at the address. */
async function namesUnservedSurface(res: Response): Promise<boolean> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return body?.error === "surface unavailable on this data plane";
}

/** Probe <workerUrl>/live with the SAME auth the board sends, so status
 *  proves the actual read path. /live (the KV head the session polls every 3s)
 *  rather than /overview: it exercises the same read gate but answers in
 *  milliseconds, where a cold /overview build is legitimately multi-second and
 *  made the probe's timeout fire on a perfectly healthy worker. Never throws.
 *  A 401/403 reports authRejected (reachable but locked) rather than the
 *  misleading "unreachable". */
export async function probeWorker(
  workerUrl: string,
  token?: string,
  fetchFn: typeof fetch = fetch,
): Promise<WorkerProbe> {
  const url = `${workerUrl.replace(/\/$/, "")}${seorakRoutes.live()}`;
  const timeoutMs = 8000;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        signal: controller.signal,
        headers: bearerHeader(token),
      });
      // A managed home that holds summaries has no live view. It says so only to a key it knows.
      if (res.ok || (res.status === 501 && (await namesUnservedSurface(res)))) {
        return { ok: true, status: res.status, authRejected: false };
      }
      return { ok: false, status: res.status, authRejected: res.status === 401 || res.status === 403 };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    const e = err as Error;
    const message = e.name === "AbortError" ? `timed out after ${timeoutMs / 1000}s` : e.message;
    return { ok: false, authRejected: false, error: message };
  }
}

/**
 * Prove that POST /events accepts the configured ingest authority without
 * writing product data. Authentication runs before request parsing; once
 * authorized, the deliberately incomplete v1 batch must reach Seorak's closed
 * parser and return its exact `invalid_batch` response. Everything else fails
 * closed, including a surprising 2xx.
 */
export async function probeWorkerIngestAuthority(
  workerUrl: string,
  token?: string,
  fetchFn: typeof fetch = fetch,
): Promise<WorkerProbe> {
  const url = `${workerUrl.replace(/\/$/, "")}${seorakRoutes.events()}`;
  const timeoutMs = 8000;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          ...bearerHeader(token),
        },
        body: '{"schemaVersion":1}',
      });
      if (res.status === 400) {
        const parsed = parseEventIngestErrorResponse(
          await res.json().catch(() => null),
        );
        if (parsed?.code === "invalid_batch") {
          return { ok: true, status: res.status, authRejected: false };
        }
      }
      return {
        ok: false,
        status: res.status,
        authRejected: res.status === 401 || res.status === 403,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    const e = err as Error;
    const message =
      e.name === "AbortError"
        ? `timed out after ${timeoutMs / 1000}s`
        : e.message;
    return { ok: false, authRejected: false, error: message };
  }
}

// ---------------------------------------------------------------------------
// The report (PURE — the whole checklist as data in, lines + verdict out)
// ---------------------------------------------------------------------------

export interface StatusReportInput {
  nowMs: number;
  activeHome?: { name: string; kind: "personal" | "workspace" };
  settingsPath: string;
  /** false when the settings file exists but is not parseable JSON. */
  settingsValid: boolean;
  /** What to do with that file. */
  settingsRemedy?: string;
  hooks: HookCheck;
  /** Bound Seorak scripts whose file no longer exists (moved checkout). */
  staleHookPaths: Array<{ event: string; path: string }>;
  /**
   * Bound Seorak scripts that exist but belong to a DIFFERENT install than the
   * one the service runs. Version-scoped runtime directories made this possible:
   * the previous version's hook scripts are still on disk after an upgrade, so
   * an existence check alone reports all of them healthy while capture is split across
   * two builds. Optional so a caller built before this field keeps compiling.
   */
  skewedHookPaths?: Array<{ event: string; path: string }>;
  /**
   * Bound hooks that cannot run, or not to their end, in any settings file:
   * the default ones and those of the connected accounts. Optional so a caller
   * built before this field keeps compiling.
   */
  hookProblems?: readonly HookProblem[];
  /** Connected accounts that lack hooks of their agent. */
  unboundAccounts?: readonly UnboundAccount[];
  /**
   * Whether `SEORAK_CAPTURE` leaves the installed hooks free to record in this
   * environment. Optional so a caller built before this field keeps compiling,
   * and absent reads as "on", which prints nothing.
   */
  captureSwitch?: CaptureSwitch;
  /**
   * Whether a purge keeps the hooks from recording, which leaves no other trace:
   * they end quietly. Optional so a caller built before this field keeps
   * compiling, and absent reads as "active", which prints nothing.
   */
  captureState?: CaptureState;
  /**
   * The state folder, when SQLite keeps the history there without a write-ahead
   * log. Optional so a caller built before this field keeps compiling.
   */
  folderWithoutWal?: string | null;
  /** Whether a newer Seorak upgraded the history. Optional for the same reason. */
  historyIsNewer?: boolean;
  /** Settings files the collector cannot use. Optional for the same reason. */
  unusableSettings?: UnusableSettingsFile[];
  /** Files that the credit for commits waits for. Optional for the same reason. */
  unreadableCredit?: string[];
  /** The same for a file that a newer version wrote. */
  newerCredit?: string[];
  /** And that nothing can be written to, or in. */
  unwritableCredit?: string[];
  /** How many sessions have credit that waits for those. */
  waitingCredit?: number;
  service: ServiceCheck;
  /** On-demand reclaim runner LaunchAgent (`app.seorak.actions`); optional for callers built before U7f. */
  actionsService?: ServiceCheck;
  actionsLabel?: string;
  /** What the last resource scan could not look into (resources/skipped.ts). Optional for the same reason. */
  skippedRepositories?: string | null;
  /** Optional so a caller built before this field keeps compiling; absent simply
   *  prints no runtime line. */
  runtime?: RuntimeCheck;
  platformName: string;
  label: string;
  heartbeat: HeartbeatCheck;
  /** Whether the daemon holds its lease now. The heartbeat file outlives it. */
  daemonRuns?: boolean;
  /** The daemon took its lease so recently that an old heartbeat is that of the one before. */
  daemonStarting?: boolean;
  /** The files of the service were replaced after its daemon started. */
  daemonOutdated?: boolean;
  /** Whether there is a local history yet. */
  hasHistory?: boolean;
  /**
   * Whether this install was explicitly pointed at a worker. A local-only
   * install is a HEALTHY install, not an incomplete one: Free is complete from
   * the machine's own record, so worker reachability is reported (and can fail
   * the exit code) only for an install that asked for a connection.
   */
  connected: boolean;
  workerUrl: string;
  /** Null on a local-only install, where there is nothing to probe. */
  worker: WorkerProbe | null;
  ingest: WorkerProbe | null;
  /**
   * How THIS reader runs Seorak — `seorak` for an install on PATH, `npx …` for
   * an npx on-ramp that put nothing there. Optional so a caller built before
   * this field keeps compiling, defaulting to the binary form.
   */
  invocation?: string;
  /** Where the primary dashboard reads from on this machine. */
  localPlaneUrl: string;
  shipping: ShippingStatusRead;
  /** What the managed copy covers, when managed sync delivers. Null when unreadable. */
  managedCoverage?: Pick<ManagedSyncCoverage, "state" | "backlog" | "lastError"> | null | undefined;
  /** The connected home is not the one that holds the managed copy of this computer. */
  syncsWithAnotherHome?: boolean;
  /** The archive key, when it is damaged and managed sync stopped at it. */
  damagedArchiveKey?: string | null;
  /** When a new archive key was made though archives had been sent with another. */
  archiveKeyReplacedAt?: string | null;
  rejections: CurrentEventRejections;
  captureFailure: CaptureFailureRead;
  events: EventsLogCheck;
  codex: CodexState;
  codexRoot: string;
  /** Each extra Codex root entry (SEORAK_CODEX_EXTRA_DIRS, as the daemon runs
   *  with it) and how many concrete roots it names right now. Absent or empty
   *  when the setting is not set. */
  codexExtras?: readonly { entry: string; roots: number }[];
  /** Kinds of transcript items that this build does not know, with their number of rows. */
  codexUnknownItems?: Readonly<Record<string, number>>;
  antigravity?: AntigravityCheck;
  geminiCli?: SecondaryHookAgentCheck;
  cursor?: SecondaryHookAgentCheck;
  opencode?: CodexState;
  opencodeDbPath?: string;
}

export interface UnboundAccount {
  account: string;
  bound: number;
  expected: number;
  /** The folder of the profile when it was deleted. Setup does not make it again. */
  deletedDir?: string;
}

export interface HookProblem {
  agent: AccountProfileAgent;
  /** The label of the connected account, null for the agent's default settings. */
  account: string | null;
  problem: string;
}

export interface StatusReport {
  lines: string[];
  ok: boolean;
}

const CAPTURE_FAILURE_COPY: Record<
  CaptureFailureReason,
  { gap: string; remedy: string }
> = {
  "event-log-lock-timeout": {
    gap: "were not recorded after event-log contention",
    remedy: "Fix the competing writer",
  },
  "hook-lease-failed": {
    gap: "were not recorded because the hook could not register with the collector",
    remedy: "Check the permissions and free space of the collector and lifecycle directories",
  },
  // The history commits first, so a hook can still fail with its event stored.
  "hook-failed": {
    gap: "may be missing from the history or the event log because a hook failed",
    remedy: "Check the hook's error output, and the permissions and free space of the collector directory",
  },
};

/** What does not work while the collector cannot use a settings file, by its name. */
const UNUSABLE_SETTINGS_COPY: Record<string, string> = {
  "capture.json":
    "hooks run with every capture switch off, and the dashboard cannot save settings",
  "chat-config.json":
    "Ask answers without your model, and the dashboard cannot save its settings",
};

/**
 * buildStatusReport — PURE. Assembles the full checklist (including the verdict
 * line) from evaluated checks. Glyph contract: ✓/✘ are the critical checks that
 * decide `ok` (and the exit code); • lines are informational and never fail it.
 */
export function buildStatusReport(input: StatusReportInput): StatusReport {
  const lines: string[] = [];
  const totalEvents = input.hooks.present.length + input.hooks.missing.length;
  // Every remedy below has to name a command this reader can type. An npx
  // on-ramp installs nothing on PATH, so a hardcoded `seorak …` was a dead end
  // for precisely the install most likely to need the checklist.
  const cmd = input.invocation ?? BINARY_INVOCATION;

  if (input.activeHome) {
    lines.push(
      `• home: ${input.activeHome.name} (${input.activeHome.kind === "workspace" ? "Shared workspace" : "Personal"})`,
    );
  }

  // A text that ends in a full stop has said what to do already.
  const advised = (problem: string) =>
    problem.endsWith(".") ? problem : `${problem}. Run \`${cmd} setup\` to repair it.`;
  const problemOf = (agent: AccountProfileAgent) =>
    input.hookProblems?.find((entry) => entry.agent === agent && entry.account === null)?.problem;

  // hooks (critical): valid JSON, all bound, none that cannot run.
  let hooksOk = false;
  if (!input.settingsValid) {
    lines.push(`✘ hooks: ${input.settingsPath} is not valid JSON; ${input.settingsRemedy ?? "fix or move it"}, then run \`${cmd} setup\`.`);
  } else if (!input.hooks.ok) {
    const missing = input.hooks.missing.join(", ");
    const pronoun = input.hooks.missing.length === 1 ? "it" : "them";
    lines.push(`✘ hooks: ${input.hooks.present.length}/${totalEvents} bound (missing ${missing}). Run \`${cmd} setup\` to add ${pronoun}.`);
  } else if (input.staleHookPaths.length > 0) {
    const stalePath = input.staleHookPaths[0]!.path;
    lines.push(`✘ hooks: ${totalEvents}/${totalEvents} bound, but they point at a missing checkout (${stalePath}). Run \`${cmd} setup\` from the current checkout to re-point them.`);
  } else if (problemOf("claude-code") !== undefined) {
    lines.push(
      `✘ hooks: ${totalEvents}/${totalEvents} bound, but ${advised(problemOf("claude-code")!)}`,
    );
  } else if (input.skewedHookPaths && input.skewedHookPaths.length > 0) {
    // Bound, present, and WRONG: the scripts exist, but they belong to a build
    // the service is not running. Capture is split until setup re-points them.
    const skewed = input.skewedHookPaths[0]!.path;
    lines.push(
      `✘ hooks: ${totalEvents}/${totalEvents} bound, but they run a different install than the service (${skewed}). Run \`${cmd} setup\` to re-point them.`,
    );
  } else {
    hooksOk = true;
    lines.push(`✓ hooks: ${totalEvents}/${totalEvents} bound`);
  }

  // Bound hooks that have been told to record nothing (informational). It goes
  // directly under the hooks line because it is the qualifier on it: all are
  // installed AND all will decline.
  if (input.captureSwitch === "off") {
    lines.push(
      "• capture: off (SEORAK_CAPTURE=0 in this environment). The hooks stay bound and record nothing while it is set; unset it to capture again.",
    );
  }

  const captureState = input.captureState ?? "active";
  if (captureState === "purging") {
    lines.push(
      `✘ capture: off, because a purge began and did not finish. Every hook drops its event. Run \`${cmd} uninstall --purge\` to finish it, then \`${cmd} setup\` to capture again.`,
    );
  } else if (captureState === "purged") {
    lines.push(`✘ capture: off since the last purge. Run \`${cmd} setup\` to capture again.`);
  } else if (captureState === "unreadable") {
    lines.push(
      "✘ capture: the collector's lifecycle record cannot be read, so hooks record nothing. Check the permissions of the lifecycle directory (~/.config/seorak/collector-lifecycle, or SEORAK_CONTROL_DIR).",
    );
  }

  // service (critical on mac, N/A elsewhere)
  if (input.service.unsupported) {
    lines.push(`• service: N/A on ${input.platformName} (run \`${cmd} start --foreground\`)`);
  } else if (input.service.ok) {
    lines.push(`✓ service: launchd loaded (${input.label})`);
  } else if (!input.service.plistPresent) {
    lines.push(`✘ service: not installed. Run \`${cmd} setup\`.`);
  } else {
    lines.push(`✘ service: installed but not loaded. Run \`${cmd} start\`.`);
  }

  // on-demand actions runner (informational; does not fail status exit code)
  if (input.actionsService) {
    const actionsLabel = input.actionsLabel ?? ACTIONS_LAUNCHD_LABEL;
    if (input.actionsService.unsupported) {
      lines.push(`• actions: N/A on ${input.platformName} (run \`${cmd} reclaim run\`)`);
    } else if (input.actionsService.ok) {
      lines.push(`✓ actions: launchd loaded (${actionsLabel})`);
    } else if (!input.actionsService.plistPresent) {
      lines.push(`• actions: not installed. Run \`${cmd} setup\` to enable on-demand reclaim.`);
    } else {
      lines.push(`• actions: installed but not loaded. Run \`${cmd} start\` or \`${cmd} setup\` to load it.`);
    }
  }

  if (input.skippedRepositories) lines.push(`• resources: ${input.skippedRepositories}`);

  // Which build the service actually runs. The CLI and the daemon are separate
  // installs and can silently disagree; saying so costs one line and saves
  // reading source that the running build does not contain.
  if (input.runtime && input.runtime.daemonPath !== null) {
    const version = input.runtime.daemonVersion ?? "unknown version";
    if (input.runtime.ephemeral) {
      lines.push(
        `✘ runtime: daemon ${version} runs from a temporary directory that may be deleted: ${input.runtime.daemonPath}. Reinstall it somewhere durable.`,
      );
    } else if (
      input.runtime.daemonVersion !== null &&
      input.runtime.daemonVersion !== input.runtime.cliVersion
    ) {
      lines.push(
        `• runtime: daemon ${version} differs from this CLI ${input.runtime.cliVersion} (${input.runtime.daemonPath})`,
      );
    } else {
      lines.push(`• runtime: daemon ${version} (${input.runtime.daemonPath})`);
    }
  }

  // daemon liveness (heartbeat): wedged is critical, the rest informational.
  const starting = input.daemonStarting === true && !input.heartbeat.fresh;
  const wedged = !starting && isDaemonWedged(input.service, input.heartbeat);
  const outdated = input.daemonOutdated === true && input.service.ok;
  const importing =
    input.heartbeat.fresh && input.daemonRuns !== false && input.heartbeat.importedPercent !== undefined;
  if (outdated) {
    lines.push(`✘ daemon: started before Seorak was updated, so the older version still runs. Run \`${cmd} restart\`.`);
  } else if (!input.heartbeat.present) {
    lines.push(`• daemon: no heartbeat yet (it appears within 30s of the daemon starting)`);
  } else if (starting) {
    lines.push("• daemon: starting, it reads the event log first");
  } else if (input.heartbeat.fresh && input.daemonRuns === false) {
    lines.push(`• daemon: not running (last heartbeat ${formatAge(input.heartbeat.ageMs!)} ago)`);
  } else if (importing) {
    lines.push(
      `✓ daemon: alive, importing earlier events, ${input.heartbeat.importedPercent} % done (heartbeat ${formatAge(input.heartbeat.ageMs!)} ago)`,
    );
  } else if (input.heartbeat.fresh) {
    lines.push(`✓ daemon: alive (heartbeat ${formatAge(input.heartbeat.ageMs!)} ago)`);
  } else if (wedged) {
    lines.push(`✘ daemon: heartbeat stale (last beat ${formatAge(input.heartbeat.ageMs!)} ago); likely wedged. Restart with \`launchctl kickstart -k gui/$(id -u)/${input.label}\`.`);
  } else {
    lines.push(`• daemon: heartbeat stale (last beat ${formatAge(input.heartbeat.ageMs!)} ago); the daemon does not look like it is running.`);
  }

  // The local record is the product on this machine, connected or not.
  const historyIsNewer = input.historyIsNewer ?? false;
  if (historyIsNewer) lines.push(`✘ history: ${NEWER_HISTORY} Until then nothing is recorded.`);
  else lines.push(
    importing
      ? "• local: new events are stored on this machine; the dashboard opens when the import is done"
      : input.hasHistory === false
        ? "• local: no history on this machine yet"
        : input.daemonRuns === false && input.heartbeat.importedPercent !== undefined
          ? "• local: part of the earlier events is not in the history yet. The daemon goes on with them when it runs"
          : input.daemonRuns === false
            ? `• local: complete history on this machine. The daemon serves the dashboard, at ${input.localPlaneUrl}, while it runs`
            : input.heartbeat.fresh && input.heartbeat.dashboardIsDown === true
              ? `• local: complete history on this machine. The dashboard is not up: the daemon could not open port ${new URL(input.localPlaneUrl).port}. When another program uses that port, the daemon opens it as soon as it is free`
              : `• local: complete history on this machine, dashboard at ${input.localPlaneUrl}`,
  );

  // worker reads and ingest are critical ONLY for an install that opted into a
  // connection. A local-only install reports the absence informationally.
  const worker = input.worker;
  const ingest = input.ingest;
  let connectionOk = true;
  if (!input.connected || worker === null || ingest === null) {
    lines.push(
      `• connection: none configured. Run \`${cmd} login\`, or \`${cmd} setup --worker-url URL\` for a worker you operate.`,
    );
  } else {
    if (worker.ok) {
      lines.push(`✓ worker reads: ${input.workerUrl} reachable`);
    } else if (worker.authRejected) {
      connectionOk = false;
      lines.push(`✘ worker reads: ${input.workerUrl} answered ${worker.status}: no valid read authority is set. Set SEORAK_READ_KEY, or re-run \`${cmd} setup\` with --read-key.`);
    } else {
      connectionOk = false;
      const why = worker.error ?? `HTTP ${worker.status}`;
      lines.push(`✘ worker reads: ${input.workerUrl} unreachable (${why}). Check the URL, or point me with --worker-url / SEORAK_WORKER_URL.`);
    }

    // The credential reached the closed event parser, but the deliberately
    // invalid probe could not persist product data.
    if (ingest.ok) {
      lines.push("✓ worker ingest: authority accepted");
    } else if (ingest.authRejected) {
      connectionOk = false;
      lines.push(
        `✘ worker ingest: worker answered ${ingest.status}: no valid ingest authority is set. Set SEORAK_INGEST_KEY, or re-run \`${cmd} setup\` with --ingest-key.`,
      );
    } else {
      connectionOk = false;
      const why = ingest.error ?? `HTTP ${ingest.status}`;
      lines.push(
        `✘ worker ingest: authority could not be verified (${why}). Check the worker and ingest configuration.`,
      );
    }
  }

  // Durable event delivery. A transient retry is visible but not yet a failed
  // install; a permanent 4xx or corrupt status contract is critical.
  let shippingOk = true;
  if (input.shipping.kind === "missing") {
    lines.push(
      input.connected
        ? "• shipping: no delivery attempt recorded yet"
        : "• shipping: nothing to ship, capture stays on this machine",
    );
  } else if (input.shipping.kind === "invalid") {
    shippingOk = false;
    lines.push(
      "✘ shipping: local delivery status is invalid. Restart the collector to rebuild it.",
    );
  } else if (
    input.syncsWithAnotherHome === true &&
    (input.shipping.snapshot.state === "blocked" ||
      (input.shipping.snapshot.state === "caught-up" && input.shipping.snapshot.route === "managed"))
  ) {
    shippingOk = false;
    lines.push(
      `✘ shipping: this computer already syncs with another home, so nothing is sent to this one. Its history stays on this machine; \`${input.invocation ?? "seorak"} home\` lists the homes to switch back to.`,
    );
  } else if (
    input.damagedArchiveKey &&
    (input.shipping.snapshot.state === "blocked" ||
      (input.shipping.snapshot.state === "caught-up" && input.shipping.snapshot.route === "managed"))
  ) {
    shippingOk = false;
    lines.push(
      `✘ shipping: managed sync has stopped, because the archive key ${input.damagedArchiveKey} is damaged or cannot be read. Put it back from a backup. Without one, remove the file and a new key is made, but nothing opens the archives that were sent with the old one. The history on this machine is complete.`,
    );
  } else if (input.shipping.snapshot.state === "caught-up") {
    // "caught-up" means the cursor reached the end of the log, which is NOT the
    // same as "the worker has it". A local acknowledgement moves the cursor
    // without posting anything, so reporting a delivery here is how a total
    // outage read healthy for eight days. Only a route that left this machine
    // earns the delivered wording.
    const route = input.shipping.snapshot.route;
    if (route === "local") {
      lines.push(
        "• shipping: nothing delivered; complete history stays on this machine",
      );
    } else if (route === "managed") {
      const line = managedSyncLine(input.managedCoverage ?? null);
      shippingOk = !line.startsWith("✘");
      lines.push(line);
    } else {
      lines.push("✓ shipping: event backlog caught up");
    }
  } else if (stoppedManagedSync(input) !== null) {
    const line = stoppedManagedSync(input)!;
    shippingOk = !line.startsWith("✘");
    lines.push(line);
  } else if (input.shipping.snapshot.state === "retrying") {
    const waitMs = Math.max(
      0,
      Date.parse(input.shipping.snapshot.nextRetryAt) - input.nowMs,
    );
    const status =
      input.shipping.snapshot.httpStatus === undefined
        ? ""
        : ` after HTTP ${input.shipping.snapshot.httpStatus}`;
    lines.push(
      `• shipping: backlog retry in ${formatAge(waitMs)}${status}`,
    );
  } else {
    shippingOk = false;
    const status =
      input.shipping.snapshot.httpStatus === undefined
        ? ""
        : ` (HTTP ${input.shipping.snapshot.httpStatus})`;
    const retry =
      input.shipping.snapshot.nextRetryAt === undefined
        ? ""
        : ` The next slow recovery probe is due in ${formatAge(
            Math.max(
              0,
              Date.parse(input.shipping.snapshot.nextRetryAt) - input.nowMs,
            ),
          )}.`;
    const protocol = input.shipping.snapshot.protocol;
    if (protocol?.code === "unsupported_schema_version") {
      const incompatibility =
        protocol.workerAcceptedSchemaVersions === undefined
          ? `worker rejected collector event schema ${protocol.emittedSchemaVersion} and did not advertise accepted versions`
          : `collector emits event schema ${protocol.emittedSchemaVersion}, but worker accepts ${protocol.workerAcceptedSchemaVersions.join(", ")}`;
      lines.push(
        `✘ shipping: ${incompatibility}${status}.${retry} Upgrade the worker and collector to compatible releases.`,
      );
    } else if (protocol) {
      lines.push(
        `✘ shipping: worker rejected the event protocol (${protocol.code})${status}.${retry} Upgrade the worker and collector to compatible releases.`,
      );
    } else {
      lines.push(
        `✘ shipping: event backlog is blocked${status}.${retry} Check the ingest key and collector/worker versions.`,
      );
    }
  }

  if (input.archiveKeyReplacedAt) {
    lines.push(
      `• archive key: a new one was made at ${input.archiveKeyReplacedAt}, because the file of the old one was empty or gone. The archives sent before then open only with the old key. The history on this machine is complete.`,
    );
  }

  const captureContractOk =
    input.rejections.kind === "current" && input.rejections.count === 0;
  if (
    input.rejections.kind === "current" &&
    input.rejections.count === 0
  ) {
    lines.push(
      `• capture contract: no rejected records in current log generation ${input.rejections.generation}`,
    );
  } else if (input.rejections.kind === "unreadable") {
    lines.push(
      `✘ capture contract: the local rejection checkpoint for log generation ${input.rejections.generation} cannot be read. Check the collector directory permissions, then restart the collector.`,
    );
  } else {
    lines.push(
      `✘ capture contract: ${input.rejections.count} locally captured record(s) in current log generation ${input.rejections.generation} could not be validated. Your collector and @seorak/types event contract disagree; upgrade both or file these counts.`,
    );
  }

  const captureContinuityOk = input.captureFailure.kind === "missing";
  if (input.captureFailure.kind === "missing") {
    lines.push("• capture continuity: no hook capture gaps recorded");
  } else if (input.captureFailure.kind === "invalid") {
    lines.push(
      "✘ capture continuity: the local capture-failure marker is invalid. Check capture-failure.json and collector directory permissions before clearing it.",
    );
  } else {
    const { reason, recordedAt } = input.captureFailure.snapshot;
    const { gap, remedy: usual } = CAPTURE_FAILURE_COPY[reason];
    // Each hook fails on such a history, whatever the folder allows.
    const remedy =
      historyIsNewer && reason === "hook-failed" ? "Install the newest version and run its setup" : usual;
    lines.push(
      `✘ capture continuity: one or more hook events ${gap} (evidence recorded at ${recordedAt}). ${remedy}, then remove capture-failure.json after acknowledging the gap.`,
    );
  }

  // Without a write-ahead log one long read of the dashboard outlasts the time a
  // hook waits for the database, so this loses events and fails the run.
  const folderWithoutWal = input.folderWithoutWal ?? null;
  if (folderWithoutWal !== null) {
    lines.push(
      `✘ history: SQLite is not using its write-ahead log in ${folderWithoutWal}, so a long read can make a hook lose its event. Network volumes cause this: keep the state folder (SEORAK_DIR) on a local disk.`,
    );
  }

  // The dashboard's save fails on such a file, and does not say why.
  const unusableSettings = input.unusableSettings ?? [];
  for (const { path, state } of unusableSettings) {
    const meanwhile = UNUSABLE_SETTINGS_COPY[basename(path)] ?? "the dashboard cannot save settings";
    lines.push(
      `✘ settings: ${path} ${state === "damaged" ? "is damaged" : "cannot be read"}, so ${meanwhile}. ${
        state === "damaged"
          ? "Repair it, or delete it and choose your settings again"
          : "Check its owner and permissions"
      }`,
    );
  }

  const unreadableCredit = input.unreadableCredit ?? [];
  for (const path of unreadableCredit) {
    lines.push(
      `✘ credit: ${path} cannot be read, so new commits can go without credit until it can. Check its owner and permissions`,
    );
  }

  const newerCredit = input.newerCredit ?? [];
  for (const path of newerCredit) {
    lines.push(
      `✘ credit: ${path} is from a newer Seorak, so new commits go without credit. Install the newest version and run its setup`,
    );
  }

  const unwritableCredit = input.unwritableCredit ?? [];
  for (const path of unwritableCredit) {
    lines.push(
      `✘ credit: ${path} cannot be written, so new commits go without credit until it can. Check its owner and permissions`,
    );
  }
  if (unwritableCredit.length > 0 && input.waitingCredit) {
    const sessions = input.waitingCredit === 1 ? "1 session has" : `${input.waitingCredit} sessions have`;
    lines.push(`• credit: ${sessions} credit that is kept and waits for that`);
  }

  // codex (informational)
  if (input.codex === "tailing") {
    lines.push(`• codex: tailing ${input.codexRoot} (set SEORAK_CODEX=0 to turn off)`);
  } else if (input.codex === "off") {
    lines.push(`• codex: off (SEORAK_CODEX=0)`);
  } else {
    lines.push(`• codex: nothing at ${input.codexRoot} on this machine`);
  }
  if (input.codex !== "off") {
    for (const { entry, roots } of input.codexExtras ?? []) {
      if (entry.split("/").includes("*")) {
        lines.push(`• codex: also tailing ${entry} (${roots} home${roots === 1 ? "" : "s"} now)`);
      } else if (roots > 0) {
        lines.push(`• codex: also tailing ${entry}`);
      } else {
        lines.push(`• codex: also watching ${entry} (nothing there yet)`);
      }
    }
  }

  const unknownItems = Object.entries(input.codexUnknownItems ?? {}).sort();
  if (input.codex === "tailing" && unknownItems.length > 0) {
    const kinds = unknownItems.map(([kind, rows]) => `${kind} (${rows})`).join(", ");
    lines.push(
      `• codex: transcripts hold items this version of Seorak does not know and did not capture: ${kinds}. A newer Seorak may read them`,
    );
  }

  if (input.antigravity !== undefined) {
    if (input.antigravity.state === "tailing") {
      lines.push(
        `• antigravity: tailing ${input.antigravity.roots.join(", ")} (set SEORAK_ANTIGRAVITY=0 to turn off)`,
      );
    } else if (input.antigravity.state === "off") {
      lines.push("• antigravity: off (SEORAK_ANTIGRAVITY=0)");
    } else {
      lines.push("• antigravity: not detected on this machine");
    }
  }

  // Not bound is a choice that setup can undo. A file that cannot be read is not.
  let secondaryHooksOk = true;
  if (input.geminiCli !== undefined) {
    const geminiTotal = GEMINI_SEORAK_EVENTS.length;
    const problem = problemOf("gemini-cli");
    if (problem !== undefined && input.geminiCli.state !== "invalid-json") {
      secondaryHooksOk = false;
      lines.push(`✘ gemini-cli: ${advised(problem)}`);
    } else if (input.geminiCli.state === "bound") {
      lines.push(`• gemini-cli: ${input.geminiCli.present.length}/${geminiTotal} hooks bound`);
    } else if (input.geminiCli.state === "unbound") {
      lines.push(
        `• gemini-cli: ${input.geminiCli.present.length}/${geminiTotal} hooks bound (${input.geminiCli.settingsPath}). Run \`${cmd} setup\` to wire it.`,
      );
    } else if (input.geminiCli.state === "invalid-json") {
      secondaryHooksOk = false;
      lines.push(
        `✘ gemini-cli: ${problem === undefined ? `${input.geminiCli.settingsPath} is not valid JSON; fix or restore it first.` : advised(problem)}`,
      );
    } else {
      lines.push("• gemini-cli: not detected on this machine");
    }
  }

  if (input.cursor !== undefined) {
    const cursorTotal = CURSOR_SEORAK_EVENTS.length;
    const problem = problemOf("cursor");
    if (problem !== undefined && input.cursor.state !== "invalid-json") {
      secondaryHooksOk = false;
      lines.push(`✘ cursor: ${advised(problem)}`);
    } else if (input.cursor.state === "bound") {
      lines.push(`• cursor: ${input.cursor.present.length}/${cursorTotal} hooks bound`);
    } else if (input.cursor.state === "unbound") {
      lines.push(
        `• cursor: ${input.cursor.present.length}/${cursorTotal} hooks bound (${input.cursor.settingsPath}). Run \`${cmd} setup\` to wire it.`,
      );
    } else if (input.cursor.state === "invalid-json") {
      secondaryHooksOk = false;
      lines.push(
        `✘ cursor: ${problem === undefined ? `${input.cursor.settingsPath} is not valid JSON; fix or restore it first.` : advised(problem)}`,
      );
    } else {
      lines.push("• cursor: not detected on this machine");
    }
  }

  // Connecting one without its hooks is a choice too (`accounts add --no-hooks`).
  for (const { account, bound, expected, deletedDir } of input.unboundAccounts ?? []) {
    lines.push(
      deletedDir === undefined
        ? `• account "${account}": ${bound}/${expected} hooks bound. Run \`${cmd} setup\` to add them.`
        : `• account "${account}": ${deletedDir} does not exist. \`${cmd} accounts remove ${shellQuoteIfNeeded(account)}\` disconnects it.`,
    );
  }
  for (const { account, problem } of input.hookProblems ?? []) {
    if (account === null) continue;
    secondaryHooksOk = false;
    lines.push(`✘ account "${account}": ${advised(problem)}`);
  }

  if (input.opencode !== undefined) {
    const dbLabel = input.opencodeDbPath ?? "~/.local/share/opencode/opencode.db";
    if (input.opencode === "tailing") {
      lines.push(`• opencode: tailing ${dbLabel} (set SEORAK_OPENCODE=0 to turn off)`);
    } else if (input.opencode === "off") {
      lines.push("• opencode: off (SEORAK_OPENCODE=0)");
    } else {
      lines.push(`• opencode: nothing at ${dbLabel} on this machine`);
    }
  }

  // events log (informational: a quiet day is not a broken install, a blocked log is)
  if (input.events.blockedPath !== undefined) {
    lines.push(`✘ events: ${input.events.blockedPath} is not a file, so no event can be written to it. Move it away`);
  } else if (!input.events.present) {
    lines.push(`• events: no log yet (created on your first session)`);
  } else if (input.events.fresh) {
    lines.push(`✓ events: log fresh (last write ${formatAge(input.events.ageMs!)} ago)`);
  } else {
    lines.push(`• events: no writes in ${formatAge(input.events.ageMs!)} (nothing captured lately)`);
  }

  const ok =
    hooksOk &&
    captureState === "active" &&
    input.service.ok &&
    connectionOk &&
    shippingOk &&
    // A daemon in a directory the OS may reclaim is a capture outage waiting to
    // happen, so it fails the run rather than merely noting itself.
    !(input.runtime?.ephemeral ?? false) &&
    input.events.blockedPath === undefined &&
    captureContractOk &&
    captureContinuityOk &&
    folderWithoutWal === null &&
    !historyIsNewer &&
    unusableSettings.length === 0 &&
    unreadableCredit.length === 0 &&
    newerCredit.length === 0 &&
    unwritableCredit.length === 0 &&
    secondaryHooksOk &&
    !wedged &&
    !outdated;
  lines.push("");
  lines.push(ok ? "✅ all critical checks pass" : "✘ something is not wired (see above)");
  return { lines, ok };
}

// ---------------------------------------------------------------------------
// Impure glue (thin: read the world, evaluate, print)
// ---------------------------------------------------------------------------

function isMac(): boolean {
  return platform() === "darwin";
}

/** True if launchctl currently lists the Seorak label. Shells out — call only
 *  from a subcommand. Returns false on any non-macOS / launchctl error. */
export function launchctlLoaded(label: string = LAUNCHD_LABEL): boolean {
  return launchdServiceLoaded(label);
}

/** The problem of each settings file that has one, the connected accounts' included. */
function readHookProblems(): HookProblem[] {
  const files = defaultHookFiles();
  const defaults = new Set(files.map((file) => file.settingsPath));
  const accounts = readAccountProfiles().flatMap((profile) =>
    profileHookFiles([profile])
      .filter((file) => !defaults.has(file.settingsPath))
      .map((file) => ({ file, account: profile.label })),
  );
  return [...files.map((file) => ({ file, account: null })), ...accounts].flatMap(
    ({ file, account }) => {
      const problem = hookFileProblem(file);
      return problem === null ? [] : [{ agent: file.agent, account, problem }];
    },
  );
}

/** The connected accounts that lack hooks. A file with a problem, or an agent's default one, has its own line. */
function readUnboundAccounts(problems: readonly HookProblem[]): UnboundAccount[] {
  const defaults = new Set(defaultHookFiles().map((file) => realPath(file.settingsPath)));
  return readAccountProfiles().flatMap(({ agent, configDir, label }) => {
    if (profileHookFiles([{ agent, configDir }]).some((file) => defaults.has(realPath(file.settingsPath)))) return [];
    const { hookStatus, hooksBound, hooksExpected } = inspectProfileHooks(agent, configDir);
    return (hookStatus === "missing" || hookStatus === "partial") &&
      !problems.some((entry) => entry.account === label)
      ? [
          {
            account: label,
            bound: hooksBound,
            expected: hooksExpected,
            ...(existsSync(configDir) ? {} : { deletedDir: configDir }),
          },
        ]
      : [];
  });
}

/** Read + parse the settings file, returning {} when absent and null when the
 *  file exists but is unparseable (status surfaces that as a broken hooks check).
 *  `comments` is for an agent that accepts them in its own file. */
export function loadSettings(
  settingsPath: string,
  options: { comments?: boolean } = {},
): Record<string, unknown> | null {
  if (!existsSync(settingsPath)) return {};
  try {
    if (!statSync(settingsPath).isFile()) return null; // Reading a pipe would never end.
    const text = readFileSync(settingsPath, "utf8");
    // Setup binds the hooks in an empty file, unless a backup says that it held more.
    if (text === "" && !existsSync(`${settingsPath}.bak`)) return {};
    const parsed = parseJsonText(text, options);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function readSyncsWithAnotherHome(): Promise<boolean> {
  try {
    const { syncsWithAnotherHome } = await import("./compact-sync.ts");
    return syncsWithAnotherHome();
  } catch {
    return false;
  }
}

async function readDamagedArchiveKey(nowMs: number): Promise<string | null> {
  try {
    const { archiveKeyThatStopsSync } = await import("./compact-sync.ts");
    return archiveKeyThatStopsSync(undefined, nowMs);
  } catch {
    return null;
  }
}

async function readArchiveKeyReplacedAt(): Promise<string | null> {
  try {
    const { archiveKeyReplacedAt } = await import("./compact-sync.ts");
    return archiveKeyReplacedAt();
  } catch {
    return null;
  }
}

/** Why the last drain of managed sync did not get through. Null when that is not known. */
function stoppedManagedSync(input: StatusReportInput): string | null {
  const coverage = input.managedCoverage;
  if (input.shipping.kind !== "current" || (coverage?.state !== "paused" && coverage?.state !== "blocked")) return null;
  const { snapshot } = input.shipping;
  // The worker does not take the key, and the line for every route says to check it.
  if ("httpStatus" in snapshot && (snapshot.httpStatus === 401 || snapshot.httpStatus === 403)) return null;
  const due = "nextRetryAt" in snapshot ? snapshot.nextRetryAt : undefined;
  const next = due === undefined ? "" : ` The next try is due in ${formatAge(Math.max(0, Date.parse(due) - input.nowMs))}.`;
  return `${managedSyncLine(coverage, true).replace(/\.$/, "")}.${next}`;
}

async function managedSyncIsActive(): Promise<boolean> {
  try {
    const { compactSyncActivated } = await import("./local-sync-store.ts");
    return compactSyncActivated();
  } catch {
    return false;
  }
}

async function readManagedCoverage(nowMs: number): Promise<ManagedSyncCoverage | null> {
  try {
    const { localManagedSyncCoverage } = await import("./compact-sync.ts");
    return localManagedSyncCoverage({ nowMs });
  } catch {
    return null;
  }
}

const MANAGED_SYNC_TROUBLE: Record<ManagedSyncErrorReason, string> = {
  network: "the worker could not be reached",
  authority: "no plan that covers it is known",
  "service-unavailable": "the worker is unavailable",
  capacity: "the archive allowance is spent or the service is busy",
  protocol: "the worker refuses what is sent",
  "local-state": "the sync state on this computer needs repair",
};

/** The same answer as the dashboard: only a copy that has everything is current. */
function managedSyncLine(
  coverage: NonNullable<StatusReportInput["managedCoverage"]> | null,
  nothingIsSent = false,
): string {
  if (coverage === null) return "• shipping: the state of managed sync could not be read";
  const reason = coverage.lastError?.reason ?? "authority";
  const owed = (["sessions", "hours", "archives"] as const).flatMap((kind) => {
    const count = coverage.backlog?.[kind] ?? 0;
    return count === 0 ? [] : [`${count} ${count === 1 ? kind.slice(0, -1) : kind}`];
  });
  const toSend = owed.length === 0 ? "" : `; still to send: ${owed.join(", ")}`;
  switch (coverage.state) {
    case "current":
      return "✓ shipping: managed sync current";
    case "backfilling":
      return `• shipping: managed sync under way${toSend}`;
    case "paused":
      // A spent allowance holds back the archives alone, so sessions and hours may still arrive.
      return `• shipping: managed sync ${reason === "capacity" ? "incomplete" : "paused"}, because ${MANAGED_SYNC_TROUBLE[reason]}${toSend}`;
    case "blocked":
      if (reason === "local-state" && !nothingIsSent) {
        return "✘ shipping: managed sync runs, but some local records do not fit its protocol and are not sent. They stay on this computer; the daemon log says how many.";
      }
      // A fault that may pass pauses the sync. With one it is blocked only for want of a plan.
      return reason === "authority" || coverage.lastError?.retriable
        ? `• shipping: managed sync is off, because ${MANAGED_SYNC_TROUBLE.authority}. The complete history stays on this machine`
        : `✘ shipping: managed sync is blocked, because ${MANAGED_SYNC_TROUBLE[reason]}${toSend}`;
    case "deleted":
      return "• shipping: the managed copy was deleted. The complete history stays on this machine";
    case "recovery":
      return "• shipping: managed service has ended; nothing more is sent. The complete history stays on this machine";
    case "not-connected":
      return "• shipping: managed sync has taken nothing yet";
  }
}

/** The events log as it is on disk. A folder in its place has a time too, but takes no event. */
export function readEventsLog(nowMs: number, path: string = eventsLogPath()): EventsLogCheck {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) {
      return { ok: false, present: true, fresh: false, ageMs: null, blockedPath: path };
    }
    return evaluateEventsLog(stat.mtimeMs, nowMs);
  } catch {
    return evaluateEventsLog(null, nowMs);
  }
}

/** Whether the daemon runs, and since before the file of the service was replaced. */
function readDaemon(
  daemonPath: string | null,
  nowMs: number,
): { daemonRuns: boolean; daemonStarting?: boolean; daemonOutdated: boolean } {
  if (!daemonRuns(collectorDir())) return { daemonRuns: false, daemonOutdated: false };
  const startedAtMs = daemonLeaseTakenAtMs(resolveCollectorLifecyclePaths(collectorDir()));
  const replacedAtMs =
    daemonPath === null ? undefined : statSync(daemonPath, { throwIfNoEntry: false })?.mtimeMs;
  return {
    daemonRuns: true,
    daemonStarting: startedAtMs !== null && nowMs - startedAtMs < HEARTBEAT_STALE_MS,
    daemonOutdated: startedAtMs !== null && replacedAtMs !== undefined && replacedAtMs > startedAtMs,
  };
}

export interface RuntimeCheck {
  /** The daemon entry the plist names, or null when it could not be read. */
  daemonPath: string | null;
  /** The `seorak` version that path resolves to, when discoverable. */
  daemonVersion: string | null;
  /** This process's own version, for the comparison. */
  cliVersion: string;
  /** The daemon lives somewhere the OS may delete out from under it. */
  ephemeral: boolean;
}

/** Directories an OS or a tool may reclaim while the daemon is still running.
 *  A collector installed into one of these keeps working right up until it
 *  silently does not, and capture is the product. */
const EPHEMERAL_ROOTS = ["/tmp/", "/private/tmp/", "/var/folders/"];

/**
 * evaluateRuntime — PURE. Whether the service runs a build this CLI can reason
 * about, and whether it runs it from somewhere durable.
 *
 * Neither answer is a failure on its own: a deliberate version pin is legitimate,
 * and so is running a published build while the CLI is linked to a checkout. An
 * EPHEMERAL path is different, because nothing about it is deliberate for long.
 */
export function evaluateRuntime(input: {
  daemonPath: string | null;
  daemonVersion: string | null;
  cliVersion: string;
}): RuntimeCheck {
  const ephemeral =
    input.daemonPath !== null &&
    EPHEMERAL_ROOTS.some((root) => input.daemonPath!.startsWith(root));
  return { ...input, ephemeral };
}

/**
 * The `seorak` version owning a daemon entry point, by walking up to
 * the nearest `package.json`. Null when there is none to read, which is the
 * honest answer for a daemon run straight out of a source tree.
 */
function packageVersionFor(daemonPath: string): string | null {
  let dir = dirname(daemonPath);
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      const raw = readFileSync(join(dir, "package.json"), "utf8");
      const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
      if (typeof parsed.version === "string") return parsed.version;
    } catch {
      // Keep walking: a dist/ or bin/ directory legitimately has no manifest.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const STATUS_BOOLEAN_FLAGS = new Set(["json"]);
const STATUS_VALUE_FLAGS = new Set(["worker-url"]);

function validateStatusFlags(
  flags: Record<string, string | boolean>,
): string | null {
  for (const [name, value] of Object.entries(flags)) {
    if (!STATUS_BOOLEAN_FLAGS.has(name) && !STATUS_VALUE_FLAGS.has(name)) {
      return `unknown status flag: --${name}`;
    }
    if (STATUS_BOOLEAN_FLAGS.has(name) && value !== true) {
      return `--${name} does not take a value`;
    }
    if (STATUS_VALUE_FLAGS.has(name) && typeof value !== "string") {
      return `--${name} requires a value`;
    }
  }
  return null;
}

/** `seorak status`. Accepts `--worker-url` and `--json`. Returns the process exit code. */
export async function cmdStatus(flags: Record<string, string | boolean> = {}): Promise<number> {
  const flagError = validateStatusFlags(flags);
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  const nowMs = Date.now();
  const plistPath = launchAgentPlistPath();
  const savedConnection = loadSavedConnection();
  const targets = resolveTargets(
    flags,
    process.env,
    plistPath,
    savedConnection,
  );

  const settingsPath = defaultSettingsPath();
  const settings = loadSettings(settingsPath);
  const hooks = evaluateHooks(settings, claudeCodeVersionFor(settingsPath));
  const boundHookPaths = settings === null ? [] : seorakHookPaths(settings);
  const staleHookPaths = boundHookPaths.filter((p) => !existsSync(p.path));

  const hookProblems = readHookProblems();
  const unboundAccounts = readUnboundAccounts(hookProblems);
  const captureState = collectorCaptureState(collectorDir());

  const service = evaluateService(existsSync(plistPath), launchctlLoaded(), isMac());
  const actionsPlistPath = actionsLaunchAgentPlistPath();
  const actionsService = evaluateService(
    existsSync(actionsPlistPath),
    launchctlLoaded(ACTIONS_LAUNCHD_LABEL),
    isMac(),
  );
  const daemonPath = servicedDaemonProgram(plistPath, (path: string) =>
    readFileSync(path, "utf8"),
  );
  // A hook script that EXISTS can still be the wrong one. Version-scoped runtime
  // directories are not pruned, so after an upgrade the previous build's hooks
  // are still on disk next to the new ones; only comparing them against the
  // daemon the service actually runs tells the two apart.
  const daemonBinDir = daemonPath === null ? null : dirname(daemonPath);
  const skewedHookPaths =
    daemonBinDir === null
      ? []
      : boundHookPaths.filter(
          (p) => existsSync(p.path) && dirname(p.path) !== daemonBinDir,
        );
  const runtime = evaluateRuntime({
    daemonPath,
    daemonVersion: daemonPath === null ? null : packageVersionFor(daemonPath),
    cliVersion: collectorVersion(),
  });
  const beat = await readBeat(heartbeatPath());
  const heartbeat: HeartbeatCheck = {
    ...evaluateHeartbeat(beat?.writtenMs ?? null, nowMs),
    ...(beat?.importedPercent === undefined ? {} : { importedPercent: beat.importedPercent }),
    ...(beat?.dashboardIsDown === true ? { dashboardIsDown: true } : {}),
  };
  const connected = hasWorkerConnection(
    flags,
    process.env,
    plistPath,
    savedConnection,
  );
  const worker = connected
    ? await probeWorker(targets.workerUrl, targets.accessToken)
    : null;
  const ingest = connected
    ? await probeWorkerIngestAuthority(
        targets.workerUrl,
        resolveIngestToken(process.env, plistPath, savedConnection),
      )
    : null;
  const shipping = readShippingStatus();
  const managedCoverage =
    shipping.kind === "current" &&
    (shipping.snapshot.state === "caught-up"
      ? shipping.snapshot.route === "managed"
      : await managedSyncIsActive())
      ? await readManagedCoverage(nowMs)
      : undefined;
  const rejections = await readCurrentEventRejections();
  const captureFailure = readCaptureFailure();
  const events = readEventsLog(nowMs);
  // The extra roots as the DAEMON runs with them: this shell's value when set,
  // else the one setup baked into the plist the daemon reads.
  const codexEntries = codexRootEntries({
    ...process.env,
    [CODEX_EXTRA_DIRS_ENV]:
      process.env[CODEX_EXTRA_DIRS_ENV] ?? servicePlistEnv(plistPath, CODEX_EXTRA_DIRS_ENV) ?? "",
  });
  const codexRoot = codexEntries.primary;
  const codex = evaluateCodex(codexTailEnabled(), existsSync(codexRoot));
  const codexExtras = codexEntries.extras.map((entry) => ({
    entry,
    roots: expandCodexRootEntry(entry).roots.filter((r) => existsSync(r)).length,
  }));
  const detectedAntigravityRoots = antigravityRoots().filter((root) => existsSync(root));
  const antigravity = evaluateAntigravity(
    antigravityTailEnabled(),
    detectedAntigravityRoots,
  );
  const home = homedir();
  const geminiSettingsPath = defaultGeminiSettingsPath(home);
  const geminiDirExists =
    Boolean(process.env.SEORAK_GEMINI_SETTINGS) || existsSync(join(home, ".gemini"));
  const geminiCli = evaluateGeminiHooks(
    geminiDirExists,
    geminiDirExists ? loadSettings(geminiSettingsPath, { comments: true }) : {},
    geminiSettingsPath,
  );
  const cursorHooksPath = defaultCursorHooksPath(home);
  const cursorDirExists =
    Boolean(process.env.SEORAK_CURSOR_HOOKS) || existsSync(join(home, ".cursor"));
  const cursor = evaluateCursorHooks(
    cursorDirExists,
    cursorDirExists ? loadSettings(cursorHooksPath) : {},
    cursorHooksPath,
  );
  const opencodeDbPath = openCodeDatabasePath();
  const opencode = evaluateOpenCode(openCodeTailEnabled(), existsSync(opencodeDbPath));

  const creditOnHold = creditFilesOnHold();
  const report = buildStatusReport({
    nowMs,
    ...(savedConnection?.home
      ? {
          activeHome: {
            name: savedConnection.home.name,
            kind: savedConnection.home.kind,
          },
        }
      : {}),
    settingsPath,
    settingsValid: settings !== null,
    settingsRemedy: settingsRemedy(settingsPath),
    hooks,
    captureSwitch: evaluateCaptureSwitch(hookCaptureEnabled()),
    captureState,
    folderWithoutWal: localHistoryLacksWal() ? collectorDir() : null,
    historyIsNewer: localHistoryState() === "newer",
    unusableSettings: unusableSettingsFiles(),
    skippedRepositories: skippedRepositoriesNote(platform()),
    unreadableCredit: creditOnHold.unreadable,
    newerCredit: creditOnHold.newer,
    unwritableCredit: unwritableCreditFiles(),
    waitingCredit: owedRecords().length,
    staleHookPaths,
    skewedHookPaths,
    hookProblems,
    unboundAccounts,
    invocation: currentCollectorInvocation(),
    service,
    actionsService,
    actionsLabel: ACTIONS_LAUNCHD_LABEL,
    runtime,
    platformName: platform(),
    label: LAUNCHD_LABEL,
    heartbeat,
    ...readDaemon(daemonPath, nowMs),
    hasHistory: existsSync(localHistoryDatabasePath()),
    connected,
    workerUrl: targets.workerUrl,
    worker,
    ingest,
    localPlaneUrl: `http://127.0.0.1:${localPlanePort()}/dashboard`,
    shipping,
    managedCoverage,
    syncsWithAnotherHome: connected && (await readSyncsWithAnotherHome()),
    damagedArchiveKey: connected ? await readDamagedArchiveKey(nowMs) : null,
    archiveKeyReplacedAt: connected ? await readArchiveKeyReplacedAt() : null,
    rejections,
    captureFailure,
    events,
    codex,
    codexRoot,
    codexExtras,
    codexUnknownItems: unknownCodexItems(),
    antigravity,
    geminiCli,
    cursor,
    opencode,
    opencodeDbPath,
  });

  if (flags.json === true) {
    console.log(
      JSON.stringify(
        {
          ok: report.ok,
          version: collectorVersion(),
          localPlaneUrl: `http://127.0.0.1:${localPlanePort()}/dashboard`,
          connected,
          workerUrl: connected ? targets.workerUrl : null,
          lines: report.lines,
          checks: {
            hooks,
            service,
            actionsService,
            runtime,
            heartbeat,
            worker,
            ingest,
            events,
            codex,
            antigravity,
            geminiCli,
            cursor,
            hookProblems,
            unboundAccounts,
            captureState,
            opencode,
          },
        },
        null,
        2,
      ),
    );
    return report.ok ? 0 : 1;
  }

  console.log("seorak status\n");
  for (const line of report.lines) console.log(line);
  return report.ok ? 0 : 1;
}
