# Ship status

What is built vs planned. Update here when status changes. Detail lives in [specs/](./specs/). Product intent: [VISION.md](./VISION.md).

## Current release decision

Launch readiness for the **managed** service, which is what "release" gates on,
is an operational record of that service: provider credentials, hosted account
telemetry, storage budgets and recovery points, and app-store distribution. It is
held by whoever operates the service and is not part of the open core.

Nothing below is gated on it. The local product ships from this repository, and
the collector, the dashboard, and the shared contracts are released on their own
terms.

---

## Product bets

| Priority | Bet | Stance |
|----------|-----|--------|
| **1** | Period clarity across projects and agents | **Shipped (v1)**: direct-SQLite CLI summaries and scriptable gates; web Overview = unified operational cockpit + opt-in Summary fade read |
| **2** | Developer model (honest, period-scoped) | **Shipped (desktop v1)** — identity portrait narrative, clickable evidence citations, honest forming state, Ship vs Line Survival daypart toggle, Line Survival Balance with accrual delta, project scope; zero peer norms |
| **Long-term 1** | Versioned read-only API/query contract | **Implemented and live** - distinct scoped authority, external refs/cursors, grounded period/session/outcome/Replay projections, mounted v1 HTTP reads, and owner UI for one-time secret issuance, scopes, expiry, project/date limits, inventory, and revoke |
| **Long-term 2** | Private MCP | **Implemented and mounted**: eight shared read-only tools (`period_summary`, `list_sessions`, `get_session_outcome`, `replay_lens`, `resolve_session` per [ADR 007](./adr/007-native-session-resolve-and-launcher-labels.md), plus agent workflow tools `preflight`, `verify_run`, and `repo_scoreboard` per [ADR 010](./adr/010-independent-performance-and-verification-layer.md)) across loopback, self-hosted, and managed cells, plus five loopback-only local resource tools (`capacity_check`, `machine_footprint`, `list_resources`, `session_footprint`, and `leak_report` per [ADR 011](./adr/011-machine-footprint-ownership-and-approved-reclaim.md), **13 tools total on loopback**). Collector loopback/self-hosted MCP uses a distinct exact-audience static `srkx_` bearer and no OAuth discovery; managed owner cells keep authorization code + PKCE, refresh rotation/replay revocation, RFC 9728/8707 discovery, `srmcp_` tokens, durable revoke retry, and content-free audit. The released official TypeScript client passes locally and over real self-hosted TLS |
| **Long-term 3** | Public developer profile and project gallery | **Implemented foundations, temporarily hidden** - owner-controlled extraction, frozen activity/streak and project evidence, durable ordered delivery, revoke supersession, and account-deletion retirement remain intact. User-facing routes, navigation, Settings publication controls, metadata/discovery documents, and public web/search/API/MCP reads are default-off until a separate launch review |
| none | Agent control (approve, deny, stop, steer from Seorak) | **Out of scope** ([ADR 008](./adr/008-seorak-observes-and-does-not-control-agents.md)); a read-only multi-session phone cockpit stays parked |
| beta gate | Paid Pro tier | Free and Pro contain the same product capabilities; Pro sells Seorak-operated infrastructure and adds no exclusive feature. Billing integration (Checkout, Portal, signed webhook reconciliation, per-provider grant ledger, and durable cell-sync outbox) is implemented; live billing is not enabled and no owner has been charged ([ADR 004](./adr/004-per-cell-archive-and-live-sync-topology.md)) |

---

## Shipped

