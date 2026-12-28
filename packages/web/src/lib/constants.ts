/** Polling timing constants (milliseconds). */

/** Default interval between HTTP poll cycles. 30s keeps a single open dashboard tab
 *  inside the Workers KV free-tier read cap (100k/day) even with a full index, and
 *  with /overview behind a conditional GET an unchanged poll is one D1 version row. */
export const POLL_MS = 30_000;

/** Slow-mode poll interval after repeated failures — genuinely SLOWER than POLL_MS
 *  (was equal, a no-op) so a server in distress is polled at half the rate, easing
 *  back-pressure while still recovering quickly on the first success. */
export const SLOW_POLL_MS = 60_000;

/** Live-board cadence WHILE a session works or began to wait for the developer in
 *  the last 30 minutes. GET /live reads bounded pages of the D1 projection and no KV:
 *  about 10,800 requests from one tab that stays visible for a day. The heavy
 *  /overview body stays on the slow 30s cadence behind a 304. */
export const LIVE_POLL_MS = 8_000;

/** Live-board cadence WHILE nothing is live, or only sessions that have waited for
 *  the developer for 30 minutes. Slow enough to stay idle-cheap
 *  (~1.4k requests/day), fast enough to notice a NEW session within a minute: the
 *  activity gate that keeps an idle open tab cheap (§ADR-006). */
export const LIVE_IDLE_POLL_MS = 60_000;

// --- Display limits ---

/** Max recent sessions shown in the project view sidebar. */
export const MAX_DISPLAY_SESSIONS = 8;

/** Max recent sessions retained for project-level analytics. */
export const MAX_RECENT_SESSIONS = 24;
