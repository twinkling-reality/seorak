# Multi-tool capture

Modular plan for universal multi-model agent capture (Claude Code, Codex, Google Antigravity, Gemini CLI, Cursor, OpenCode, and Open Local Ingest) without rewriting worker, web, or mobile. Parent: [VISION.md](../VISION.md). Architecture: [ARCHITECTURE.md](../ARCHITECTURE.md). Verification layer: [ADR 010](../adr/010-independent-performance-and-verification-layer.md).

**Status:** Six native adapters (`claude-code`, `codex`, `antigravity`, `gemini-cli`, `cursor`, `opencode`) plus Open Local Ingest (`POST /v1/ingest` and `seorak emit`) ship under one capability contract (`CAPABILITY_REGISTRY` in `@seorak/types` + worker capability gates). A rate needs both legs, and a tool that cannot report a field omits it. Codex, Antigravity, and OpenCode infer session completion from deterministic inactivity horizons, unlocking `session.delta` and `session.integrity` without fabricating `endReason`.

**Tool facts re-verified 2026-12-01** empirically on real local installs (`claude 2.1.300`, `codex-cli 0.151.0`, Antigravity 2.0 `transcript.jsonl` + `conversation_summaries.db`, `cursor 3.32.4`, `opencode 2.0.18`; its token rows again on 2.6.7) and upstream hook specifications (`@google/gemini-cli` and Cursor 1.7+).

---

## Product job

Solo developers run **many repos and more than one agent**. Multi-tool buys a **single cross-repo performance board**, especially **git momentum** (what moved this week), which means the same thing regardless of which tool drove the session.

| Priority | What | Why |
|----------|------|-----|
| **Primary** | Git momentum and whole-machine CPU/memory load across repos/tools | Tool-agnostic; natural cross-tool headline ([ADR 009](../adr/009-whole-machine-load-and-process-tree-observation.md)) |
| **Secondary** | Per-tool tokens/edit lines, plus `(pid, ppid, time)` session-joined vs unlogged CPU cores | Surfaces that compare honestly without mixing denominators |
| **Never** | Blended cost, blended tool mix, blended error rates, or guessed agent labels on unlogged processes | Different denominators; see Appendix A |

Seorak does not maximize usage. A second tool extends **where** capture applies. It is not a race to show numbers everywhere.

---

## Principles

| Principle | Implication |
|-----------|-------------|
| **One adapter per tool** | Tool-specific parsing lives only in `packages/collector/src/adapters/` |
| **CanonicalInput → builders** | `hook-events/` lifecycle builders are tool-agnostic |
| **Downstream keys on `event.kind`** | Worker, projections, intervention never branch on agent id for ingest |
| **Capability is a constraint, not a claim** | It gates **emission**, aggregation, *and* render. A tool that cannot report a field omits it; it never stamps a stand-in |
| **Capability ≠ capture setting ≠ data presence** | Three axes, three different honest sentences. Never model them as one |
| **Honest-empty** | Unknown adapter resolves to no capabilities; no fabricated cross-tool totals |
| **Cost is derived, therefore an estimate** | We cannot detect subscription-vs-API for any tool. Every USD figure is `tokens × list price` |
| **Git is not a capability** | Git outcomes are tool-independent (daemon sweep). They gate on `CaptureSettings.gitMomentum` alone |
| **Privacy unchanged** | `emit.ts` allowlist guards every tool equally |
| **OSS boundary** | Adapters stay in collector; depend on `@seorak/types` + local modules only |

---

## Architecture

```
Claude hook payload → parseClaudeCodeHook → CanonicalInput → hook-events/ → SessionEvent
Codex rollout row  → parseRolloutLine  → SessionEvent
SessionEvent → worker
```

| Layer | Multi-tool ready? |
|-------|-------------------|
| `adapters/types.ts` | Shared `CanonicalPhase` and `CanonicalInput` metadata for hook builders |
| `adapters/claude-code.ts` | Strict one-payload Claude hook parser; unknown phases drop |
| `adapters/codex.ts` | Streaming rollout parser; never reachable through Claude hooks |
| `hook-events/` | Builders consume `CanonicalInput` only; `hooks.ts` re-exports them |
| `bin/hook-*.mjs` | Call `parseAnyHookInput`, which picks the Claude, Gemini, or Cursor parser, and require their installed phase |
| `git.ts` | Tool-agnostic (cwd + local git) |
| `emit.ts` | Per-`kind` allowlist |
| `types/events.ts` | `AgentId` open union; `capabilities` on `session.start` |
| Worker | Scopes cost/tokens on `capabilities`; `tools.byAgent` rollup |

**Capture-path limits, both real:**

