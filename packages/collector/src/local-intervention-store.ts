/**
 * Persistent intervention ledger for the machine that owns the history.
 *
 * Schema ownership stays in `local-store.ts` (v4 migration creates
 * `local_intervention_fire`). This module is the ledger API only: record a
 * fire with rolling-window dedupe, and list fires inside that same window.
 * Delivery and evaluation live in `local-intervention.ts`.
 *
 * Same sibling-store shape as `local-integration-store.ts`: open the shared
 * history database through `openLocalHistory`, never import the worker.
 */
import { createHash } from "node:crypto";
import type { LocalDay } from "./day-calendar.ts";
import type { DatabaseSync } from "node:sqlite";
import { openLocalHistory } from "./local-store/schema.ts";
import { mapLocalSessionRow } from "./local-store/types.ts";
import { usageReading } from "./usage-counting.ts";

/** The rolling window a fire both dedupes against and is listed from. */
export const LOCAL_INTERVENTION_WINDOW_MS = 24 * 60 * 60 * 1000;
/** How long the fires of the daily watches are kept: a day can last more than 24 hours,
 *  and the zone can change in it. The list still ends after 24. */
export const LOCAL_DAILY_INTERVENTION_RETENTION_MS = 36 * 60 * 60 * 1000;
/** How long the fires about an account's limits are kept: a window resets up to seven days after
 *  its warning, and the sweep tells it once by these rows. The list still ends after 24 hours. */
export const LOCAL_QUOTA_INTERVENTION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Bound on one history read, so a pathological log cannot return unboundedly. */
export const LOCAL_INTERVENTION_HISTORY_LIMIT = 500;

/**
 * Record one fire unless the same identity already fired inside the rolling
 * window. Returns false when it was deduped, so only the caller that actually
 * inserted the row may go on to deliver it.
 *
 * The existence check and the insert are ONE statement: the plane's read path
 * and the daemon's sweep are separate processes against the same file, and two
 * of them evaluating the same crossing a millisecond apart must not both win.
 *
 * A daily watch passes the present `day` and fires once in it for its kind and
 * project. Its key cannot decide that: it holds a date, and after a change of zone
 * the same date can be another day, or the same day have another date. A fire later
 * in the day than `nowMs` counts too, so of two checks at once the slower one finds it.
 */
export function recordLocalInterventionFire(
  fire: {
    kind: string;
    sessionId: string;
    repoId: string;
    triggeredAt: string;
  },
  interventionJson: string,
  dedupeKey: string,
  held: boolean,
  options: {
    directory?: string;
    nowMs?: number;
    dedupeWindowMs?: number;
    day?: LocalDay;
  } = {},
): boolean {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const retentionCutoffIso = new Date(
    nowMs - LOCAL_INTERVENTION_WINDOW_MS,
  ).toISOString();
  const dailyRetentionCutoffIso = new Date(
    nowMs - LOCAL_DAILY_INTERVENTION_RETENTION_MS,
  ).toISOString();
  const quotaRetentionCutoffIso = new Date(
    nowMs - LOCAL_QUOTA_INTERVENTION_RETENTION_MS,
  ).toISOString();
  const dedupeWindowMs =
    typeof options.dedupeWindowMs === "number" &&
    Number.isFinite(options.dedupeWindowMs) &&
    options.dedupeWindowMs >= 0
      ? options.dedupeWindowMs
      : LOCAL_INTERVENTION_WINDOW_MS;
  const dedupeSinceIso = new Date(nowMs - dedupeWindowMs).toISOString();
  const dedupeUntilIso = new Date(nowMs + dedupeWindowMs).toISOString();
  const { day } = options;
  const firedAlready =
    day === undefined
      ? "dedupe_key = ? AND triggered_at > ? AND triggered_at < ?"
      : "kind = ? AND repo_id = ? AND triggered_at >= ? AND triggered_at < ?";
  const database = openLocalHistory(options.directory);
  try {
    // A fire in the future was recorded before the device clock was set back. One that
    // was told belongs to now, for the list and for the window. One that quiet hours
    // held at the wrong time told nobody, and one a window away says nothing about now.
    database
      .prepare(
        `DELETE FROM local_intervention_fire
          WHERE dedupe_key = ? AND triggered_at > ? AND (held = 1 OR triggered_at >= ?)`,
      )
      .run(dedupeKey, nowIso, dedupeUntilIso);
    database
      .prepare(
        `UPDATE local_intervention_fire
            SET triggered_at = ?2,
                intervention_json = json_set(intervention_json, '$.triggeredAt', ?2)
          WHERE dedupe_key = ?1 AND triggered_at > ?2`,
      )
      .run(dedupeKey, nowIso);
    const changes = database
      .prepare(
        `INSERT INTO local_intervention_fire (
           fire_id, dedupe_key, kind, session_id, repo_id,
           intervention_json, held, triggered_at, created_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM local_intervention_fire
             WHERE ${firedAlready}
          )`,
      )
      .run(
        createHash("sha256")
          // `\u0000` as an ESCAPE, never a literal NUL. One raw NUL byte makes
          // the file read as BINARY to grep and every other text tool, which
          // silently hides every symbol from anyone auditing the module.
          // `CURSOR_SEPARATOR` in local-store.ts documents the same rule; the
          // two are the same decision and must stay spelled the same way.
          .update(`${dedupeKey}\u0000${fire.triggeredAt}`)
          .digest("hex"),
        dedupeKey,
        fire.kind,
        fire.sessionId,
        fire.repoId,
        interventionJson,
        held ? 1 : 0,
        fire.triggeredAt,
        nowIso,
        ...(day === undefined
          ? [dedupeKey, dedupeSinceIso, dedupeUntilIso]
          : [fire.kind, fire.repoId, day.start, day.end]),
      );
    if (Number(changes.changes) === 0) return false;
    // Prune past the retention window in the same call, so only a day that records
    // something deletes. The list reads one rolling day.
    database
      .prepare(
        `DELETE FROM local_intervention_fire
          WHERE triggered_at <= CASE
            WHEN kind IN ('daily_cost_cap', 'project_spend_share') THEN ?
            WHEN kind IN ('account_quota_high', 'account_quota_reset') THEN ?
            ELSE ?
          END`,
      )
      .run(dailyRetentionCutoffIso, quotaRetentionCutoffIso, retentionCutoffIso);
    return true;
  } finally {
    database.close();
  }
}

