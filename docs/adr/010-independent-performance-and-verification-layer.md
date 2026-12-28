# ADR 010: Independent performance and verification layer

- **Status:** accepted. Decided 2026-12-01.
- **Date:** 2026-12-01
- **Builds on:** [ADR 002](./002-private-api-mcp-and-public-projection.md),
  [ADR 007](./007-native-session-resolve-and-launcher-labels.md),
  [ADR 008](./008-seorak-observes-and-does-not-control-agents.md), and
  [ADR 009](./009-whole-machine-load-and-process-tree-observation.md).

## Context

Seorak's v1 architecture established two load-bearing boundaries:

1. **No agent control ([ADR 008](./008-seorak-observes-and-does-not-control-agents.md)).**
   Seorak never installs blocking hooks, never intercepts API traffic, never
   hijacks stdin, and never kills or throttles OS processes.
2. **Content-free wire contracts ([ADR 001](./001-local-first-compact-sync.md),
   [ADR 002](./002-private-api-mcp-and-public-projection.md)).** Raw source
   code, prompts, raw file paths, commit SHAs, PIDs, and CLI arguments never
   leave the developer's machine.

In v1, however, two self-imposed blindfolds narrowed what Seorak actually solved:

- **Capture stopped at a Claude Code and Codex duopoly**, with Codex lacking an
  inferred session end, leaving Google Gemini (Gemini CLI and Antigravity),
  Cursor, OpenCode, and external multi-agent orchestrators (such as Salidium or
  custom subagent harnesses) invisible or unable to measure outcomes.
- **Observation stopped at passive retrospective counts**, even on `127.0.0.1`
  where the collector already runs with access to the repository and transcript
  streams. Agents routinely ran tests, edited files *after* the passing check,
  deleted failing assertions or added `.skip` / `@ts-ignore` suppressions, or
  collided with concurrent sibling sessions in the same checkout, while MCP
  exposed only passive historical lookups rather than actionable preflight and
  verification checks.

## Decision

### 1. Keep the referee boundary; remove the local blindfold

- **What stays sacred:** Seorak remains an independent, zero-LLM-tax referee. It
  never controls, steers, blocks, or kills agents ([ADR 008](./008-seorak-observes-and-does-not-control-agents.md));
  it never acts as team/HR surveillance; and **raw source code, prompt text, raw
  file paths, git SHAs, PIDs, and CLI arguments never leave the machine**.
- **What changes locally (`127.0.0.1`):** On the developer's own machine, the
  collector inspects local git working-tree diffs, event ordering between edits
  and verification commands, active cross-session file touches, subagent parent
  to child lineage, and local agent transcripts/databases to derive
  **deterministic, content-free integrity, contention, and rescue facts**. Only
  bounded counts, closed enums, salted identifiers, and structured receipts ever
  enter `events.jsonl`, `history.sqlite`, or remote sync.

### 2. Universal multi-model adapters and open local ingest

Seorak expands from two tools to the real multi-model ecosystem under the same
capability-honesty rules ([multi-tool](../specs/multi-tool.md)):

- **Google Antigravity (`antigravity`):** Passive daemon tailer over
  `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` (and
  `~/.gemini/antigravity-cli`), joined read-only with `conversation_summaries.db`
  for repository workspace URIs and `invoke_subagent` parent -> child DAG
  lineage (`parentSessionId`, `rootSessionId`, `depth`, and `spawnedSessionId`),
  plus per-step cache-exclusive token accounting and Google Gemini list pricing.
- **Google Gemini CLI (`gemini-cli`):** Hook parser (`SessionStart`,
  `BeforeAgent`, `AfterTool`, `Notification`, `SessionEnd` returning `{}` JSON on
  stdout) plus local chat session token extraction under `~/.gemini`.
- **Cursor (`cursor`):** Hook parser for Cursor 1.7+, with shell calls and subagents
  since 2.4 (`sessionStart`, `postToolUse`, `postToolUseFailure`, `afterFileEdit`,
  `sessionEnd`), declaring `hasTokens: false` and `cost: "none"` in
  `CAPABILITY_REGISTRY` because Cursor exposes neither token counts nor cost
  locally. Edit lines, file signals, verification pass rates, git outcomes, and
  run verification receipts remain first-class without fabricating `$0.00`.
- **OpenCode (`opencode`):** Passive read-only SQLite tailer over
  `~/.local/share/opencode/opencode.db` (`session_v2` and `session_message`),
  capturing session lineage, per-model token/cache counts of completed replies
  (a fork without the rows it copied from its parent), edit diffs, and two-legged
  shell/tool outcomes.
- **Codex inferred session-end (`codex`):** Idle-horizon end detection in the
  rollout tailer anchored to deterministic EOF byte offsets, emitting
  `session.delta` and `session.integrity` without fabricating `endReason`, plus
  multi-file `apply_patch` attribution for git line survival.
