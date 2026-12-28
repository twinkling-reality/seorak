import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Intervention } from "@seorak/types";
import { pollConnectedAccountQuotas } from "./account-quota-probe.ts";
import { reconcileLocalTailedSessionAccounts } from "./accounts-reconcile.ts";
import { antigravityTailEnabled, pollAntigravityOnce } from "./antigravity-tailer.ts";
import { syncCaptureSettings } from "./capture-settings.ts";
import { codexTailEnabled, sweepCodexRollouts } from "./codex-tailer.ts";
import { openCodeTailEnabled, pollOpenCodeOnce } from "./opencode-tailer.ts";
import {
  acquireDaemonLease,
  collectorCaptureRevoked,
  resolveCollectorLifecyclePaths,
} from "./collector-lifecycle.ts";
import { rotateDaemonLogIfNeeded } from "./daemon-log.ts";
import { EventDeliveryLoop } from "./delivery-loop.ts";
import {
  acknowledgeLocalEventMirror,
  drainManagedCompactSync,
} from "./compact-sync.ts";
import { linesOwed } from "./append.ts";
import { boundedIntOr, MAX_TIMER_MS } from "./env-numbers.ts";
import {
  loadSavedConnection,
  type SavedConnection,
} from "./connection.ts";
import {
  compactAcknowledgedEventLog,
  eventLogNeedsCompaction,
  EventLogLockTimeoutError,
  readEventLogGeneration,
  recoverAcknowledgedEventLogs,
} from "./event-log.ts";
import { EndedSessions } from "./ended-sessions.ts";
import { EventLogWatcher } from "./event-log-watcher.ts";
import { advanceEventRejectionCheckpoint } from "./event-rejections.ts";
import { NewerFile } from "./fs-utils.ts";
import { currentCollectorInvocation } from "./invocation.ts";
import { momentumEnabled } from "./git.ts";
import { getDeviceId } from "./identity.ts";
import {
  createCompatibilityCheckedDrain,
  WorkerIngestCompatibilityGate,
} from "./ingest-compatibility.ts";
import {
  drainEventQueue,
  type DrainEventQueueResult,
} from "./ingest-queue.ts";
import { syncLedger } from "./ledger.ts";
import { sweepLocalInterventions } from "./local-intervention.ts";
import { BannerQueue } from "./local-notify.ts";
import {
  DEFAULT_LOCAL_PLANE_PORT,
  readLocalSettings,
  startLocalPlane,
  startSelfHostedPlane,
  type StartedLocalPlane,
} from "./local-plane.ts";
import { isPortTaken, openWhenFree } from "./dashboard-port.ts";
import { beatText, HEARTBEAT_INTERVAL_MS, importBeats } from "./heartbeat.ts";
import { compactSyncActivated, importLegacyEventLog } from "./local-store.ts";
import { localHistoryState, NEWER_HISTORY } from "./local-store/schema.ts";
import { readOffset } from "./log-reader.ts";
import { MachineDaemonSampler } from "./machine-daemon.ts";
import { machineEnabled } from "./machine-hardware.ts";
import {
  collectorDir,
  eventsLogPath,
  heartbeatPath,
  selfHostedCredentialPath,
} from "./paths.ts";
import { resolveSelfHostedBinding } from "./plane-binding.ts";
import {
  addConfigRepo,
  listRegisteredRepos,
  registerConfiguredRepos,
  registerRepoFromCwd,
  repoAt,
  removeConfigRepo,
} from "./registry.ts";
import { RepoSweep } from "./repo-sweep.ts";
import { ResourceScanner, resourcesEnabled, resourcesPollMs } from "./resources/scanner.ts";
import {
  type ShippingStatusSnapshot,
  writeShippingStatus,
} from "./shipping-status.ts";
import { migrateLegacySessionCursors } from "./session-cursors.ts";
import { pidReuseReader } from "./session-pid.ts";
import { SettingsBusyError, withSettingsLock } from "./settings-lock.ts";
import { shareTurn } from "./shared-turn.ts";
import { type Batch, readUntilCaughtUp } from "./transcript-catch-up.ts";
import { collectorVersion } from "./package-layout.ts";
import {
  resolveEnvAccessToken,
  resolveWorkerUrl,
  workerConnectionConfigured,
} from "./worker-url.ts";

const SAVED_CONNECTION = loadSavedConnection();
const WORKER_URL = resolveWorkerUrl({
  env: process.env.SEORAK_WORKER_URL,
  saved: SAVED_CONNECTION?.workerUrl,
});
/**
 * Whether this daemon was pointed at a worker at all. The daemon is launched by
 * the plist it was installed with and reads its own environment, so it stops at
 * the env + saved-connection legs for the same reason `resolveEnvAccessToken`
 * does.
 */
const WORKER_CONFIGURED = workerConnectionConfigured({
  env: process.env.SEORAK_WORKER_URL,
  saved: SAVED_CONNECTION?.workerUrl,
});
/** The loopback plane is part of the installed app, not a server the user
 *  operates. `SEORAK_LOCAL_PLANE=0` is the kill switch. */
const LOCAL_PLANE_ENABLED = process.env.SEORAK_LOCAL_PLANE !== "0";
const LOCAL_PLANE_PORT = boundedIntOr(
  process.env.SEORAK_LOCAL_PLANE_PORT,
  DEFAULT_LOCAL_PLANE_PORT,
  1,
  65_535,
);
const COLLECTOR_VERSION = collectorVersion();

/**
 * daemonTokens — the two Bearer tokens this process sends, and the one place
 * that decides which goes where.
 *
 * `ingestKey` is the shared secret on every POST /events, which the deployed
 * worker's ingest guard enforces (unset on either side keeps local dev open).
 * `readKey` is the owner-lock READ token: GET /settings is gated by
 * `requireReadAuth`, NOT the ingest guard, so an ingest-only key 401s there.
 * Both are baked into the launchd plist by `seorak setup`.
 *
 * The read-key precedence (SEORAK_READ_KEY over SEORAK_INGEST_KEY, the one-token
 * model) lives in worker-url.ts and is resolved there for BOTH consumers. This
 * used to re-derive it inline, which left the read-only-token story two places
 * to change and only one of them documented.
 *
 * ENV-ONLY here on purpose, and that is the one genuine difference from the
 * terminal: the terminal also reads the installed plist because it can run
 * outside the service, while this process is either launched BY that plist (and
 * so inherits its EnvironmentVariables) or started by hand from a shell that
 * exports them. Reading the plist here would hand the daemon a token its own
 * environment does not contain.
 *
 * PURE and exported so the token each call site sends is pinned by test.
 */
