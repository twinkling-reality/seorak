# Product vision

**Seorak is the performance layer for agentic development.** It gives an
individual developer and their coding agents a deterministic, zero-LLM-tax view
of performance, run verification, contention, and outcome durability across
projects, models, and parallel sessions.

**Buyer:** the developer. Not a manager. Not HR.

---

## The problem

Agentic coding spreads execution across many repos, worktrees, subagent swarms, and tools (Claude Code, Codex, Google Gemini CLI and Antigravity, Cursor, OpenCode, and custom orchestrators). Cost, stale verification, silent test shortcuts, file collisions, and thrash are easy to miss, and vendor usage pages answer only “how many tokens.”

They do not answer “did this run actually re-verify after its final edit,” “are two concurrent agents colliding on the same files,” “which models and tools produce code that survives in git,” or “do I need to look right now.”

Seorak does not maximize keyboard hours. It measures the **performance and integrity of the work**, never grades the person. Honest-empty beats invented trends.

---

## Core product loop

Seorak turns a private record of agentic development into a human-directed
feedback loop:

1. **Insight:** see agent activity, cost, failures, and outcomes across projects
   and tools.
2. **Intervention:** set the boundaries that determine when a live run needs
   attention.
3. **Introspection:** review when, where, and with which tools work tended to
   hold up, then decide what to change.

The developer closes this loop. Seorak supplies measured evidence and
user-chosen boundaries. It does not infer an unmeasured causal explanation,
grade the person, prescribe a personal playbook, change intervention settings,
or modify future agent behavior automatically.

---

## Three jobs

| Job | Question | Cadence |
|-----|----------|---------|
| **Period clarity** | How did this day / week / month go across projects and agents? | Session → weeks |
| **Developer model** | Who have I been lately as a developer, and when does my work tend to last? | Weeks → months |
| **Away oversight** | When an agent needs me (or is wasting a session), can I see it and act without sitting at the laptop? | Live |

Everything in the product should serve one of these. Supporting machinery (capture, replay, live surfaces, intervention nudges) is how the jobs get done, not a fourth peer mission.

| Support | Serves |
|---------|--------|
| Session stat (terminal, web, mobile) | Clarity + away oversight |
| Web Overview (unified operational cockpit) | Period clarity evidence and drill |
| Web Compare (same scope, adjacent equal windows) | Period clarity change over time |
| Terminal CLI (`seorak`, `fleet`, `preflight`, `verify`) | Period clarity and scriptable gates |
| Intervention (local or remote nudge when user-set thresholds cross) | Away oversight + in-session course correction |
| Replay (branching swarm waterfall and verification receipts) | Period clarity |
| Developer model (`GET /developer-model`) | Developer model |

Surface jobs: [specs/surfaces.md](./specs/surfaces.md). Ship state: [STATUS.md](./STATUS.md).

---

## Build focus and long-term roadmap

**Build for value you feel without a paid story:**

1. **Period clarity**: make the window answerable. The CLI prints instant direct-SQLite operational summaries and scriptable gates; web Overview delivers a unified fixed-hierarchy operational cockpit with inline drill tabs and a `Cmd+K` jump palette.
2. **Developer model** — period-scoped identity and payoff from measured data; self-baselines and Claude-vs-Codex on *your* work only. No peer norms, no person grades.

**Long-term roadmap (sequenced, not current build focus):**

1. **Versioned read-only API/query contract** — turn Seorak's typed query contracts into a stable external foundation for grounded period, session, outcome, and Replay evidence without exposing raw captured content.
2. **Private MCP** — expose a least-privilege MCP surface over the versioned query contract so a developer can authorize an agent to read the same grounded results the developer can inspect in Seorak.
3. **Public developer profile + project gallery** — an opt-in,
   evidence-backed showcase built from the same private record, with a
   GitHub-style agentic-development activity history and selected projects.
   Nothing is public by default. The developer chooses and can revoke which
   profile fields, projects, stats, and evidence are public; separately chooses
   web, API, and MCP discoverability; and may enable a contact path so potential
   collaborators or recruiters can reach out.

   **Current availability:** hidden. The implementation and publication
   foundations remain in the repository, but navigation, public routes,
   publication controls, public reads, metadata, and discovery documents are
   default-off until a separate launch review approves restoring them.

One use of the gallery is a project-scoped build record. A developer can attach
selected, bounded evidence to public work so a hackathon judge, collaborator,
maintainer, client, or other reviewer can understand more than a short demo or
project description reveals. The project remains the object being evaluated.
Its published Seorak evidence adds context about the observed development
process, not a verdict about quality, authorship, productivity, or developer
ability.

Public API/MCP discovery reads only the explicitly published projection. It never widens a private Seorak credential or turns private history into public data. The API/query contract comes first, private MCP follows it, and the public profile and project gallery build on that boundary.

These are extensions of the core product, not a separate mission. Private API
and MCP access let authorized tools use the developer's measured record. The
public profile and project gallery let the developer selectively showcase that
record alongside the projects it describes.

**Parked (do not build to invent a tier):**

| Bet | Why parked |
|-----|------------|
| **Multi-session phone cockpit** | Read-only: many sessions at a glance, with Seorak's multi-project and multi-agent context. Acting on a session from Seorak (approve, deny, stop, steer, an actionable Live Activity) is out of scope, not parked: Seorak observes and the program that hosts a session controls it ([ADR 008](./adr/008-seorak-observes-and-does-not-control-agents.md)). |
| **Paid Pro** | Planned at $12/month or $120/year for Seorak-operated sync, remote continuity, and intervention delivery. The same capabilities are reachable on Free through a compatible service the developer operates, so Pro sells operation, not features. Billing is not live. |

Intervention **nudges** (tell you) stay in scope. Intervention **enforcement**
(act for you) is out of scope: Seorak never answers a prompt or stops an agent
([ADR 008](./adr/008-seorak-observes-and-does-not-control-agents.md)). Automatic adaptation of
intervention settings or future agent behavior is not part of the product loop.

---

## Monetization (honest)

There is **no sold Pro tier yet**. Free and Pro contain the **same product
capabilities**, and Pro adds no exclusive feature. Free is the complete local
product with no account and no artificial limit on history, events, projects,
reports, replay, or export, and it performs no Seorak-managed product-data
upload. Remote access, cross-device use, and alerts are available on Free
through a compatible service the developer operates, and on Pro through
infrastructure Seorak operates. History windows are not a meter. Purchase
claims remain prohibited until managed operations and an approved payment path
are proven.

---

## Not Seorak

Team coordination, manager/HR productivity, IDE features, cross-vendor memory products, sentiment classification, general chatbot, peer leaderboards of “developer productivity.”

Full list and copy rules: [reference/voice-and-scope.md](./reference/voice-and-scope.md).

Capture today: **Claude Code**, **Codex**, **Google Antigravity**, **Gemini CLI**, **Cursor**, **OpenCode**, and **Open Local Ingest** (`POST /v1/ingest` + `seorak emit`) for orchestrators such as Salidium. Capability honesty: [specs/multi-tool.md](./specs/multi-tool.md). Independent verification & MCP architecture: [ADR 010](./adr/010-independent-performance-and-verification-layer.md).