- **Open Local Ingest (`POST /v1/ingest` and `seorak emit`):** Authenticated
  operator route on the collector's loopback (`127.0.0.1:4317`) and self-hosted
  planes (rejecting narrow `srkx_` read credentials) plus an ergonomic CLI
  helper so external orchestrators (Salidium, custom Python/TS multi-agent
  swarms) emit native sessions, subagent DAGs, tool calls, tokens, and integrity
  events through the exact same `parseSessionEvent` and `assertEmitSafe` gates.

### 3. Deterministic run verification, contention, and rescue

Zero API keys and zero LLM-judge calls are used. Every verdict is computed from
event order, salted file identities, and local git state:

1. **Run Verification Receipt (`session.integrity`):** Latest-wins per session,
   classifying run status into `clean | stale_verification | hygiene_warning | unverified`:
   - **Open failures (`lastVerificationPassed`, `verifiedKinds`):** A failed
     check stays open until a check of the same kind passes, and an open failure
     outranks every other label: the run is `unverified`, also when a later lint
     passed. `lastVerificationPassed` is `false` while the last known outcome of
     any kind is a failure, and `verifiedKinds` lists the kinds whose last known
     outcome is a pass. A check whose outcome is unknown counts in
     `verificationRunsTotal` and says nothing of its own kind.
   - **Stale verification (`unverifiedEditsAfterCheck`):** Counts edit-family
     tool calls that the last pass of the strongest kind that passed in the run did
     not see, from strong to weak `test | build | typecheck | lint`. A lint that
     passes after an edit does not stand in for the tests that have not seen it.
   - **Edits made while a check runs** count after it: another agent of the run
     made them, and the check did not see them. The logs of Codex, Antigravity,
     and OpenCode give the time when a call was asked for. A hook tells of a
     call when it has ended, so the beginning of a check is its time less its
     duration (`CALLS_DATED_AT_END` in `packages/types`), and an edit counts
     after it from one second past that, because a hook can fire late. One that
     waits longer, for a lock that other hooks hold, can put an edit of another
     agent after the check that saw it, and the next pass closes it. In doubt an
     edit stays covered. That holds for every check of Gemini CLI, which tells
     no duration, and for an open ingest agent, which does not say what its
     times mean. It holds for a Claude Code version that tells none too: the
     collector then counts from the reply that asked for the call, which also
     holds the calls in front of it. Codex holds up to 256 such edits; beyond
     that the check counts as unknown, and only a failure is still taken from
     its result.
   - **Known limits:** The rule works per kind, not per command: a pass of one
     test file closes the failure of another. A command line is recorded as one
     check, the strongest in it, and names in `alsoPassedKinds` the other kinds
     that its exit code proves passed: `npm run lint && npm test` closes a lint
     that failed, `npm run lint; npm test` proves none, and the run stays
     `unverified`. Every edit counts, also one to a
     document or a comment. A run whose only check is a lint that passed after
     its last edit is `clean`, and so is one that also has a check without a
     known result: `npm run lint && npm test | tail` proves the lint alone, and
     the tests can have failed. The answer about one run names such a check in
     `unknownChecks` when it is the last of its kind and no failure of the kind
     is open. Its handoff is then `caution` (`check_result_unknown`) at best,
     and `seorak verify --strict` fails. A call names in `unresolvedKinds` the
     kinds in its line that may have failed unseen, and of a line that failed only
     the strongest, such as the tests of `npm test && git push` that ended with 1,
     also if they did not come to run. A check that no line held is not named.
     The folder of a check is not recorded: one that
     ran in another worktree or repository closes the edits of this one. A
     stored receipt keeps the verdict of the rule it was stored under, while
     live reads use this one. So does the answer about one run (`verify_run`,
     `seorak verify`) when the run has an edit or a check that its receipt does
     not count, such as a check stored late: the run is counted again and keeps
     the hygiene of the receipt. A check that still ran when a tailer stored the
     receipt is in its counts without a result and not in `unknownChecks` before
     its row is stored, so its failure is told by the
     order of the rows: stored after the receipt, with no later pass of its kind
     by time or by order. Counting again can make the answer worse, never
     better, because a receipt can rest on what no stored call shows: a check
     that passed late clears nothing before the next receipt or a call dated
     after this one. A call dated after the receipt outdates it as a whole, its
     hygiene too. Preflight, lists, and rates use the receipt as it was stored.
   - **Observable passes:** The answer about one run carries
     `passingChecksObservable: false` when its agent does not declare that it
     reports passing checks and no pass is on record, in a call or in any stored
     receipt. A pass on record says that the next one will be recorded too, as
     it is for an open ingest agent that declares nothing and sends its results.
     An agent whose reporting stops within a run gets no such flag, and its
     later edits stay blocked: a Codex thread that a version up to `0.144.2`
     began and one from `0.144.3` to `0.147.x` went on with. No rule tells it
     from an agent that ran no check, so it is not excused.
   - **Clean rate:** Divides only runs that could be verified: a check has a
     known outcome, or the run has edits, ran no check, and its agent can report
     both outcomes (`verification` is `both` once its capabilities are resolved).
     An agent that reports only one of the two is never counted, and one that
     reports neither is counted only when a check has a known outcome all the
     same, so its rate can rest on few of its runs. A run left out leaves the
     clean count, the other status counts, and the total together. It keeps its
     receipt, its place in every list of runs, and its hygiene facts and
     rescues. A period with only such runs has no rate, never 0 percent.
     Preflight's posture and the handoff verdict of one run do not use this
     rule.
   - **Diff hygiene (`SessionHygieneFacts`):** On-machine diff inspection
     counting test file deletions, test assertion/case deletions, newly added
     test skips (`.skip`, `.only`, `xit`, `pytest.mark.skip`), newly added
     compiler/lint suppressions (`@ts-ignore`, `@ts-expect-error`,
     `eslint-disable`, `# type: ignore`, `#[allow(...)]`), and single-file
     circular edit-thrash loops. `diffInspected` records whether a git diff was
     observable so event-only environments stay honest. An agent with a session
     end hook has its diff read at that end, from the commit it began at, and
     `seorak verify` reads it from there while the session is open. Only an end
     whose diff was inspected and shows no shortcut lets the next one begin anew.
     Of that diff only the run's own work counts, also after a pull, and a new file
     that git does not track counts when the recorded edits account for all of it.
     Without that commit, or with an empty diff of a run that made edits, nothing
     is inspected. A run without a call since its last receipt keeps its hygiene. An
     Antigravity or OpenCode run has its diff read when it has been quiet for 30
     seconds to 5 minutes, because its end is inferred 30 minutes later, when the
     folder can hold other work. The receipt of a Codex run holds no diff.
