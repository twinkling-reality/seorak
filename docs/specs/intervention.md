# Intervention

User-set attention boundaries during a live session. Intervention is the
actionable layer of Seorak's performance record. Local delivery helps at the
computer, while remote delivery serves **away oversight**. Parent:
[VISION.md](../VISION.md).

---

## Meaning

Reach the developer *while the session is still changeable* when a measured
condition crosses a boundary the developer chose. The nudge may be local or
remote. It is not a post-mortem, gamification to code more, or enforcement that
stops an agent. Enforcement is out of scope: Seorak observes and never controls
an agent ([ADR 008](../adr/008-seorak-observes-and-does-not-control-agents.md)).

| | Intervention (nudge) | Developer model |
|---|---------------------|-----------------|
| When | During session | Over weeks |
| Goal | Change course now | Learn your patterns |

Introspection may help a developer decide which existing settings to revisit,
but that decision remains theirs. Seorak does not convert an observed pattern
into a rule, change a threshold, or modify future agent behavior automatically.

---

## Flow

```
collector → worker → evaluate thresholds → D1 fire ledger → D1 outbox → push → APNs
```

API: `GET/PUT /settings`, `GET /interventions`, `GET /delivery-health`.

Code: `packages/worker/src/intervention.ts`,
`packages/worker/src/deliveryHealth.ts`,
`packages/types/src/notification-catalog.ts`,
`packages/types/src/delivery-health.ts`, web/mobile Alerts settings.

---

## Shipped: 16 stats (local + worker push)

| Stat | Default | Use |
|------|---------|-----|
| `cost_spike` | $5 / session | Runaway spend |
| `high_burn_rate` | $0.50 / min | Accelerating cost |
| `long_session` | 60 min | Time box |
| `stuck_loop` | 3 errors / 5 repeats, the last under 30 min old; the failed calls of one reply to the same tool, one after the other, are one try, and each subagent is judged on its own | Agent spinning |
| `went_cold` | 10 min silence | Forgotten session |
| `full_machine` | 1x cores + >= 2-core command | Heavy command started into an already-full machine, evaluated on both local and worker planes ([ADR 009](../adr/009-whole-machine-load-and-process-tree-observation.md)) |
| `machine_memory` | 4 GiB reserve / 256 MiB/min swap growth | Machine running out of memory |
| `file_collision` | event (`!sameRootTree`) | Two independent active sessions editing the same file in one checkout ([ADR 010](../adr/010-independent-performance-and-verification-layer.md)) |
| `stale_verification` | 1 unverified edit | Session edited files that its strongest passing check has not seen, also when a check failed since, which the alert then names ([ADR 010](../adr/010-independent-performance-and-verification-layer.md)) |
| `daily_cost_cap` | $20 / day | Budget (off by default) |
| `project_spend_share` | 70% of today's spend | One project dominating the day (off by default) |
| `token_budget` | 500k tokens / session | Budget in tokens (off by default) |
| `account_quota_high` | 85% / 95% of a 5h or 7d window | Account close to its limit (off by default) |
| `account_quota_reset` | event | Account has headroom again, with the new percentage once one was read (off by default) |
| `session_ended` | event | Optional summary |
| `first_error` | event, under 30 min old | Early failure |

Each: enable/disable, numeric thresholds, optional `alwaysNotify` (break quiet hours). `session_ended` and `first_error` are off by default too. Both planes evaluate every stat but four: `machine_memory`, `account_quota_high`, and `account_quota_reset` run only locally, `session_ended` only on the worker.

**Customization:** global settings (web + mobile); per-project mute; per-project threshold overrides (web + mobile). Quiet hours + timezone. Precedence: stored settings → env `SEORAK_*` (worker only) → defaults. Merged projects have one override between them: the one of the project they are merged into, or, where it has none, the one of a merged project. Settings show that one, and a save of it replaces the ones it stands for. The Live Activity's per-project mute follows the same rule.

**Honesty:** fire only on real measured crossings. A fire and an accepted delivery are different facts. Failed or malformed dispatcher responses never advance delivery truth. `[]` from `/interventions` means “nothing tripped” only after a successful validated read.

**A session that goes on after its end:** a new start under the same id, or a tool call, opens it again. `long_session` and the clock of the Live Activity then count from there, unless the end and the next report arrive together: the activity stays, and so does its clock. `stuck_loop` and `first_error` count only the calls after its last end, also when that end arrives late. `cost_spike`, `token_budget` and `high_burn_rate` keep the totals and the time of the whole session, so what an earlier day cost is not called spending now. No watch that reads one session fires on one that is only opened again: something has to happen in it first. `file_collision` counts it as open. A session that only fell silent, and reported no end, still counts from its first start. Both planes follow this rule (`npm run watch-parity:test`). A nudge still comes once in 24 hours for each session and stat, so a session that goes on the same day does not repeat one it already sent.

**What "today" is:** for `daily_cost_cap` and `project_spend_share` it is the calendar day in the time zone that the person chose (`calendar` in the settings), else in that of the quiet hours while they are on, else in that of the computer. The hosted plane has no computer to go by and takes UTC. It runs from the first moment of that date to the first moment of the next, so it usually lasts 23 or 25 hours when the clocks change. Each comes once since the present day began, `project_spend_share` once for each project, also after the zone has changed.

Delivery health is ledger history over 30 days by APNs environment — unobserved vs measured zero stay distinct. APNs acceptance is not device receipt.

Live Activity (ambient state) is separate — `live-activity-settings.ts`.

---

## Gaps (not a commitment schedule)

| Shape | Today |
|-------|--------|
| Time boxes | Partial: `long_session`, quiet hours |
| Budget | Partial: `daily_cost_cap` (USD, cross-project) |
| Project % / token thresholds | Partial: `project_spend_share` (share of today's spend), `token_budget` (per session) |
| Automatic pattern-informed rules | Not planned; the developer changes settings after reviewing their own evidence |
| Sub-minute firing | Partial: `full_machine` and `machine_memory` on the local 15 s machine tick; most others wait for a sweep, every 5 min locally and within 10 min on the worker |
| Act for you (auto-stop, remote approve) | Out of scope ([ADR 008](../adr/008-seorak-observes-and-does-not-control-agents.md)); the program that hosts a session controls it |