| Area | Note |
|------|------|
| Claude Code capture | Hooks + daemon; durable queue; compatibility gates ([event compatibility](./reference/event-ingest-compatibility.md)) |
| Codex capture | Rollout tailer; tokens, estimated cost, quota ratio, multi-file patch attribution, and 30m idle inferred `session.delta` + `session.integrity` ([multi-tool](./specs/multi-tool.md)) |
| Multi-model & open ingest | Google Antigravity transcript + SQLite lineage tailer, Gemini CLI hooks, Cursor 2.4+ hooks, OpenCode SQLite tailer, `seorak mcp setup` across all 5 MCP-capable coding agents, and authenticated `POST /v1/ingest` + `seorak emit` + zero-dependency TypeScript/Python emitter SDKs for external orchestrators ([ADR 010](./adr/010-independent-performance-and-verification-layer.md), [open-local-ingest](./specs/open-local-ingest.md)) |
| Run verification & contention | Deterministic `RunVerificationReceipt` (`clean`, `stale_verification`, `hygiene_warning`, `unverified`), local git diff hygiene counts, live file-collision radar, subagent DAG trees, cross-agent rescues, and `seorak preflight` / `verify` / `scoreboard` / `fleet` CLI commands ([ADR 010](./adr/010-independent-performance-and-verification-layer.md)) |
| Worker ingest + aggregates | Session projection, event log, retention, fail-closed cutover |
| Intervention (16 stats + push) | Local desktop notifications for every watch but `session_ended`, and a worker push engine for every watch but the three that only the machine itself can read (`machine_memory`, `account_quota_high`, `account_quota_reset`), quiet-hours override, delivery ledger, and cell-local alarm scheduler deployed to dogfood; production APNs and clean one-day/seven-day scheduler timing remain unverified |
| Notification settings | Global and per-project threshold overrides on both web and mobile, gated by resident agent and machine-observer watch availability |
| Public `/capture` coverage page | Code-driven capability, open-ingest, watch-availability, and privacy matrix rendered directly from `CAPABILITY_REGISTRY` and `SIGNAL_CATALOG` |
| Web dashboard | Overview (unified operational cockpit + Summary fade read + Ask panel), Runs (`/dashboard/replay`), Agents, Compare, Model, Footprint ([ADR 011](./adr/011-machine-footprint-ownership-and-approved-reclaim.md)), Project, Settings, and Jump palette |
| Compare | Period-first all-work or one-project adjacent windows; explicit repo A/B secondary mode; stable repo ids; honest-empty prior legs |
| Agents compare | Always in sidebar; honest-empty until 2+ agents; fair cells only |
| Terminal (`seorak`) | Direct-SQLite CLI summaries, grounded stat chat (`ask`, `chat`), daemon lifecycle (`setup --resources`, `restart`/`reload`), local history inspection (`local history-reach`, `local export`), and scriptable gates (`status`, `fleet`, `preflight`, `verify`, `scoreboard`, `dashboard`) |
| Mobile | Apple/GitHub/Google device sign-in contract, least-privilege mobile/read credentials, atomic Personal/Shared selection and change-home revocation, identity-bound reauthenticated deletion, 6-agent `AgentMark` monograms (clearing P2), Home / Projects / Session Detail / Settings with Run Verification receipts, live file collisions, subagent lineage, and machine saturation, explicit offline/stale/malformed states, notification authorization recovery, warm/cold push routing, shared settings truth, live + watches; local/simulator proof only, no stat rooms |
| Per-repo `dailyTrends` | On `ProjectRollup`; honest-empty like global trends |
| Replay (Runs) | Branching trace waterfall, swarm timeline, and Run Verification receipt rail (`/dashboard/replay`); capacity-bounded |
| Line survival / ship rate | 3d, 7d, and 30d git `session.linesurvival` sweeps and ship rate across all 6 native adapters plus open ingest, collapsed to the highest matured horizon per session |
| Commits, waits, and failed checks | What runs cost by whether a commit landed while they ran, waits for the person by kind, and the way from a failed check back to a pass of the same kind: in the overview's `performance`, `period_summary`, `seorak --days`, and `ask` / `chat`. Null for a kind of wait that no session in the period reports; as installed, Claude Code reports every kind and Gemini CLI waits for an approval |
| Surface data access | Shared freshness / LKG / unavailable contract ([ARCHITECTURE](./ARCHITECTURE.md#surface-data-access)) |
| Observability | First-party client path; its acceptance record is held with the managed service |
| Hosted owner cells | Website, hosted worker, public directory, and sign-in service are live; product posture, control-plane binding, provision and account-cleanup jobs, session handoff, and collector/mobile pairing are implemented |
| Shared workspaces | Personal cells plus isolated workspace cells, 2-5 member invites, member-bound capture, responsible-person intervention routing, collector home selection, web home switcher, and one-at-a-time mobile Personal/Shared selection |
| Dashboard auth | Apple + GitHub + Google OAuth control plane; one-time cell handoff; no normal pasted-token UX |
| Collector install | `setup` is the primary command and `init` remains compatible. The `0.2.0` repository candidate stages a durable per-user runtime for npx launches and renames the CLI's npm package from `@seorak/collector` to the unscoped `seorak`, so `npx seorak setup` resolves on the package name and the `collector` bin alias is gone. `seorak@0.2.0` published to npm on 2026-08-16 with both an npm publish attestation and a SLSA v1 provenance attestation naming the public repo's `.github/workflows/publish.yml` on `refs/heads/main`. It authenticated with a short-lived granular token carrying the 2FA bypass, because npm refuses to bind a trusted publisher to a package that does not exist; provenance never depended on that, and binding OIDC retires the token. `@seorak/collector@0.1.1` remains the last published release under the old name. `@seorak/types@0.2.0` and `seorak@0.3.0` published to npm on 2026-09-27 from the public repo's `publish.yml`, both over trusted publishing (OIDC, no token): `seorak`'s trusted publisher was bound that day, which retires the first-publish token path. `@seorak/types@0.3.0`, `@seorak/dashboard@0.2.0`, and `seorak@0.4.0` published to npm on 2026-12-28 from the public repo's `publish.yml` over OIDC trusted publishing |
| Project identity repair | Root-commit ledger; historical merges explicit in web settings |
| Account-free local plane | `seorak setup` succeeds with no worker; `seorak init` is the supported compatibility alias. The collector's loopback plane on 4317 serves the **primary** dashboard over the public route contract with no operator credential. Fifteen of seventeen surfaces are served on loopback, and ten on the self-hosted binding, which leaves out the loopback-only `footprint`, `preflight`, `sessionVerify`, `capacity`, and `accounts`. The two that answer 501 are not owed derivations: `deliveryHealth` reports on a delivery path the collector does not have, and `publication` needs an operated directory to publish to ([ADR 003](./adr/003-one-primary-ui-over-a-modular-data-plane.md)). `integrations` atomically serves owner management, sixteen `/api/v1` HTTP reads on loopback (eleven shared + five loopback-only resource reads; eleven on self-hosted), and static-bearer MCP (thirteen tools on loopback, eight on self-hosted); `sessionOutcome`, `developerModel`, and `interventions` are also derived from local history |
| Self-hosted plane | The same collector plane also binds a routable interface behind a minted credential and TLS it terminates itself, reporting `remote` / `self-hosted` with no lifecycle window. Off unless four settings and a minted credential are all present, and a partial configuration refuses to bind ([hardening](./reference/self-hosted-plane-hardening.md)). Exercised over real TLS in `self-hosted-plane.test.ts`, including every surface the descriptor declares; not yet operated on a routable host |

## Code-complete, deployment unverified

| Area | Note |
|------|------|
| Public web + installed-client beta | Website, hosted worker, public directory, and sign-in service are live. Local contracts prove provider paths, repeat identity binding, browser session revoke, collector login, package setup, scoped ingest, mobile callback/redemption, pair revocation, deletion scheduling/finalization, and Shared-member purge. Signed physical iOS proof remains an external gate |
| Live Activity / Dynamic Island | Needs production Fly dispatcher, production worker binding, and signed physical-device proof |
| App Store submission | Sign in with Apple and exact-identity deletion are code-complete; candidate metadata is versioned, and unsigned structure passes. Production provider/deletion proof, Apple Distribution archive, App Store Connect record/numeric `ascAppId`, TestFlight, review metadata/decision, and physical-iPhone proof remain |

## In progress

| Area | Note |
|------|------|
| Developer model | Identity portrait, conditional daypart payoff (Ship Rate & Line Survival toggle), Line Survival Balance with accrual delta, project scope, and honest forming state ship on desktop web. Web only by decision, not omission ([introspection](./specs/introspection.md)) |

## Planned (product)

| Area | Note |
|------|------|
| Managed cloud launch | External provider credentials, production Personal/Shared cell provisioning, and App Store distribution |

## Implemented locally or not wired

| Area | Note |
|------|------|
| Grounded stat chat (`Ask ⌘K` + CLI) | Two-tier grounded stat chat shipped across loopback (`POST /chat`, `GET/PUT /chat/config`), CLI (`seorak ask`, `seorak chat`), web (`Ask ⌘K` with sidebar trigger, thread persistence, context-aware suggestions, drillable citations, and local/BYOK model drawer), and hosted worker (`POST /chat` gated by `chatQuota.ts` 20k/1.2k ceilings and `system:chat-disabled` kill switch) |
| Paid entitlements | Canonical Free/Pro/Teams capabilities, bounded server grants, a provider-keyed grant ledger with a derived winner, and a test-only Stripe adapter with Checkout, Portal, signed webhook reconciliation, status UI, deduplication, stale-event protection, verified price amounts, and a durable cell-sync outbox are implemented; purchasing fails closed without configuration and no live product is configured |
| Local-first history | Permanent SQLite capture, local dashboard/report/replay/export, idempotent legacy import, and private local archive key are implemented |
| Local and managed lifecycle | `packages/types/src/data-plane.ts` defines the plane descriptor, managed coverage, lifecycle window, 30-day recovery window, published archive allowance, and rebaseline handshake, and `packages/types/test/data-plane.test.ts` proves the refusals. Web Settings renders the plan, the exact remote-service-end and hosted-deletion dates, and managed-copy coverage from that contract (`ManagedPlanSection`, `managedPlanCopy`). Whether a plane reports those values, the customer recovery export, and the wired rebaseline are separate work |
| Whole-machine observer | The collector reads the machine once and samples load, swap, and the process tree; attributes processes to projects by path and to Claude Code and Codex sessions by pid; emits `machine.load` and `machine.command`; fires `full_machine` on both local and worker planes; and serves `OverviewSnapshot.machine` across web, mobile, terminal, and `startedIntoFullMachine` on private v1 session reads ([ADR 009](./adr/009-whole-machine-load-and-process-tree-observation.md)) |
| Compact managed sync | Versioned encrypted collector protocol plus owner-scoped D1, R2, and Durable Object adapters are implemented locally; production resources, migrations, and deploy remain approval-gated |
| Private integrations | **In an owner cell and on the local plane.** Collector loopback and self-hosted bindings mount secret-free owner inventory, issue/revoke, `/api/v1` reads (eleven shared routes on both bindings plus five loopback-only resource reads for sixteen total on loopback), and `/mcp/private` (eight shared tools plus five loopback-only resource tools for thirteen total on loopback) together. They use separate exact-audience static `srkx_` API/MCP grants with mandatory expiry, scopes, restrictions, persistent budgets, opaque refs/cursors, honest-empty DTOs, and bounded content-free audit; operator and integration credentials never cross. The dashboard offers static MCP only on local/self-hosted and displays each raw token once. Managed owner cells retain their separate `srmcp_` OAuth authority and durable revoke outbox; hosted OAuth is not claimed before the control plane and real IdPs are provisioned ([ADR 002](./adr/002-private-api-mcp-and-public-projection.md)) |
| Public developer directory | **Temporarily hidden.** Public routes, navigation, discovery documents, profile/project pages, publication controls, and public reads are default-off. The separate D1, publication delivery, projection storage, revocation, owner extraction, management routes, and account-deletion foundations remain intact for a later reviewed launch |

---

## Open questions

- **Surface allocation** — unvalidated with users. Mobile bet: live + interrupts on phone, retrospective on web ([surfaces](./specs/surfaces.md)). The developer model is the first pillar to ship web-only *on that bet* rather than by omission; if the bet resolves the other way it is the first thing to revisit.
- **Distribution launch** — architecture and package path are decided; the open
  gate is operational publication/deployment under the real npm, IdP,
  Cloudflare, and DNS accounts.

- **Managed storage allowance** — published as 2 GB new archive per month and
  20 GB retained per home, asserted against the modelled economics by
  `scripts/hosted-cost-model.test.mjs`. It has never been tested against real
  cohort usage, because no managed home exists yet.
- **Open core** - [ADR 005](./adr/005-open-core-repository-and-free-ui-packaging.md)
  is **accepted, 2026-08-04** and **amended 2026-12-27**. Phases A, B, and
  C0-C3 are complete. The public core includes the complete primary UI under
  Apache-2.0, with one-way boundaries enforced by `open-core:check` and
  `boundaries:check`. **C2 is done** (2026-08-10): the private rename freed the
  public repository name `twinkling-reality/seorak`. **C3 is complete**
  (2026-08-10): public `twinkling-reality/seorak` launched from a single
  reviewed initial commit with Apache-2.0 `LICENSE` at root, `@seorak/types@0.1.0`,
  `@seorak/dashboard@0.1.0`, and `@seorak/collector@0.1.0` published with
  provenance, and trusted publishing (OIDC, split `build`/`publish` jobs behind
  the `npm-publish` environment on `main`) replaced all publish tokens from
  `@seorak/collector@0.1.1` onward. After the CLI rename to unscoped `seorak`,
  `seorak@0.2.0` published on 2026-08-16, `@seorak/types@0.2.0` and
  `seorak@0.3.0` published on 2026-09-27, and `@seorak/types@0.3.0`,
  `@seorak/dashboard@0.2.0`, and `seorak@0.4.0` published on 2026-12-28 over
  trusted publishing. Under the
  2026-12-27 ADR 005 amendment, Stage C4's deletion of public packages from the
  private development monorepo is retired: active development stays in one
  monorepo and releases export the verified, self-building public tree to
  `twinkling-reality/seorak`.
- **90-day range** — least used, most expensive to build; product call whether it stays. Capacity may `413` before plan policy does.
- **Activity-proportional scheduling** — rollups advance on ingest and the local
  and deployed dogfood release uses one Durable Object alarm per isolated cell
  for delivery retry, live-session aging, and retention. Exact-version telemetry
  and a clean one-hour D1 query-shape window are within budget; one-day/seven-day rows, requests, duration,
  retries, and idle behavior still must be measured before claiming hosted
  readiness.
- **Mobile parse vs web zod** — deliberate; parity tests hold the seam ([ARCHITECTURE](./ARCHITECTURE.md#surface-data-access)).

Deploy/install open items: [SETUP](../SETUP.md#open-questions).