1. Claude hooks are **one payload per process**. A streaming source belongs in a daemon-hosted tailer like Codex, not behind a hook-factory fallback. Capture paths stay explicit so one tool's payload can never be parsed and stamped as another tool.
2. `KnownToolName` (`types/events.ts`) is a **closed cross-adapter set**: the Claude built-ins plus two Codex tokens, `Shell` (exec_command/shell) and `ApplyPatch` (patch_apply_end), kept DISJOINT from Bash/Edit so two tools' distributions never merge where the D1 `agent` column is NULL. Codex's remaining vocabulary (dynamic tools: `update_plan`, `js`, `write_stdin`, ...) is open like MCP names and sanitizes to `other`. The agent id is open; the tool-name vocabulary is not. `byTool` is therefore still not comparable across tools.

**What one tool call is.** One command, one patch of one file, or one use of another tool: the unit in which a person would count the work, and the same for every agent, so that calls, failures and checks can be read side by side. A script that an agent writes to run several of them (Codex's `exec` cell, OpenCode's `execute` block) is not a call of its own when the work it did is on record, because the agents without such a script have no row for one, and it would come between repeated calls of one tool. A script with no work on record stays one call, `other`. OpenCode records how such a block ended; Codex does not, so there the result is not known. When two Codex scripts run at once, a command on record does not say which of them ran it, and it counts for both.