export function daemonTokens(
  env: NodeJS.ProcessEnv,
  saved: SavedConnection | null = null,
): {
  ingestKey: string;
  readKey: string;
} {
  const environmentOwnsRead =
    env.SEORAK_READ_KEY !== undefined ||
    env.SEORAK_INGEST_KEY !== undefined;
  return {
    ingestKey: env.SEORAK_INGEST_KEY ?? saved?.ingestToken ?? "",
    readKey: environmentOwnsRead
      ? resolveEnvAccessToken(env) ?? ""
      : saved?.readToken ?? saved?.ingestToken ?? "",
  };
}

const { ingestKey: INGEST_KEY, readKey: READ_KEY } = daemonTokens(
  process.env,
  SAVED_CONNECTION,
);

/** How long the banners that wait may still take once the daemon stops. */
const BANNER_GRACE_MS = 1_000;
const BACKLOG_RETRY_BASE_MS = 30_000;
const BACKLOG_RETRY_MAX_MS = 15 * 60_000;

/**
 * daemonCadences — every env-tunable timer the daemon runs, with its default,
 * its floor, and its ceiling in ONE place.
 *
 * Each was a bare `Number(process.env.X ?? default)`, which is the audited hot
 * loop: `Number("")` is 0, `Number("garbage")` is NaN, and a timer given either
 * fires at ~1ms — so a typo in one variable turned a background cadence into a
 * spin that burned CPU and hammered the worker. The floors below are what a
 * single tick actually costs; the ceiling is the signed-32-bit timer limit,
 * past which Node overflows to that same 1ms (env-numbers.ts). Out of band reads
 * as the documented default, so the effective value is always one a reader can
 * find in the README.
 *
 * PURE and exported so each variable's floor, ceiling, and default are pinned by
 * test rather than by a comment claiming it.
 */
export function daemonCadences(env: NodeJS.ProcessEnv): {
  batchDelayMs: number;
  momentumSweepMs: number;
  settingsSyncMs: number;
  codexPollMs: number;
  compactSyncMs: number;
  interventionSweepMs: number;
  machinePollMs: number;
  accountQuotaPollMs: number;
} {
  return {
    // Append-to-flush debounce. Floor 1ms: this one is a coalescing window, and
    // the delivery loop serializes the flushes it triggers, so a fast value
    // costs batching, not correctness.
    batchDelayMs: boundedIntOr(env.SEORAK_BATCH_DELAY_MS, 250, 1, MAX_TIMER_MS),
    // Commit-history momentum sweep (default 1h). Each tick walks the local repo
    // registry and emits a git.momentum per repo, catching manual/non-Claude
    // commits. Disabled entirely when SEORAK_MOMENTUM=0. Floor 1s: a tick runs up
    // to 15 git commands per registered repo for its momentum, two or more for its
    // commits, and a blame per file of a matured session, and sub-second sweeps would
    // spend the machine on work the re-entrancy guard then throws away.
    momentumSweepMs: boundedIntOr(env.SEORAK_MOMENTUM_SWEEP_MS, 60 * 60 * 1000, 1_000, MAX_TIMER_MS),
    // Data & capture toggle sync: how often the daemon refreshes the local
    // capture.json cache from the worker's GET /settings. One tiny GET per tick,
    // so the 1s floor is about not turning a toggle poll into a load test.
    settingsSyncMs: boundedIntOr(env.SEORAK_SETTINGS_SYNC_MS, 5 * 60 * 1000, 1_000, MAX_TIMER_MS),
    // Codex rollout tail: each tick reads the new
    // complete lines of every rollout file from its persisted byte cursor. 30s
    // staleness is fine for a surface whose sessions the worker reaper closes at
    // 30min; an absent ~/.codex costs one stat per tick. Floor 1s, unchanged
    // from the guard this replaces.
    codexPollMs: boundedIntOr(env.SEORAK_CODEX_POLL_MS, 30_000, 1_000, MAX_TIMER_MS),
    // Managed sync is intentionally coarser than capture. Five minutes is the
    // product budget and also guarantees a quiet dirty session is retried after
    // its debounce becomes due without waiting for another filesystem event.
    compactSyncMs: boundedIntOr(
      env.SEORAK_COMPACT_SYNC_MS,
      5 * 60 * 1000,
      10_000,
      MAX_TIMER_MS,
    ),
    // Intervention sweep (default 5min). Each tick reads the sessions of the last
    // 30 minutes and, for one whose log-derived watches are on, its ordered tool
    // calls. Five minutes sits comfortably under the 10-minute `went_cold`
    // default while keeping the per-session scan off the machine's back; a
    // 10-second floor stops a mistyped var from turning a watch into a spin.
    interventionSweepMs: boundedIntOr(
      env.SEORAK_INTERVENTION_SWEEP_MS,
      5 * 60 * 1000,
      10_000,
      MAX_TIMER_MS,
    ),
    // Whole-machine load and process-tree observer (default 15s, floor 5s).
    // Disabled when SEORAK_MACHINE=0. Bounded per tick by subprocess timeouts
    // and a 48-PID cwd lookup cap so the observer stays lightweight under load.
    machinePollMs: boundedIntOr(
      env.SEORAK_MACHINE_POLL_MS,
      15_000,
      5_000,
      MAX_TIMER_MS,
    ),
    // Opt-in local Claude Code OAuth usage probe (default 5m, floor 60s).
    // Without a connected Claude Code profile it ends at once, and where none has
    // `quotaPollingEnabled: true` it asks nobody. Each profile enforces its own
    // 5m active / 15m idle cache and rate-limit backoff.
    accountQuotaPollMs: boundedIntOr(
      env.SEORAK_ACCOUNT_QUOTA_POLL_MS,
      5 * 60 * 1000,
      60_000,
      MAX_TIMER_MS,
    ),
  };
}