2. **Live contention and subagent DAGs:** Derived in memory on both planes from
   active sessions and `rollup_file` / `tool.call` file identities, surfacing
   concurrent active sessions modifying identical `fileId`s (`sameRootTree`
   distinguishing coordinated subagent swarms from colliding independent runs),
   concurrent multi-session repos, and active parent -> subagent trees.
3. **Cross-agent rescue:** Records content-free attribution when a session
   modifies and verifies/ships files touched shortly prior by an errored,
   reverted, or unverified session in the same repository, paired with 3-day git
   line survival. A session that leaves a failed check open rescues nothing, also
   when it committed. A rescue is attributed when a session ends, so one that is
   stored already stays.

### 4. Actionable agent-native MCP and CLI surfaces

The private v1 contract and MCP catalog ([ADR 002](./002-private-api-mcp-and-public-projection.md),
[ADR 007](./007-native-session-resolve-and-launcher-labels.md)) remain
read-only, opaque-ref (`ses_`, `prj_`), and parity-gated across collector SQLite
and worker D1, expanding from five MCP tools to eight:

1. `preflight` (`sessions:read`, `GET /api/v1/preflight`, `seorak preflight`):
   live machine load/swap, active sibling sessions and file collisions, provider
   quota headroom, and recent verification posture (`clear | caution | congested`).
2. `verify_run` (`sessions:read`, `GET /api/v1/sessions/:sessionRef/verify`,
   `seorak verify`): returns the session's structured `RunVerificationReceipt`
   before an agent claims completion.
3. `repo_scoreboard` (`period:read`, `GET /api/v1/scoreboard`,
   `seorak scoreboard`): per-repository verification norms, rework hotspot
   counts, integrity distribution, and per-agent/per-model yield (ship rate,
   line survival, clean rate over verifiable runs, rescue counts, estimated cost).

## Consequences

- `OverviewSnapshot` gains `integrity: IntegrityReadingSnapshot`, computed with
  parity across collector SQLite and worker D1 and riding the existing
  `session.delta` window scan (`kind IN ('session.delta', 'session.integrity')`)
  for zero additional D1 statements on `/overview`.
- `@seorak/types` remains strictly publish-safe: wire schemas, closed enums,
  capability descriptors, and verified vendor list prices (`pricing.ts`) only.
- Worker D1 migration `0046` and collector SQLite schema `v15` widen the closed
  MCP/query audit tool lists for `preflight`, `verify_run`, and
  `repo_scoreboard` while keeping existing OAuth/integration scope sets intact.

## Rejected alternatives

- **LLM-as-a-judge run grading.** Adds latency, requires user API keys, ships
  code/diffs off-machine, and produces non-reproducible opinions instead of
  deterministic receipts.
- **Blocking pre-commit or pre-tool enforcement hooks.** Violates
  [ADR 008](./008-seorak-observes-and-does-not-control-agents.md): Seorak issues
  the receipt (`verify_run` / `seorak verify`), and the developer or orchestrator
  decides how to act on it.
- **Blending Cursor into token or cost totals.** Cursor exposes no token counts
  locally; stamping `$0.00` would violate capability honesty.