**When a check has no known result.** Its exit code is the result, as far as [the command line lets that code prove it](#what-the-exit-code-of-a-command-line-proves): the 0 of `npm test | tail` is that of `tail`. An error status without an exit code says that the tool failed, which can be before the command began or when its time was up, so the check is neither passed nor failed. This holds for Codex, Antigravity and OpenCode alike.

Claude's one-process hooks have a bounded five-second event-log lock budget.
Contention does not break the host session: after that time the hook stores the
event in the history alone, and the next writer adds its line to the log. Only
when the history does not take it within two more seconds is the event lost, and
then the hook writes a constant-size, content-free capture-failure marker that
makes `seorak status` fail. Codex uses the daemon tailer and therefore keeps
ordinary daemon failure semantics. Both paths append through the same frozen path context and
owner-token lock; only the hook entry point contains the typed timeout.
The marker covers what the hook itself notices. An agent that ends a hook at its
own time limit leaves none, so setup gives Claude Code's `SessionEnd` entry the
60 seconds that agent allows at most, instead of its default of 1.5.

**Adding a tool:**

1. Add an explicit capture path matching the native surface: a strict hook parser or a streaming tailer, never a fallback parser selected by environment
2. Add its capability entry to `CAPABILITY_REGISTRY` in the same change
3. Add the install path. For Codex it is a daemon toggle and a directory to tail, touching no Codex config
4. Token path. Claude reads its transcript JSONL, and a subagent's own file for a call that the subagent made; Codex reads its rollout JSONL
5. Extend `MODEL_PRICES` in `packages/types/src/pricing.ts`, or price to honest-null

**Worker/web/mobile:** ingest needs no changes. Per-tool honesty: usage-count windows admit only `usageWindow: "count"` tools (`eventlog/usage.ts` `canCountUsageWindow`; legacy NULL agent = Claude); D1 `events.agent` (migration 0006) stamps every new row. The gate is capability-shaped and permanent, not a milestone: Codex's quota is a provider ratio (`agent.quota`) with neither absolute term, and summing a ratio into a token count is a category error, forever.

---

## Candidate tools

Fast-moving area. "Passive" = observe the developer's session without driving the tool and without user configuration.

| Tool | Passive tokens | Cost | Lifecycle / tool calls / errors | Verified |
|------|----------------|------|--------------------------------|----------|
| **Claude Code** (`claude-code`) | Yes (transcript JSONL of the session and of its subagents, each reply once) | Derived estimate (`call`) | Measured start+end / yes / both (`PostToolUse` + `PostToolUseFailure`; a Bash command that went to the background or was cut off has no known result) | Shipped; `2.1.300`, Bash payloads read from `2.0.73` to `2.1.358` (2026-12-24) |
| **Codex** (`codex`) | Yes (rollout JSONL) | Derived estimate (`session`) | Start + inferred idle end / yes / both (shell exit code from the header, or from the `item_completed` row since `0.148.0`, where each command of a script has a row and a code of its own; for a check, [what the command line lets that code prove](#what-the-exit-code-of-a-command-line-proves); `apply_patch` success or refusal; MCP results carry no leg) | Shipped; `0.151.0` (2026-12-01), results `0.142.5` to `0.180.0` (2026-12-24) |
| **Antigravity** (`antigravity`) | Yes (`transcript.jsonl` per-step cache-exclusive) | Derived estimate (`session`) | Start + subagent DAG + inferred idle end / yes / both (`GENERIC` status + the line with the exit code that opens a `run_command` result, never one further down, which the command may have printed; for a check, [what the command line lets that code prove](#what-the-exit-code-of-a-command-line-proves); a `run_command` with no exit code has no known result and carries no `errored`, but for an error status of a command that did not certainly run a check; an error status beside a 0 is a failure) | Shipped; 604 local trajectories (2026-12-01) |
| **Gemini CLI** (`gemini-cli`) | Yes (chat JSON/JSONL of the session and of its subagents, each reply once) | Derived estimate (`session`) | Hooks (`SessionStart` / `BeforeAgent` / `AfterTool` / `Notification` / `SessionEnd`) / yes / both (`error`, and for a shell command the exit code or signal in the lines the CLI writes below its output; a command that went to the background, was cancelled or was summarised has no known result) | Shipped; payloads of `0.26.0`, `0.35.0`, `0.61.0` and `0.74.1` (2026-12-24) |
| **Cursor** (`cursor`) | **No** (omitted locally) | **None** (`cost: "none"`) | Hooks (`sessionStart` / `afterFileEdit` / `postToolUse` / `postToolUseFailure` / `sessionEnd`) / yes / both (`exitCode` in `tool_output`, or the failure hook; a command that went to the background, outlived its time or was interrupted has no known result, and a check that would have passed without output is not stored as one, because a declined or blocked command can look the same; shell calls and subagents need `postToolUse`, which came with Cursor 2.4) | Shipped; `3.32.4` (2026-12-01), results from published recordings up to `3.29.9` (2026-12-24) |
| **OpenCode** (`opencode`) | Yes (`opencode.db` SQLite, a reply once it is complete, compactions included; a fork without its parent's rows) | Derived estimate (`session`) | Passive SQLite tailer + subagent/fork DAG + inferred idle end / yes / both (`state.status` + `metadata.exit`; for a check, [what the command line lets that code prove](#what-the-exit-code-of-a-command-line-proves); a shell block with no exit code has no known result and carries no `errored`, but for an error status of a command that did not certainly run a check; an error status beside a 0 is a failure) | Shipped; `2.0.18` (2026-12-01), replies in `session_part` of `2.4.6` and `2.6.7` (2026-12-24) |
| **Open Ingest** (`salidium`, `custom`, …) | Caller-declared | Caller-declared (`capabilities`) | `POST /v1/ingest` + `seorak emit` validated through `parseSessionEvent` + `assertEmitSafe` | Shipped (2026-12-01) |

> Any row marked ❌ must be re-verified against current upstream before it informs a build decision. The previous version of this table asserted that Codex had no interactive hooks and that Cursor had none outside beta. Both were wrong. Do not trust an undated capability claim, including this one.

---

## Codex: what we actually get (2026-07-09, `codex-cli 0.142.5`)

Codex writes `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, append-only, rows of `{timestamp, type, payload}`. **The adapter tails this file. It does not use Codex hooks.** Codex hooks are real, Stable, and default-on, but they GA'd only around 2026-05-14, are trust-gated, carry no token counts, and have an open regression where they silently stop firing. The file gives us strictly more, passively.

**Present, passively:**

- `token_count`: input, cached input, output, **reasoning output**, total; plus `model_context_window`
- `rate_limits`: 5-hour and weekly `used_percent`, `window_minutes`, `resets_at`, `plan_type`, `credits`. **An authoritative provider quota readout.**
- `session_meta`: `cwd`, `cli_version`, `model_provider`, `git`
- `turn_context.model`, per turn
- `function_call` / `function_call_output` for every tool call
- `patch_apply_end`: `success` plus a `changes` map keyed by file path, carrying `unified_diff` or `content`, so **edit lines, language, and file category are all derivable on-machine**
- `turn_aborted`: `reason` + `duration_ms`. Claude has no analog

**Absent:**

- **No session end marker of any kind.** Duration must be inferred from inactivity
- **No general tool exit code** (re-verified 2026-07-12; superseded for `0.148.0` and later, see below). The error leg of commands in these versions is the shell result header: `exec_command`/`shell` results open with a fixed header carrying the exit code, and only that header is read (a body scan would fabricate errors from arbitrary command output). The result of `apply_patch` says whether the patch was applied, and MCP results carry no failure leg, so the error rate ships per-coverage (`returned / calls`, disclosed on the surface), never as a whole-tool number. And the stampable share is shrinking: 0.144.3+ routes interactive shell work through the `exec` JS sandbox, so coverage from there to `0.147.x` trends to 0% (CODEX-CAPTURE ADR-C14). **From `0.148.0` on** the rollout has an `item_completed` row with the exit code of each command a script ran and the outcome of each patch (measured 2026-12-24 with the real CLI, `0.148.0` to `0.180.0`), and the adapter reads both legs from it
- **No cost.** No `cost`, `usd`, or `price` field anywhere
- **No permission-prompt event.** Approval requests are deliberately not persisted. The hooks `PermissionRequest` event is the only path, and it is opt-in

⚠️ `session_meta.git.repository_url` is a remote URL, i.e. content. It must never be emitted. `repoId` derives from `cwd`. The default-off `githubRepository` capture setting does not change this: it reads the repository's own origin remote on-machine and emits only a GitHub `owner/name`, never this field or any url.

### Supported CLI floor: `0.116.0` (measured 2026-07-27)

The adapter declares an oldest supported Codex CLI version, `CODEX_MIN_SUPPORTED_CLI_VERSION` in `packages/collector/src/adapters/codex.ts`. It is the oldest version measured to emit **none** of the retired rollout shapes the adapter used to carry readers for.

Measured over the whole local corpus on 2026-07-27: 410 rollout files, 259,332 rows, 22 distinct `session_meta.cli_version` values from `0.46.0` to `0.146.0-alpha.3.1`.

| Retired shape | Where it occurs | Volume |
|---|---|---|
| Quota reset as relative `resets_in_seconds` | `0.46.0` only | 3,580 slots |
| Window lengths `299` / `10079` instead of `300` / `10080` | `0.46.0` only | 2,140 slots |
| Shell exit code in a JSON envelope (`metadata.exit_code`) | `0.46.0` (764), `0.58.0` (1,114) | 1,878 rows |

Evidence quality is asymmetric and the floor does not overstate it: `0.116.0` through `0.125.0` contributed 219 rows and **zero** tool-result rows and **zero** `rate_limits` rows, so they are un-contradicted rather than positively proven. Positive proof of the modern text result shape (a header terminated by an `Output:` marker) starts at `0.128.0`.

**Below the floor the adapter reads nothing version-specific.** A below-floor session is not skipped and its files are still tailed; it loses exactly two measurements, and both degrade to honest absence rather than a guess:

| Below the floor | Result |
|---|---|
| Shell result exit code | `errored` stays absent, so the call lands in neither leg of the error rate |
| `rate_limits` window | No `agent.quota` window is emitted, so nothing is shown rather than a wrong reset |
| Sessions, prompts, tool calls, tokens, edit lines | Unaffected |

The first `session_meta` naming a below-floor version logs one warning per session to the daemon log, so a degraded capture is visible rather than silent. A `cli_version` that is absent, malformed, or fails the version-shape pin is **not** treated as below the floor: absence of a version is not evidence of an old one.

A call row with no `call_id` is dropped and emits nothing, because nothing could ever match its result to it. This is not a version rule, it is drift discipline: 0 of 43,522 call rows and 0 of 43,522 result rows in the corpus omit `call_id`, on any version including `0.46.0`.

---

## Honesty rules (load-bearing)

- Never blend a field a tool cannot supply into a cross-tool total
- `costUsd: null` and `[]` rollups, never `$0.00` or a silent zero
- **All derived USD is an estimate, for every tool.** We cannot detect subscription-vs-API billing for Claude Code or for Codex. `hasCost` means "tokens and model are present to derive from," never "this is a bill"
- A signal a tool cannot raise must not appear in that user's settings, not merely fail to fire
- `git.momentum` includes all agents for repos in the local registry, and also non-agent commits: the daemon records it on a timer and soon after a session began, with a synthetic session id
- A number covering only some sessions must say so. `coverageComplete: false` is the existing idiom (`types/usage-allowance.ts`); generalize it rather than hiding the number

### What the token counts miss

A figure that is too low without a word about it is a fault. These are the ones known
today, where the usage is lost and, but for the second, no answer says so:

- **Claude Code**: usage reaches Seorak with a tool call, so the replies after the last
  tool call of a session or of a subagent are not counted. A subagent that called no
  tool is missing whole. A later tool call in the same transcript brings along the
  replies before it.
- **Claude Code**: once a transcript was cut off before the place of the last read, no
  later call of that session brings its usage. The tokens and the dollars of the period
  are then marked as a part.
- **Claude Code**: when the hook is killed after it read a reply and before it stored
  the event, that reply is lost.
- **Gemini CLI**: when the chat file of the session or of one of its subagents grows
  above 32 MB, the total stops at what it was.
- **OpenCode**: a reply that OpenCode deleted before Seorak read it is not counted.
- **Codex**: a fork and a subagent thread are not read, so that the usage they copy
  from their parent does not count twice.

The other way round, one case is known in which a reply still counts twice:

- **Claude Code**: a forked session that a version before 2.1.326 wrote. Its transcript
  starts with a copy of the parent's replies, and nothing in the copied rows says so.

A conversation that is older than the setup of Seorak counts from the time that Seorak began
to record. For Claude Code that is the time of the file `repo-salt`, which the first start makes
if nothing did before: the first tool call of such a conversation brings only replies from then
on. What it used before is in no figure. A restored or copied `repo-salt` can have the time of the
copy; then a conversation without a stored place counts from there.

And in three cases usage stands on a later day than the one it was used on:

- **Claude Code**: a conversation goes on after the setup and the hook of the first start of
  all never ran. Then nothing says when recording began, and the first tool call brings
  everything the conversation used before. When a call of another agent has made the file
  by then, the replies from before that are in no figure.
- **Claude Code**: a conversation ran while the hooks were not installed, on a machine where
  Seorak had recorded before. Its first tool call with hooks brings what it used since then.
- **Claude Code**: after `SEORAK_CAPTURE=0`, the next call that is captured brings what
  the session used in between.

Where Claude Code keeps a write to the prompt cache for one hour, as on a subscription, it costs
twice the input price from the update on that names it. A call from before that update is priced
as five minutes, so the bars of those days are lower and no change against them is shown. What
0.3.0 and older versions stored of its usage is left out, so their days show no cost of Claude
Code at all. Where it keeps five minutes, as with an API key, the price does not move.

A reply in Claude's fast mode costs twice the list price, and one with inference in the US only
1.1 times. The transcript says both (`speed`, `inference_geo`), and Seorak does not read them: such
a reply is priced as a standard one, so its dollars are too low.

### What the exit code of a command line proves

`packages/collector/src/command-line/` reads a command line in memory and says which check it ran and whether it passed, failed, or ended without a result anyone can tell. A pass is only said when no other end of the line has that code. The hooks and the three logs that Seorak tails all ask it. A log has the exit code in a later row than the command, so the tailer keeps what each end would say, and never the command. Known limits:

- **One line is one run of one kind.** When a line with several checks fails and a check is what failed, it is stored as the kind that failed for certain (the lint of `npm test; npm run lint`), and where nobody can tell which one it was, as the strongest that may have failed (`test`, `build`, `typecheck`, `lint`): a failed lint in `npm run lint && npm test` counts as a failed test, and so does one in `make lint test`. So a later `npm test` alone closes it, though the lint may still fail. When the line passes, the strongest kind is stored as passed, and the call names in `alsoPassedKinds` the others that the exit code proves passed too. Those close an open failure of their kind, on the machine and hosted, but are no runs of their own, so counts of checks and first passes do not include them. `npm run lint; npm test`, `npm run lint || npm test`, a check in the background and a line that did not end with 0 prove no other kind: a lint that failed before then stays open until a line proves that lint passed.
- **A failure that may come from something else is no failed check.** After `npm ci && npm test` or `npm test && git push` ended with 1, the call keeps its error and names in `unresolvedKinds` the strongest check that may have failed. That is no run and no failure, so no count and no receipt moves, but an earlier pass no longer lets `seorak verify` say `ready`. An exit code that says that a check did not start or could not do its work (127, or 5 of `pytest`) clears the check only where the code is its own: `npm test; gh pr create` that ended with 127 names `test`. Where this reader cannot follow the code (`wait $!`, a variable copied into another), the check is named too. A line that ended with 0 names there every other kind that it hides the result of: `lint` for `npm test && npm run lint | tail`.
- **`set -e` does nothing in a command of Claude Code,** which runs it in front of a `&&`, where bash and zsh go on behind a failure. So `set -e; npm test; echo done` that ended with 0 is a test without a known result there. Inside `bash -c '..'` it counts.
- **Cursor tells no exit code of a command that failed with output.** One whose last words are "command not found" is read like one that ended with 127, also when its time ran out. So a check that comes last, behind the missing program, and fails or is cut off without a word is not named, as in `nvm use 20; npm test > out.txt`.
- **What a profile turns on is not known.** Where that is `pipefail`, `npm run lint && npm test | tail` that ended with 1 counts as a failed lint, also when it was the tests, and names no other check. `npm ci && npm test | tail` names none at all.
- **How Cursor and Antigravity start a command is not known,** so nobody can say there whether `set -e` holds. A result that rests on it is stored as not known. In Codex, OpenCode and Gemini CLI it holds: each was run and stopped at the failure.
- **`cd a && npm test` ends with 1 when `a` is not there,** also when the shell already stands in it, and is stored as a failed test although none ran. `source x && pytest` is the same in bash; zsh ends with 127 there.
- **A tool that ends like a failed check when it could not start** (a missing npm script, a missing cargo package) is stored as failed.
- **A tool that ends with 0 when it found nothing to check** is stored as passed where the line cannot show it: `go test ./...` or `cargo test` without a test, `make test` next to a folder named `test` and no such rule, `tsc` on a `tsconfig.json` that only refers to other projects, an option so rare that nobody taught it to Seorak.
- **An option says what it does only where this reader knows it.** It knows those of each tool that turn the check into a listing or narrow it, but not every rare one, and not what a config file says: `turbo run lint` where no package has that script, or `eslint a.css` with no config for that file. These are stored as passed as well: a `nox` or `hatch` session whose Python is not installed, `cargo build --bins` without a binary, `RUN=TestX make test` where no test has that name, and `pylint --fail-under=5` that found something but rates the code higher.
- **Some lines put no result on record although they prove one.** A failure behind an unquoted glob (zsh refuses one that matches no file) or behind output sent to a folder that may be missing, `exit ${PIPESTATUS[0]}`, and a check inside `$(..)`, as in `out=$(npm test) && echo "$out"`. Their check is left without a known result (`unresolvedKinds`, or a `verificationKind` alone), also by one that ended with 0 only because the check passed. A line with so many checks, pipes or folders that it can end in too many ways, as the tests of a dozen packages, each behind its own `cd` and parted by `;`, puts none on record either. It names all of its checks, or the strongest alone when it failed.
- **Some lines are not read.** One with `for`, `while`, `if`, `case`, `[[`, `eval` or a function in it says nothing, not even of a check beside it, and neither does one of more than 64 KB or with more than 500 commands joined by `&&`. The same goes for a check that `xargs`, `ssh` or `docker compose exec` starts, one in a here-document, or a tool this reader has no entry for.
- **The folder is not recorded.** A check that ran in another worktree or repository, such as `cd /other/repo && npm test` or the tests of a subagent in a worktree of its own, covers the edits of this one.
- **A name is taken at its word.** `npm run test:x`, a `Makefile` rule or a program in front of a check can do something else, and a file read with `source` can end the shell early.
- **A code that the line replaced is lost.** `timeout 60 npm test || exit 1` that ran out of time, and `pytest nope.py || exit 1`, end like a failed test and are stored as one. So does `set -u; echo $NAME; npm test` in zsh when `NAME` is not set; `bash -c` ends with 127 there.
- **A line that starts the tests with `sh -c`** says nothing when it holds what only bash reads its own way, such as `&>` or `set -o pipefail`. Any other line is read as bash and zsh read it.

---

## Remaining

- [x] Public coverage page (`/capture`), rendered from `CAPABILITY_REGISTRY` and `SIGNAL_CATALOG`
- [x] 3d, 7d, and 30d git `session.linesurvival` sweeps across all 6 native adapters plus Open Local Ingest
- [x] Inferred Codex session end (shipped 2026-12-01 via deterministic EOF byte-offset `session.delta` and `session.integrity` emission plus multi-file `apply_patch` attribution)
- [x] Google Gemini (`antigravity` + `gemini-cli`), Cursor (`cursor`), OpenCode (`opencode`), and Open Local Ingest (`POST /v1/ingest` + `seorak emit` + TypeScript/Python SDKs) (shipped 2026-12-01, [ADR 010](../adr/010-independent-performance-and-verification-layer.md))

Already shipped, so do not re-plan it: the capability registry plus worker gates, the D1 `agent` column (migration 0006), the Codex rollout tailer with deterministic byte-offset event ids, Codex install as a daemon toggle (`SEORAK_CODEX`, reported by `seorak status`) rather than a `settings.json` merge, Claude-only usage-allowance windows, OpenAI pricing rows, the web Agents surface, and manual `repo add` for the portfolio git sweep.

---

## Appendix A: the honesty matrix

Verdicts: **full** / **partial** / **none** / **unknown**. "None" and "unknown" are different cells and must never be conflated. Claude column is from this repo; Codex column is `0.142.5`, passive path, verified 2026-07-09 on one machine (interactive TUI, ChatGPT plan), except where a cell states its own later verification. `codex exec`, other versions, and API-key accounts are **unknown**.

### Session lifecycle

| Stat | Claude Code | Codex passive | Fair to compare | UI rule |
|---|---|---|---|---|
| Start, repo, cwd | full | full | yes | show |
| Agent version | partial (often literally `"unknown"`) | full (`cli_version`) | yes | show |
| Duration | full | partial (inferred from inactivity) | no | estimate label |
| End reason | full (6-value enum) | **none** | no | capability-gate hide |
| Turn boundaries | ends only (`Stop`, `StopFailure`) | full (`task_started`, `turn_aborted`) | no | show |

### Tool calls and errors

| Stat | Claude Code | Codex passive | Fair | UI rule |
|---|---|---|---|---|
| Tool call count | full | full | yes | show |
| Tool mix (`byTool`) | full | partial (names collapse to `other`) | **no** | capability-gate hide |
| Tool call errored | **full** (both legs: `PostToolUse` / `PostToolUseFailure`) | partial (shell exit codes and applied or refused patches; MCP gets NO leg, its success-only rows would pin a fabricated 0%) | no | omit `errored` where a leg is unobservable; report `coverageComplete` |
| Verification pass rate | **full** (which hook fired, the exit code in its error, and what the command line lets that code prove: `npm test \| tail` has no known result) | full from `0.116.0` to `0.144.2` and from `0.148.0` (the exit code of each command, read the same way); **none** between, where scripts hide their commands, and for sessions recorded before the adapter read results | yes, where declared | gate on the session's declared `verification` |

Codex coverage is version-bound (measured 2026-07-14, `0.144.3`/`0.144.4`): the interactive TUI now routes all shell work through the `exec` JS sandbox, whose body carries no stampable exit code (CODEX-CAPTURE ADR-C14). A full week of rollouts held 2,526 sandbox results and zero `exec_command`/`shell` rows, so coverage on sessions of those versions is ~0% and the error rate reads honest-null with its coverage disclosed. `0.148.0` ended the gap with a row for each command.

**A rate needs both legs.** Claude's shipped pass rate was pinned at 0% because only failures were
recorded. Codex-with-hooks would pin at 100% because it can see only successes. This is why the capability
is `toolResult: 'both' | 'failures-only' | 'passes-only' | 'none'` and not a boolean, and why the collector
must **omit** `errored` rather than default it to `false` for any tool family whose failure leg it cannot
observe. Defaulting to `false` is how a tool with no error data reports a confident 0% error rate.

### Tokens, cost, headroom

| Stat | Claude Code | Codex passive | Fair | UI rule |
|---|---|---|---|---|
| Input / output tokens | full | full | yes | show |
| Cached tokens | full (read + write) | partial (read only) | only if both | show |
| Reasoning tokens | none | full | no | Codex-only |
| Context window | none | full | no | Codex-only |
| Model id | full | full (per turn) | yes | show |
| Cost (USD) | **estimate** | **estimate** | only if same billing basis | **estimate label** |
| Quota / headroom | authoritative, but **client-only** (behind an OAuth endpoint that the collector reads only with `seorak accounts poll on`) | **authoritative, passive** | no | Codex-only in the worker |

`usageAllowances` carries that quota, and no page draws it. Its token count adds up calls alone, so the running totals of Gemini CLI, Antigravity and OpenCode are not in it, and Codex has only the share that the provider states. The local plane sends an empty list.

### Edit lines, language, file category

| Stat | Claude Code | Codex passive | Fair | UI rule |
|---|---|---|---|---|
| Lines added / removed | full (LCS on tool payload) | full (`unified_diff` / `content`) | **yes** | show |
| Salted file id, dir id | full | full | yes | show |
| File category, language | full | full | yes | show |
| Edit success | full | full (`patch_apply_end.success`) | yes | show |

**This is the fairest comparison surface in the product.** Same units, same on-machine derivation, same trust boundary. If we ever compare two tools, it is here.

### Git outcomes

| Stat | Claude Code | Codex passive | Fair | UI rule |
|---|---|---|---|---|
| `git.momentum` (repo level) | full | full, free (daemon sweep, tool-independent) | yes | show |
| `session.delta` (did this session ship) | full | partial (sent at an inferred end, after 30 quiet minutes) | no | show |
| Line survival | full | full (credited from landed commits, needs no session end) | only if coverage is comparable | show |

Momentum is tool-independent and arrives before any adapter exists. Line survival needs no session end either: the daemon credits each committed file to the one agent that edited it. `session.delta` does need an end, which Codex does not emit, so the tailer infers one after 30 quiet minutes. **Codex's ship rate rests on an inferred end**, and the coverage page must say so.

A session can end more than once: Claude Code ends and is resumed, and Codex is asked another question an hour later. Each end stores a `session.delta`, except one that repeats the end before it (Gemini CLI ends an interactive session two or three times in a row), and every stat counts the session once and each of its commits once. Two sessions that are open at the same time in one repository both count a commit that lands then. A row from a hook (Claude Code, Gemini CLI, Cursor) counts the commits of its own stretch, so those rows add up. A row from a tailer (Codex, Antigravity, OpenCode) counts from the first start of the conversation, so the highest one stands for the session, and a period counts what it adds to the highest one before the period. A lower count takes nothing back: HEAD was on another branch, or commits were squashed. What landed since then is unknown. The `eventId` of the row says which it is, so rows stored earlier count right too (`packages/types/src/commit-counting.ts`). A session of which one stretch does not know its commits, and no other landed any, is unknown and not a session that shipped nothing. A tailer can meet a conversation long after it began, so it takes where HEAD was at the first row from the reflog of the repository. Without a record from then the commits are unknown too. Where HEAD was at the end comes from there too, as of 30 minutes after the last activity, so what others land later stays out however late the end is found. For an end found an hour or more after that activity the commits are unknown when HEAD moved in those 30 minutes, when the conversation left a call open, and after a month, because git may have dropped a move by then.

### Intervention signals (nine of the 16 shipped)

| Signal | Requires | Claude | Codex passive |
|---|---|---|---|
| `long_session` | lifecycle timing | fires | **fires** |
| `went_cold` | lifecycle timing | fires | **fires** |
| `session_ended` | session end | fires | cannot fire |
| `cost_spike` | per-call cost | fires (on an estimate) | cannot fire (per-session KV cost is per-call only; Codex's money is session-scoped) |
| `high_burn_rate` | per-call cost | fires (on an estimate) | cannot fire (same per-call input) |
| `daily_cost_cap` | daily spend | fires (on an estimate) | fires (session-scoped spend included in the daily total) |
| `stuck_loop` | per-call errored | fires (the failed calls of one reply to the same tool, one after the other, are one try, and each subagent is judged on its own) | fires (consecutive errored same-tool runs; the cadence fallback stays Claude-only) |
| `first_error` | per-call errored | fires | fires (any `errored: true` call; shell and patch coverage) |
| `full_machine` | local machine load + heavy command | fires | **fires** (daemon observes local process trees beside every adapter; [ADR 009](../adr/009-whole-machine-load-and-process-tree-observation.md)) |

**Codex honestly fires 6 of these 9 and 13 of all 16** (12 for a session that declares no check results). The catalog is capability-shaped rather than uniform: per-session cost watches require per-call cost, `session_ended` requires a measured end event, `stale_verification` requires both verification legs, and `full_machine` rides the local daemon's machine observer regardless of which agent drove the session. A watch an installed agent set cannot raise is marked unavailable in settings rather than pretending to guard the run.

The trap here is closed: the `tool.call` builder once stamped `errored: false` unconditionally for **any** adapter, which would have reported a confident 0% error rate for a tool with no error data. It now spreads `errored` only when the adapter reports a boolean, and the worker keys on presence, so an absent leg stays absent.

### Introspection facets

| Facet | Claude | Codex |
|---|---|---|
| Rhythm | full | full |
| Focus | full | full |
| Stack | full | full |
| Shape | partial | partial (no end reason) |
| Payoff | full | partial (ship rate rests on an inferred end) |

### Live and ambient

| Stat | Claude | Codex passive | Codex + hooks |
|---|---|---|---|
| Session is live | full | full | full |
| Needs-you (permission prompt) | full | **none** | full (`PermissionRequest`, opt-in) |

### Three claims that must never appear on a public surface

1. **"Claude Code tracks everything."** `agentVersion` is often literally `"unknown"`. Cost is an estimate, not a bill. Its verification pass rate shipped pinned at 0% for months because we recorded one leg of a two-leg signal, and is a lower bound until the retention window rolls past 2026-07-09.
2. **"Codex is near parity."** It fires 13 of 16 signals, its session end is only inferred, and its error leg covers no MCP call and almost no work of CLI `0.144.3` to `0.147.x`.
3. **"Forecast which tool makes you more productive."** Out. Observed head-to-head on edit lines and tokens only, n-floored, and only for windows where both tools ran.

---

## Code anchors

| Area | Path |
|------|------|
| Adapter seam | `packages/collector/src/adapters/` |
| Lifecycle builders | `packages/collector/src/hook-events/` |
| Claude adapter | `packages/collector/src/adapters/claude-code.ts` |
| Capabilities tests | `packages/collector/test/emit-allowlist.test.ts` |
| Agent + capabilities types | `packages/types/src/agent.ts`; `packages/types/src/capabilities.ts` |
| Worker capability gates | `packages/worker/src/capabilityGates.ts`; `overviewKvRollups.ts` `capabilitiesBySession` |
| Usage window gate | `packages/worker/src/eventlog/usage.ts` (`canCountRow`, which asks `canCountUsageWindow`) |
| Idle reaper (closes any silent session) | `packages/worker/src/scheduledSweeps.ts` (`sweepIdleStuck`) |
| Deterministic-id precedent | `packages/collector/src/survival.ts` (`survivalEventId`) |
| Pricing table | `packages/types/src/pricing.ts` |

---

Last updated: 2026-07-14. The capability contract is defined by the principles,
honesty rules, Appendix A, and code anchors above.