const {
  batchDelayMs: BATCH_DELAY_MS,
  momentumSweepMs: MOMENTUM_SWEEP_MS,
  settingsSyncMs: SETTINGS_SYNC_MS,
  codexPollMs: CODEX_POLL_MS,
  compactSyncMs: COMPACT_SYNC_MS,
  interventionSweepMs: INTERVENTION_SWEEP_MS,
  machinePollMs: MACHINE_POLL_MS,
  accountQuotaPollMs: ACCOUNT_QUOTA_POLL_MS,
} = daemonCadences(process.env);

/** A stop that is not over by then hangs. In good order it takes a second at the most. */
const HUNG_STOP_MS = 5_000;

/** Between two reads of the transcripts for a sweep. The hooks append in the pauses. */
const SWEEP_READ_PAUSE_MS = 100;
let nextDelivery: NodeJS.Timeout | undefined;
let stopping = false;
let eventLogWatcher: EventLogWatcher | undefined;

/**
 * Everything holding the event loop open, and the one way to let go of it.
 *
 * Shutdown used to clear a fixed list of variables. That is only correct if the
 * signal arrives after startup finished, and it does not have to: launchd, a
 * `seorak stop`, or a machine going to sleep can land in the middle of the boot
 * sequence, when `stop()` sees `undefined` for a watcher and timers that are
 * created moments LATER. The process then had a live `fs.watch` handle and two
 * intervals nobody would ever clear, and it never exited — SIGTERM looked like
 * it worked while the daemon lingered.
 *
 * So a resource registers its own disposal at the moment it is created, and a
 * resource created after shutdown began is disposed immediately rather than
 * recorded. Both directions of the race close.
 */
const disposables: Array<() => void> = [];

function registerDisposable(dispose: () => void): void {
  if (stopping) {
    dispose();
    return;
  }
  disposables.push(dispose);
}

function disposeAll(): void {
  while (disposables.length > 0) {
    try {
      disposables.pop()?.();
    } catch {
      // One resource refusing to close must not strand the rest.
    }
  }
}

/** An interval that is guaranteed to be cleared, whenever shutdown happens. */
function managedInterval(
  handler: () => void,
  everyMs: number,
): void {
  const timer = setInterval(handler, everyMs);
  registerDisposable(() => clearInterval(timer));
}
let daemonLogFailureReported = false;
/** Said once per process: a platform with no notifier is a standing fact, not
 *  an event to repeat every five minutes. */
let localDeliveryUnsupportedReported = false;
let withheldRecordsReported = 0;
let newerLedgerReported = false;
let activeNetworkSignal: AbortSignal | undefined;

function maintainDaemonLog(): void {
  try {
    const result = rotateDaemonLogIfNeeded();
    if (result.rotated) {
      console.log(
        `[seorak/collector] rotated local daemon log (${result.bytesArchived} bytes retained)`,
      );
    }
    daemonLogFailureReported = false;
  } catch (error) {
    if (daemonLogFailureReported) return;
    daemonLogFailureReported = true;
    console.error(
      `[seorak/collector] daemon log rotation failed; existing log retained: ${(error as Error).message}`,
    );
  }
}

/** Whether this run could not open the port of the dashboard, for its heartbeat to say so. */
let dashboardIsDown = false;

/** Best-effort liveness heartbeat (FOLLOW-UP #4): record the current epoch-ms so
 *  `seorak status` can tell a live daemon from a wedged one. Never throws — a
 *  heartbeat write failure must not crash or stall the daemon. */
async function writeHeartbeat(importedPercent?: number): Promise<void> {
  try {
    const beat = importedPercent === undefined ? { dashboardIsDown } : { importedPercent };
    await writeFile(heartbeatPath(), beatText({ writtenMs: Date.now(), ...beat }), "utf8");
  } catch (error) {
    console.error("[seorak/collector] heartbeat write failed", error);
  }
}

async function persistShippingStatus(
  snapshot: ShippingStatusSnapshot,
): Promise<void> {
  try {
    await writeShippingStatus(snapshot);
  } catch {
    console.error("[seorak/collector] delivery status write failed");
  }
}

async function drainLegacyQueue(): Promise<DrainEventQueueResult> {
  const deviceId = await getDeviceId();
  const result = await drainEventQueue({
    workerUrl: WORKER_URL,
    collectorVersion: COLLECTOR_VERSION,
    deviceId,
    ...(INGEST_KEY ? { ingestKey: INGEST_KEY } : {}),
    ...(activeNetworkSignal ? { signal: activeNetworkSignal } : {}),
    onAccepted: () => writeHeartbeat(),
  });
  if (result.rejectedLocalRecords > 0) {
    console.error(
      `[seorak/collector] ${result.rejectedLocalRecords} locally captured event record(s) could not be validated and were not shipped; run seorak status`,
    );
  }
  return result;
}

async function maintainEventLog(): Promise<void> {
  if (await eventLogNeedsCompaction()) {
    try {
      // At once: a credit can move the ledger on without a checkpoint.
      const { offset: attributionOffset } = await syncLedger(Date.now(), { saves: "both" });
      const compacted = await compactAcknowledgedEventLog({
        shippingOffset: await readOffset(),
        attributionOffset,
        linesOwed,
      });
      if (compacted.compacted) {
        eventLogWatcher?.rebind();
        console.log(
          `[seorak/collector] reclaimed ${compacted.bytesReclaimed} acknowledged event-log bytes (generation ${compacted.generation})`,
        );
        await advanceEventRejectionCheckpoint(compacted.generation);
      }
    } catch (error) {
      if (!(error instanceof NewerFile)) {
        console.error("[seorak/collector] event-log rollover failed", error);
      } else if (!newerLedgerReported) {
        newerLedgerReported = true;
        console.error(`[seorak/collector] ${error.message}, so the event log is kept whole and grows`);
      }
    }
  }
}

const flushLegacyOnce = createCompatibilityCheckedDrain({
  gate: new WorkerIngestCompatibilityGate({
    workerUrl: WORKER_URL,
    signal: () => activeNetworkSignal,
  }),
  drain: drainLegacyQueue,
});