/**
 * Fires inside the rolling window, newest first, as stored JSON strings.
 *
 * The caller decodes: this module owns the table, not the `Intervention`
 * contract, and a row that no longer parses must be dropped by the layer that
 * knows the shape rather than half-read here.
 *
 * A fire that rested on miscounted usage is not listed. Its row stays, and `miscounted`
 * asks for exactly those. `dayStartOf` says when the day began that an alert about
 * "today" speaks of.
 */
export function listLocalInterventionFires(
  options: {
    directory?: string;
    nowMs?: number;
    limit?: number;
    miscounted?: boolean;
    dayStartOf: (firedAtMs: number) => string;
  },
): string[] {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(
    nowMs - LOCAL_INTERVENTION_WINDOW_MS,
  ).toISOString();
  const limit = Math.max(
    1,
    Math.min(
      LOCAL_INTERVENTION_HISTORY_LIMIT,
      options.limit ?? LOCAL_INTERVENTION_HISTORY_LIMIT,
    ),
  );
  const database = openLocalHistory(options.directory);
  try {
    const restsOnMiscounted = miscountedFires(database, cutoffIso, options.dayStartOf);
    const statement = database.prepare(
      `SELECT kind, session_id, triggered_at, intervention_json FROM local_intervention_fire
        WHERE triggered_at > ? AND triggered_at <= ?
        ORDER BY triggered_at DESC, created_at DESC, fire_id DESC`,
    ) as unknown as { iterate(...values: string[]): Iterable<StoredFire> };
    const listed: string[] = [];
    for (const row of statement.iterate(cutoffIso, nowIso)) {
      if (restsOnMiscounted(row) !== (options.miscounted === true)) continue;
      listed.push(row.intervention_json);
      if (listed.length === limit) break;
    }
    return listed;
  } finally {
    database.close();
  }
}

interface StoredFire {
  kind: string;
  session_id: string;
  triggered_at: string;
  intervention_json: string;
}

/** The kinds that compare what one session used. */
const SESSION_USAGE_KINDS = new Set(["cost_spike", "high_burn_rate", "token_budget"]);
/** The kinds that compare what a whole day used. */
const DAY_USAGE_KINDS = new Set(["daily_cost_cap", "project_spend_share"]);

function miscountedFires(
  database: DatabaseSync,
  windowStart: string,
  dayStartOf: (firedAtMs: number) => string,
): (fire: StoredFire) => boolean {
  const usage = usageReading(database);
  const sessionRow = database.prepare("SELECT * FROM local_session WHERE session_id = ?");
  const gapOf = (raw: unknown): string | null =>
    raw === undefined
      ? null
      : (mapLocalSessionRow(raw as Record<string, unknown>, usage).usageCountedSince?.[0]?.since ??
        null);
  /** Usage up to here was partly miscounted, whichever session it was. */
  let newest: string | null | undefined;
  const newestGap = (): string | null => {
    if (newest !== undefined) return newest;
    // One without an event since then has no usage on a day that a listed fire speaks of.
    newest = database
      .prepare("SELECT * FROM local_session WHERE last_event_at >= ?")
      .all(dayStartOf(Date.parse(windowStart)))
      .map(gapOf)
      .reduce((a, b) => (a === null || (b !== null && b > a) ? b : a), null);
    return newest;
  };
  return (fire) => {
    if (SESSION_USAGE_KINDS.has(fire.kind)) return gapOf(sessionRow.get(fire.session_id)) !== null;
    if (!DAY_USAGE_KINDS.has(fire.kind)) return false;
    const gap = newestGap();
    // A fire after the last such call still added it to its day.
    return gap !== null && gap >= dayStartOf(Date.parse(fire.triggered_at));
  };
}