/** Whether a rollover that the last daemon did not finish may still be there. */
let owesLogRecovery = true;

/** A line is sent or acknowledged only after this, which can change the log's generation. */
async function recoverEventLog(): Promise<void> {
  if (!owesLogRecovery) return;
  await recoverAcknowledgedEventLogs();
  await advanceEventRejectionCheckpoint(await readEventLogGeneration());
  owesLogRecovery = false;
}

const flushOnce = async (): Promise<DrainEventQueueResult> => {
  await recoverEventLog();
  // An account-free install has nowhere to ship to, and shipping is the ONLY
  // reason the compatibility JSONL mirror exists — `history.sqlite` is the raw
  // authority and already holds every event (ADR 001). So the mirror is
  // acknowledged to its own end and the log is rolled over exactly as an
  // activated compact-sync install does.
  //
  // Without this the daemon would post every batch at a localhost default
  // nobody configured: a permanent retry loop, a `blocked` delivery status, and
  // a `seorak status` that fails a healthy machine. Capture and local reads must
  // not depend on network state, and this is where that stops being a slogan.
  if (!WORKER_CONFIGURED) {
    await acknowledgeLocalEventMirror();
    await maintainEventLog();
    return {
      acceptedEvents: 0,
      acceptedChunks: 0,
      rejectedLocalRecords: 0,
      route: "local",
      blocked: false,
    };
  }
  const managed = await drainManagedCompactSync({
    workerUrl: WORKER_URL,
    installationId: await getDeviceId(),
    ...(INGEST_KEY ? { ingestKey: INGEST_KEY } : {}),
    // The managed plane spans BOTH access classes, so it needs both tokens: the
    // batch/rebaseline POSTs are ingest-gated, the entitlement and data-plane
    // reads are not. Sending only the ingest key made every read 401 on a
    // deployment with a distinct read key, which is the one that stops delivery.
    ...(READ_KEY ? { readKey: READ_KEY } : {}),
    ...(activeNetworkSignal ? { signal: activeNetworkSignal } : {}),
    onAccepted: () => writeHeartbeat(),
  });
  if (managed.kind === "legacy") {
    const result = await flushLegacyOnce();
    if (!result.blocked) await maintainEventLog();
    return result;
  }
  // The event log keeps its place, because this may be a worker that takes raw events.
  if (managed.kind === "unanswered") return { ...managed.result, route: "worker" };
  // Said when the number changes, not on every drain.
  const withheld = managed.result.rejectedLocalRecords;
  if (withheld !== withheldRecordsReported) {
    withheldRecordsReported = withheld;
    if (withheld > 0) {
      console.error(
        `[seorak/collector] ${withheld} local record(s) do not fit the managed sync protocol and stay on this computer; the rest is sent; run seorak status`,
      );
    }
  }
  await acknowledgeLocalEventMirror();
  await maintainEventLog();
  // The mirror was just acknowledged, so the cursor has moved past bytes this
  // drain did not post anywhere. That is correct ONLY when a managed cell is
  // actually holding them; otherwise local history is the authority and nothing
  // was delivered. Saying which lets `seorak status` stop reporting a delivery
  // that never happened, which is how a total outage stayed green for days.
  return {
    ...managed.result,
    route: compactSyncActivated() ? "managed" : "local",
  };
};

const deliveryLoop = new EventDeliveryLoop({
  drain: flushOnce,
  persistStatus: persistShippingStatus,
  retry: {
    baseDelayMs: BACKLOG_RETRY_BASE_MS,
    maxDelayMs: BACKLOG_RETRY_MAX_MS,
    onAttemptError: () => {
      console.error("[seorak/collector] scheduled backlog retry failed");
    },
  },
  onDrainError: () => {
    console.error(
      "[seorak/collector] local event drain failed before delivery; retry scheduled",
    );
  },
});

async function flush(): Promise<void> {
  await deliveryLoop.trigger();
}

function schedule(): void {
  if (nextDelivery !== undefined || stopping) return;
  nextDelivery = setTimeout(async () => {
    nextDelivery = undefined;
    await flush();
  }, BATCH_DELAY_MS);
}

/** Whether `change` to the user's repo list was saved. When not, it says so without the
 *  message of the fault, which can hold an absolute path. */
async function changeRepoList(change: () => void): Promise<boolean> {
  try {
    await withSettingsLock(change);
    return true;
  } catch (error) {
    console.error(
      `[seorak/collector] ${
        error instanceof SettingsBusyError
          ? error.message
          : "repos.config.json cannot be changed or is damaged, so nothing was saved"
      }`,
    );
    process.exitCode = 1;
    return false;
  }
}

/**
 * `seorak-collector repo <add|list|remove>` — LOCAL repo-list management for
 * portfolio momentum (closes the observed-only registry gap). Returns true when
 * a repo subcommand was handled (so main() exits without starting the watch
 * loop). NEVER prints an absolute path: `add` echoes the basename + masked id,
 * `list` shows label + masked id only.
 */
async function handleRepoCli(): Promise<boolean> {
  const [, , cmd, sub, arg] = process.argv;
  if (cmd !== "repo") return false;
  const now = new Date().toISOString();

  if (sub === "add") {
    if (!arg) {
      console.error("usage: seorak-collector repo add <path>");
      process.exitCode = 1;
      return true;
    }
    const repo = repoAt(arg);
    if (!repo) {
      // Echo only the basename, not the absolute path the user typed — upholds the
      // CLI's no-path invariant even on the error path (screenshot/log-safe).
      console.error(`[seorak/collector] not a git repo (or unreadable): ${basename(arg)}`);
      process.exitCode = 1;
      return true;
    }
    if (!(await changeRepoList(() => addConfigRepo(repo.toplevel)))) return true;
    registerRepoFromCwd(repo.toplevel, now);
    console.log(
      `[seorak/collector] added ${repo.repoLabel} (${repo.repoId.slice(0, 8)}…) to portfolio momentum`,
    );
    return true;
  }

  if (sub === "list") {
    const repos = listRegisteredRepos();
    if (repos.length === 0) {
      console.log("[seorak/collector] no repos registered yet");
    } else {
      for (const r of repos) console.log(`  ${r.repoLabel}\t${r.repoIdMasked}`);
    }
    return true;
  }

  if (sub === "remove") {
    if (!arg) {
      console.error("usage: seorak-collector repo remove <label|path>");
      process.exitCode = 1;
      return true;
    }
    let removed = 0;
    const saved = await changeRepoList(() => {
      removed = removeConfigRepo(arg);
    });
    if (!saved) return true;
    console.log(`[seorak/collector] removed ${removed} repo(s) from the config list`);
    return true;
  }

  console.error("usage: seorak-collector repo <add|list|remove> [arg]");
  process.exitCode = 1;
  return true;
}

export async function runDaemon(): Promise<void> {
  const stateDir = collectorDir();
  if (collectorCaptureRevoked(stateDir)) {
    throw new Error(
      `collector capture is disabled after purge; run \`${currentCollectorInvocation()} setup\` to reactivate it.`,
    );
  }

  // Repo-management CLI: handle + exit before starting the watch loop.
  if (await handleRepoCli()) return;

  const lifecyclePaths = resolveCollectorLifecyclePaths(stateDir);
  const releaseDaemonLease = acquireDaemonLease(lifecyclePaths, {
    pidWasReused: pidReuseReader(),
  });
  if (collectorCaptureRevoked(stateDir)) {
    releaseDaemonLease();
    throw new Error(
      "collector capture was disabled while the daemon was starting.",
    );
  }

  /** Every plane this run opened and has not closed yet. */
  const openPlanes: StartedLocalPlane[] = [];
  /** The ticks at work that write into the state folder. Each reports its own failures. */
  const ticksAtWork = new Set<Promise<void>>();
  const untilLetGo = (tick: Promise<void>): void => {
    ticksAtWork.add(tick);
    void tick.finally(() => ticksAtWork.delete(tick));
  };
  /** The banners of both ticks that can fire. Neither waits for them. */
  const banners = new BannerQueue();
  const heartbeatAbort = new AbortController();
  const networkAbort = new AbortController();
  activeNetworkSignal = networkAbort.signal;
  /**
   * The one place that lets go of what this run opened. `stop()` calls it when it
   * is asked to stop, and the `finally` below calls it again however the run
   * ended, because `stop()` can only close what already exists: a plane may still
   * be binding when the signal comes, and a boot that fails never reaches
   * `stop()` at all. Whatever is missed keeps a process alive that has given up
   * its lease and still holds its port.
   */
  const letGo = async (): Promise<void> => {
    // `stopping` FIRST, so anything the boot sequence is still about to create
    // registers as already-disposed instead of outliving this call.
    stopping = true;
    heartbeatAbort.abort();
    networkAbort.abort();
    clearTimeout(nextDelivery);
    disposeAll();
    const bannersUntil = performance.now() + BANNER_GRACE_MS;
    for (let plane = openPlanes.pop(); plane; plane = openPlanes.pop()) {
      try {
        await plane.close();
      } catch (error) {
        // One plane refusing to close must not strand the other.
        console.error("[seorak/collector] a data plane did not close cleanly", error);
      }
    }
    // A tick that is at work ends after the repository, the file or the tool it is at. It has
    // to be over before the lease is given up, because the daemon that takes the lease next
    // writes the same files.
    await Promise.allSettled(ticksAtWork);
    // Only a tick asks for a banner.
    await banners.close(bannersUntil - performance.now());
  };
  let stopPromise: Promise<void> | undefined;
  /** A flush can reclaim the event log, so none may run while lines of it are not imported. */
  let logIsImported = false;
  const stop = (): Promise<void> => {
    stopPromise ??= (async () => {
      await letGo();
      if (logIsImported) await flush();
      await deliveryLoop.stop();
    })();
    return stopPromise;
  };
  let askedToStopAt: number | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    askedToStopAt ??= performance.now();
    if (performance.now() - askedToStopAt < HUNG_STOP_MS) {
      void stop();
      return;
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  // Until the lease is given up: a second signal would otherwise end this process at once,
  // and a lock it holds just then keeps the next daemon from starting until the lock is old.
  // Only a stop that hangs is ended by the next signal.
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    // launchd holds stdout/stderr descriptors open across the process lifetime.
    // Copy-truncate preserves that inode; rename rotation would send all future
    // output into the archived pathname and leave daemon.log empty.
    maintainDaemonLog();
    // Nothing below can work on such a history, and launchd starts a daemon that ends again
    // every few seconds. It goes on when the newer file has been put aside.
    for (let told = false; !stopping && localHistoryState(stateDir) === "newer"; told = true) {
      if (!told) console.error(`[seorak/collector] ${NEWER_HISTORY} Until then nothing is recorded.`);
      await writeHeartbeat();
      await delay(HEARTBEAT_INTERVAL_MS, undefined, { signal: heartbeatAbort.signal }).catch(() => {});
    }
    if (stopping) return await stop();
    const historyImport = await importLegacyEventLog(
      eventsLogPath(),
      stateDir,
      heartbeatAbort.signal,
      importBeats(writeHeartbeat),
    );
    logIsImported = !stopping;
    if (historyImport.accepted > 0) {
      console.log(
        `[seorak/collector] imported ${historyImport.accepted} legacy event(s) into permanent local history`,
      );
    }
    if (historyImport.rejected > 0) {
      console.error(
        `[seorak/collector] retained ${historyImport.rejected} invalid legacy record(s) outside local history; run seorak status`,
      );
    }
    const cursorMigration = migrateLegacySessionCursors();
    if (cursorMigration.removed > 0) {
      console.log(
        `[seorak/collector] migrated ${cursorMigration.removed} legacy session cursor file(s) into the transactional store`,
      );
    }
    if (cursorMigration.retained > 0 || cursorMigration.skipped > 0) {
      console.error(
        `[seorak/collector] legacy session cursor migration retained ${cursorMigration.retained} valid and ${cursorMigration.skipped} invalid file(s) for recovery`,
      );
    }
    try {
      await recoverEventLog();
    } catch (error) {
      // Its holder can be stuck for good. Hooks store their events in the history meanwhile, and
      // each drain asks for the lock again.
      if (!(error instanceof EventLogLockTimeoutError)) throw error;
      console.error(
        "[seorak/collector] the event log is held by another process; nothing is delivered until it is free",
      );
    }
    if (stopping) return await stop();
    console.log(
      WORKER_CONFIGURED
        ? `[seorak/collector] watching ${eventsLogPath()} → ${WORKER_URL}`
        : `[seorak/collector] watching ${eventsLogPath()} (local only, no worker configured)`,
    );
    // Emit a heartbeat immediately so `seorak status` sees a live daemon the moment
    // the service loads (before the first flush / loop tick).
    await writeHeartbeat();

    // The loopback data plane the primary dashboard reads. It is part of the
    // installed app, so it comes up with capture rather than being a server the
    // user starts. A taken port or a missing permission must never take capture
    // down with it: the failure is reported and the daemon carries on.
    if (LOCAL_PLANE_ENABLED) {
      const openDashboard = async (): Promise<void> => {
        const plane = await startLocalPlane({ port: LOCAL_PLANE_PORT });
        openPlanes.push(plane);
        console.log(
          `[seorak/collector] local data plane on ${plane.url}${
            plane.dashboardUrl === null
              ? " (no dashboard bundle installed)"
              : `, dashboard ${plane.dashboardUrl}`
          }`,
        );
        // A refused bundle is not the same as an absent one, and the line above
        // cannot say which without becoming three lines nobody reads. The
        // refusal names itself, on stderr, only when there is one.
        if (plane.dashboardRefusal !== null) {
          console.error(`[seorak/collector] ${plane.dashboardRefusal}`);
        }
      };
      const reportFailure = (error: unknown): void =>
        console.error(
          `[seorak/collector] local data plane did not start on port ${LOCAL_PLANE_PORT}`,
          error,
        );
      const openLater = async (): Promise<void> => {
        try {
          await openWhenFree(openDashboard, heartbeatAbort.signal);
          // A plane that opened while the run ends is closed by the last `letGo()`.
          if (stopping) return;
          dashboardIsDown = false;
          await writeHeartbeat();
        } catch (error) {
          reportFailure(error);
        }
      };
      try {
        await openDashboard();
      } catch (error) {
        dashboardIsDown = true;
        if (isPortTaken(error)) {
          console.error(
            `[seorak/collector] port ${LOCAL_PLANE_PORT} of the dashboard is taken; it is opened when it is free`,
          );
          untilLetGo(openLater());
        } else {
          reportFailure(error);
        }
        await writeHeartbeat();
      }
    }
    // Asked to stop while that plane was binding. Leave here rather than at the
    // next check: the next plane is on a routable socket.
    if (stopping) return await stop();

    // Reconcile any existing tailed Antigravity/Codex/OpenCode sessions against
    // connected local profiles in accounts.json (strictly path-matched, no guessing).
    try {
      reconcileLocalTailedSessionAccounts({ directory: stateDir });
    } catch {
      // Never block daemon startup on account reconciliation.
    }

    // The self-hosted binding: the SAME plane on a routable socket, behind a
    // credential and TLS the operator supplied. Off unless all four settings and
    // a minted credential are present, and `resolveSelfHostedBinding` throws
    // rather than returning anything partial — so a misconfiguration lands here
    // as a loud refusal and no routable socket, never as a weaker plane that
    // looks like it is working. Reasoning:
    // docs/reference/self-hosted-plane-hardening.md.
    try {
      const binding = resolveSelfHostedBinding(process.env, {
        credentialPath: selfHostedCredentialPath(stateDir),
        loopbackPort: LOCAL_PLANE_PORT,
      });
      if (binding !== null) {
        openPlanes.push(await startSelfHostedPlane(binding));
        console.log(
          `[seorak/collector] self-hosted data plane on ${binding.origin} (credential required)`,
        );
      }
    } catch (error) {
      // Capture is never taken down by a remote-access failure, and the loopback
      // plane above is already up. What must not happen is starting anyway.
      console.error(
        `[seorak/collector] self-hosted data plane refused to bind: ${(error as Error).message}`,
      );
    }
    if (stopping) return await stop();
    // The capture toggles have ONE authority per install. On a CONNECTED
    // install that is the worker, and this poll pulls them into the local cache
    // so a toggle flipped on a remote surface reaches every hook process within
    // minutes. On an account-free install there is no worker to ask, and the
    // local plane's own `PUT /settings` writes that cache directly — polling a
    // default localhost URL would only overwrite the user's local choice with
    // nothing.
    if (WORKER_CONFIGURED) {
      await syncCaptureSettings(WORKER_URL, READ_KEY, heartbeatAbort.signal);
      if (stopping) return await stop();
      // Re-entrancy guard, the last of the five ticks in this file to get one.
      // This tick waits for the network, and holds the event loop only for a `ps`
      // when somebody left `settings.lock` behind, not the way a sweep can. That
      // is why it went without one.
      //
      // The hazard is RESPONSE REORDERING, and it is worth naming precisely
      // because the obvious guess is wrong. The obvious guess is a torn file:
      // two syncs staging through one fixed `<capture-settings>.tmp` and one
      // renaming the other's half-written bytes into place. That cannot happen.
      // `writeFileSync` and `renameSync` are adjacent SYNCHRONOUS calls with no
      // await between them, so two ticks can never interleave inside the pair.
      //
      // What they can do is finish out of order. Two syncs in flight, the older
      // one lands second, and the toggles left on disk are the stale ones, which
      // silently reverts whatever the user most recently changed in whichever
      // direction they changed it. Each overlap is also a duplicate request to a
      // provider that is by hypothesis already slow. A guard costs one boolean.
      let syncingCaptureSettings = false;
      managedInterval(() => {
        if (syncingCaptureSettings) return;
        syncingCaptureSettings = true;
        void syncCaptureSettings(WORKER_URL, READ_KEY, heartbeatAbort.signal)
          .finally(() => {
            syncingCaptureSettings = false;
          });
      }, SETTINGS_SYNC_MS);
    }
    await flush();
    if (stopping) return await stop();
    managedInterval(() => void flush(), COMPACT_SYNC_MS);
    // Pick up user-configured repos (repos.config.json) at startup so portfolio
    // momentum covers un-instrumented repos, not just observed session.start cwds.
    if (momentumEnabled()) {
      await registerConfiguredRepos(new Date().toISOString(), heartbeatAbort.signal);
    }

    // fs.watch throws ENOENT until the first hook appends a line, and under launchd
    // KeepAlive that throw is a crash loop on a fresh install. Create the empty log
    // (parents included) before watching; append mode leaves an existing log alone.
    const logPath = eventsLogPath();
    await mkdir(dirname(logPath), { recursive: true });
    await writeFile(logPath, "", { flag: "a" });
    // Commit-history momentum sweep (Capture Roadmap): periodically emit a
    // git.momentum per registered repo, catching manual/non-Claude commits. The
    // appended events get shipped by the same watch→flush path. The enabled gate
    // sits INSIDE the tick (not around the timer) so the Data & capture toggle
    // takes effect without a daemon restart; SEORAK_MOMENTUM=0 still wins.
    // Re-entrancy guard (the delivery side is serialized by EventDeliveryLoop): the sweep
    // runs up to 15 git commands per registered repo for its momentum, two or more for its
    // commits, and a blame per file of a matured session. A backlog of that can outlast
    // the interval, and without this a second tick would re-walk the
    // same not-yet-pruned cursors and re-append the same deterministic-eventId lines
    // (harmless to the rollup — the D1 PK + read-dedup collapse them — but wasted git
    // work + duplicate local-log writes). Bail if a prior sweep is still running.
    const repoSweep = new RepoSweep();
    const readEdits = (limit: AbortSignal): Promise<boolean> => {
      const reading = readUntilCaughtUp(tailAgents, limit, SWEEP_READ_PAUSE_MS);
      untilLetGo(reading.then(() => {})); // the sweep does not wait for it without end
      return reading;
    };
    /** Soon after a start, whose hook only registers the repository. */
    const measureSeen = (): void => {
      if (!momentumEnabled()) return;
      const measuring = repoSweep.measureSeen(heartbeatAbort.signal);
      if (measuring === latestMeasuring) return; // it is waited for since an earlier event
      latestMeasuring = measuring;
      untilLetGo(measuring.then(
        (emitted) => {
          if (emitted > 0) schedule();
        },
        (error: unknown) => {
          console.error("[seorak/collector] could not look for begun sessions", error);
        },
      ));
    };
    let latestMeasuring: Promise<number> | undefined;
    let sweeping = false;
    managedInterval(() => untilLetGo((async () => {
      if (!momentumEnabled()) return;
      if (sweeping) return;
      sweeping = true;
      try {
        const emitted = await repoSweep.tick({ signal: heartbeatAbort.signal, later: untilLetGo, readEdits });
        if (emitted > 0) schedule();
      } catch (error) {
        console.error("[seorak/collector] momentum sweep failed", error);
      } finally {
        sweeping = false;
      }
    })()), MOMENTUM_SWEEP_MS);

    // Intervention sweep: evaluate the sessions of the last 30 minutes against the
    // watches the user configured and RECORD what crossed. It is deliberately separate from the
    // momentum sweep — that one is gated by the capture toggles and spawns git
    // subprocesses, while this one only reads the local database.
    //
    // Recording comes first and delivery second, in that order and never the
    // other way: a recorded fire is the truth about what was measured whether or
    // not a banner ever appeared, so a notifier that is missing or refused
    // permission costs the user the notification and not the history.
    //
    // Never throws out of the tick: a watch engine that can take down the sweep
    // that ships events would cost the user their history to tell them about a
    // cost spike.
    // Not awaited: a notifier may take seconds, and until it ends the tick would refuse to
    // run again.
    const announce = (source: string, fired: readonly Intervention[]): void => {
      console.log(`[seorak/collector] ${source} recorded ${fired.length} fire(s)`);
      void banners.show(fired).then((sent) => {
        console.log(
          `[seorak/collector] ${source} delivered ${sent.delivered} of ${fired.length} fire(s)`,
        );
        // Say it once, and say what is actually true: the fires are recorded and
        // readable, and this machine has no way to show them.
        if (sent.unsupported && !localDeliveryUnsupportedReported) {
          localDeliveryUnsupportedReported = true;
          console.log(
            "[seorak/collector] no desktop notifier on this platform; fires are recorded and readable at /interventions",
          );
        }
      }).catch((error: unknown) => {
        console.error(`[seorak/collector] ${source} could not show its fire(s)`, error);
      });
    };

    let sweepingInterventions = false;
    managedInterval(() => void (async () => {
      if (sweepingInterventions) return;
      sweepingInterventions = true;
      try {
        const fired = sweepLocalInterventions(readLocalSettings());
        if (fired.length === 0) return;
        announce("intervention sweep", fired);
      } catch (error) {
        console.error("[seorak/collector] intervention sweep failed", error);
      } finally {
        sweepingInterventions = false;
      }
    })(), INTERVENTION_SWEEP_MS);

    // Passive multi-agent tailers (Codex, Antigravity, OpenCode): tail append-only
    // transcripts and read-only SQLite watermarks into events on a short poll.
    // Enabled gates sit INSIDE the tick so SEORAK_CODEX / SEORAK_ANTIGRAVITY /
    // SEORAK_OPENCODE kill switches take effect without a daemon restart.
    // Re-entrancy-guarded at the top of the tick.
    const readTranscripts = async (): Promise<Batch> => {
      const tickIso = new Date().toISOString();
      let totalEmitted = 0;
      let rowsLeft = false;
      let isHeldUp = false;
      const onRowsLeft = (): void => void (rowsLeft = true);
      const onHeldUp = (): void => void (isHeldUp = true);
      if (codexTailEnabled()) {
        try {
          const emitted = await sweepCodexRollouts(tickIso, heartbeatAbort.signal, onRowsLeft, onHeldUp);
          if (emitted > 0) {
            console.log(
              `[seorak/collector] codex tail emitted ${emitted} event(s)`,
            );
            totalEmitted += emitted;
          }
        } catch (error) {
          console.error("[seorak/collector] codex tail tick failed", error);
        }
      }
      if (!stopping && antigravityTailEnabled()) {
        try {
          const emitted = await pollAntigravityOnce({ nowIso: tickIso, signal: heartbeatAbort.signal, onRowsLeft, onHeldUp });
          if (emitted > 0) {
            console.log(
              `[seorak/collector] antigravity tail emitted ${emitted} event(s)`,
            );
            totalEmitted += emitted;
          }
        } catch (error) {
          console.error("[seorak/collector] antigravity tail tick failed", error);
        }
      }
      if (!stopping && openCodeTailEnabled()) {
        try {
          const emitted = await pollOpenCodeOnce({ nowIso: tickIso, signal: heartbeatAbort.signal, onRowsLeft, onHeldUp });
          if (emitted > 0) {
            console.log(
              `[seorak/collector] opencode tail emitted ${emitted} event(s)`,
            );
            totalEmitted += emitted;
          }
        } catch (error) {
          console.error("[seorak/collector] opencode tail tick failed", error);
        }
      }
      if (totalEmitted > 0) schedule();
      return { rowsLeft, isHeldUp };
    };
    // The sweep of the repositories asks for a tick as well, which waits for its turn. A git
    // that hangs can make a tick long, so all who ask meanwhile share the next one.
    const tailAgents = shareTurn(() =>
      readTranscripts().catch((error: unknown) => {
        console.error("[seorak/collector] transcript tick failed", error);
        return { rowsLeft: false, isHeldUp: true };
      }));

    // The commits of a session as soon as it ends, under the same toggle as the sweep.
    const endedSessions = new EndedSessions(async (repoIds) => {
      if (!momentumEnabled()) return;
      await repoSweep.credit(repoIds, { signal: heartbeatAbort.signal, later: untilLetGo, readEdits });
    });
    let latestLook: Promise<void> | undefined;
    const watcher = new EventLogWatcher(logPath, () => {
      schedule();
      measureSeen();
      const look = endedSessions.look(heartbeatAbort.signal);
      if (look === latestLook) return; // it is waited for since an earlier event
      latestLook = look;
      untilLetGo(look.catch((error: unknown) => {
        console.error("[seorak/collector] could not look for ended sessions", error);
      }));
    });
    registerDisposable(() => watcher.close());
    watcher.rebind();
    eventLogWatcher = watcher;

    let codexTailing = false;
    managedInterval(() => untilLetGo((async () => {
      measureSeen(); // the event that began a session can come before its repository is registered
      if (codexTailing) return;
      codexTailing = true;
      try {
        await readUntilCaughtUp(tailAgents, heartbeatAbort.signal);
      } finally {
        codexTailing = false;
      }
    })()), CODEX_POLL_MS);

    // Whole-machine hardware, OS load/swap, and process-tree observer (ADR 009).
    // Attributes descendant processes to logged sessions via `(pid, ppid, time)`,
    // folds hourly `machine.load` rollups, emits episodic `machine.command` runs,
    // and delivers `full_machine` and `machine_memory` nudges when triggers fire.
    const machineSampler = new MachineDaemonSampler({ pollMs: MACHINE_POLL_MS });
    let samplingMachine = false;
    managedInterval(() => untilLetGo((async () => {
      if (!machineEnabled()) return;
      if (samplingMachine) return;
      samplingMachine = true;
      try {
        const result = await machineSampler.tick({
          settings: readLocalSettings(),
          signal: heartbeatAbort.signal,
        });
        if (result.firedInterventions.length > 0) {
          announce("machine watches", result.firedInterventions);
        }
        if (result.emittedEvents > 0) {
          schedule();
        }
      } catch (error) {
        console.error("[seorak/collector] machine observer tick failed", error);
      } finally {
        samplingMachine = false;
      }
    })()), MACHINE_POLL_MS);

    // Opt-in local quota probe for connected Claude Code profiles. Where none has
    // quota polling enabled it counts their sessions and asks nobody. Bounded by
    // per-profile cache, 5s HTTP timeout, stagger delay, and Retry-After /
    // exponential backoff.
    let pollingAccountQuotas = false;
    managedInterval(() => untilLetGo((async () => {
      if (pollingAccountQuotas) return;
      pollingAccountQuotas = true;
      try {
        const outcomes = await pollConnectedAccountQuotas({ signal: heartbeatAbort.signal });
        const emitted = outcomes.reduce((sum, item) => sum + item.emittedWindows, 0);
        if (emitted > 0) {
          schedule();
        }
      } catch (error) {
        console.error("[seorak/collector] account quota poll tick failed", error);
      } finally {
        pollingAccountQuotas = false;
      }
    })()), ACCOUNT_QUOTA_POLL_MS);

    // Resource ledger scanner (ADR 011 decision 11): off unless SEORAK_RESOURCES=1.
    // A tick never throws; a fault disables the scanner and records why in its store.
    if (resourcesEnabled(process.env)) {
      const RESOURCES_POLL_MS = resourcesPollMs(process.env);
      const resourceScanner = new ResourceScanner();
      registerDisposable(() => resourceScanner.close());
      let scanningResources = false;
      let resourceScannerReported = false;
      managedInterval(() => void (async () => {
        if (scanningResources) return;
        scanningResources = true;
        try {
          await resourceScanner.tick();
          if (resourceScanner.disabledReason !== null && !resourceScannerReported) {
            resourceScannerReported = true;
            console.error(`[seorak/collector] resource scanner disabled: ${resourceScanner.disabledReason}`);
          }
        } finally {
          scanningResources = false;
        }
      })(), RESOURCES_POLL_MS);
    }

    // Keep the process alive even if the watcher fails, AND each tick watch again if it
    // did and emit the liveness heartbeat so `seorak status` can detect a wedged daemon.
    while (!stopping) {
      maintainDaemonLog();
      watcher.check();
      await writeHeartbeat();
      try {
        await delay(HEARTBEAT_INTERVAL_MS, undefined, {
          signal: heartbeatAbort.signal,
        });
      } catch (error) {
        if (!stopping) throw error;
      }
    }
    await stop();
  } finally {
    // A boot can fail while a signal is already being answered.
    await stopPromise;
    await letGo();
    // A boot that failed after its first drain can have a retry waiting or a drain at work.
    await deliveryLoop.stop();
    activeNetworkSignal = undefined;
    releaseDaemonLease();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
