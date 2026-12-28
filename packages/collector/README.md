# seorak

Seorak is the performance layer for agentic development. This package is the
local engine: a zero-LLM-tax daemon, multi-model hook scripts (Claude Code,
Gemini CLI, Cursor), passive session tailers (Google Antigravity, OpenAI Codex,
OpenCode), open local ingest (`POST /v1/ingest` and `seorak emit`),
deterministic run verification, and agent-native MCP/CLI tools.

It records what your coding agents actually did on this machine and serves
actionable telemetry to both humans and agents. Events commit to permanent
SQLite before appending the compatibility JSONL mirror, and the daemon serves
that history to the primary dashboard and private MCP over a loopback data
plane with no account. Raw code, prompts, and file paths never leave `127.0.0.1`;
local git working-tree inspection derives only structured verification counts,
hygiene flags, and salted ids ([ADR 010](../../docs/adr/010-independent-performance-and-verification-layer.md)).

## Install

```bash
npx seorak setup
# → dashboard: http://127.0.0.1:4317/dashboard
```

`setup` installs the eight Claude Code hooks (plus Gemini CLI and Cursor hooks
when detected) and registers the background daemon (plus the setup-only
on-demand `app.seorak.actions` LaunchAgent on macOS).
It asks for no account or key, contacts no Seorak service, and uploads no product
data. npm still downloads the package and prepares its durable local runtime.
Codex, Antigravity, and OpenCode need no extra step: the daemon tails their
local session logs when present.

The command uses no global npm install. It keeps the files needed by hooks and
background capture in Seorak's local state so they do not depend on npm's
temporary execution cache.

This package was renamed from `@seorak/collector` to the unscoped `seorak`, so
that `npx seorak` resolves on the package name and the command you type names
the product. `seorak@0.4.0` published to npm on 2026-12-28 with provenance
attesting to `twinkling-reality/seorak`, so the `npx` form above resolves.
Earlier releases: `seorak@0.3.0` (2026-09-27), `seorak@0.2.0` (2026-08-16), and
`@seorak/collector@0.1.1` (last release under the old name).

## What happens next

Restart Claude Code (or start a new session) so the hooks load, then do some
work. When there is something to read:

```bash
npx seorak                    # instant direct-SQLite summary + dashboard link (also: seorak --once)
npx seorak fleet --watch      # live multi-agent sessions, wait times, trees, and file collisions
npx seorak preflight --strict # readiness gate (nonzero exit on hold/blocking)
npx seorak verify --strict    # deterministic run verification receipt (nonzero exit when blocked, or when the result of a check is not known)
npx seorak status --json      # ✓/✗ install checklist (or JSON)
npx seorak open               # open http://127.0.0.1:4317/dashboard (alias: seorak dashboard)
npx seorak local report       # complete local statistics
```

A stat that has not been measured yet is left unsaid rather than zero-filled,
so an early read is short rather than full of `0`s. Everything above runs from
this machine's own record; a remote service is an explicit opt-in, and that is
what the rest of this page is about.

Keep the same `npx seorak` prefix for later commands. It uses no
global install; the background runtime prepared by setup remains in Seorak's
local state.

## Free and managed setup

The Free path takes no account, no key, and no Seorak service connection. There
is no worker prompt and no reachability check on that path: Free is complete
from this machine's own record, so a worker is an explicit opt-in (`--worker-url`,
`SEORAK_WORKER_URL`, or `seorak login`) and only then are its probes allowed to
fail the command. `seorak status` draws the same line — a local-only install is
a healthy install. An entitled connection sends compact projections and
encrypted archive chunks to a compatible worker.

The daemon serves the loopback **data plane**: the same public route contract
(`/live`, `/overview`, `/sessions`, `/sessions/:id/outcome`,
`/developer-model`, `/interventions`, `/replay`, `/settings`, and private
integrations) the hosted worker
serves, read from `history.sqlite`. `GET /data-plane` names the authority and
lists ONLY the surfaces this plane can honestly answer, so the dashboard shows an
unavailable surface as unavailable rather than as measured emptiness. Two are
deliberately absent and neither is a derivation still owed: delivery health has
no local delivery path whose health it could report, and public presence needs an
operated directory this plane is not.

The daemon also runs the **watch engine** on its own tick: it evaluates the
sessions of the last 30 minutes (not one that has waited for you longer) against
your configured thresholds, per-project mutes and quiet hours,
records what crossed to a rolling one-day ledger that `/interventions` reads, and
posts a desktop notification. Recording happens first, so a notifier that is
missing or refused permission costs you the banner and never the history.
Delivery is macOS-only today, and a banner posted through `osascript` is
attributed to whatever hosts the script rather than to Seorak.

The loopback owner needs no operator credential, because the listener is bound
to the machine that owns the history. Ownership is positional: loopback
binding, a raw canonical `Host` at the actual listener port, an exact same-alias
`Origin` when present, no CORS header ever, closed route families, and
`no-store` + `nosniff` on every response. `Origin: null`, foreign origins,
cross-port aliases, and DNS-rebound names are refused before any credential,
path, or database work.

### Private API and MCP

The owner dashboard inventories, issues, and independently revokes scoped
private-integration credentials. API and MCP credentials are separate `srkx_`
bearers with mandatory expiry, exact canonical audiences, optional project/date
restrictions, and one-time secret display. The loopback audience always names
`http://127.0.0.1:<actual-port>`, even when the dashboard was opened through
`localhost`; self-hosted audiences use the configured public origin. Operator
credentials never authorize API or MCP, and API and MCP credentials do not
cross audiences or authorize ordinary or management routes.

Collector MCP is an out-of-band static bearer resource, **not OAuth**. It emits
no local RFC 9728, authorization-server, or OpenID discovery and does not offer
stdio or SSE transport. Provision a scoped `srkx_` credential across your
installed coding agents (Claude Code, Codex, Cursor, Gemini CLI, and
Antigravity) in one command:

```bash
npx seorak mcp setup
npx seorak mcp status
npx seorak mcp setup --env-var SEORAK_MCP_TOKEN
npx seorak mcp setup --rotate
npx seorak mcp remove
```

Manual Codex or Claude Code configuration with a secret-backed environment
variable remains available too:

```bash
codex mcp add seorak --url "http://127.0.0.1:4317/mcp/private" --bearer-token-env-var SEORAK_MCP_TOKEN
```

Claude Code can expand the same environment variable in `.mcp.json` without
storing the secret:

```json
{
  "mcpServers": {
    "seorak": {
      "type": "http",
      "url": "http://127.0.0.1:4317/mcp/private",
      "headers": { "Authorization": "Bearer ${SEORAK_MCP_TOKEN}" }
    }
  }
}
```

Use the actual canonical URL displayed after issuance. Seorak-managed MCP stays
OAuth-based and never offers this static-token target.

External multi-agent orchestrators can also emit content-free session DAGs,
verification receipts, and token totals to `POST /v1/ingest` (or `seorak emit
--cwd <repo>`) using the zero-dependency emitter SDKs in
[`sdk/seorak-ingest.ts`](./sdk/seorak-ingest.ts) and
[`sdk/seorak_ingest.py`](./sdk/seorak_ingest.py); see
[`docs/specs/open-local-ingest.md`](../../docs/specs/open-local-ingest.md).

Agent events are committed to local SQLite first. Free does not receive a small
Seorak-hosted allowance and does not upload product data to Seorak's Cloudflare
resources.

In this repository the same path is `npm run dev:web`, which proxies `/api` to
the plane on 4317 by default — the dashboard comes up with no worker running at
all. Point it at a worker instead with
`SEORAK_DEV_API=http://localhost:8787 npm run dev:web`. It stays a proxy rather
than a cross-origin call because a loopback service that answers any web page is
a real hazard on a developer machine; the plane grants no CORS and refuses a
foreign `Origin`, and same-origin keeps that refusal absolute.

The managed beta adds browser authentication before capture setup:

```bash
npx seorak login
npx seorak setup
npx seorak status
```

`seorak login` uses an OAuth device flow with PKCE. The browser sees only a
short user code and approval screen; separate cell-scoped ingest and terminal
read credentials return to the CLI and are saved mode 0600 under
`~/.seorak/connection.json`. `setup` claims that state directory, installs the
eight Claude Code hooks, registers a background daemon, and verifies the full
read/write chain. Browser logout does not stop the collector.

This login path is the optional managed remote service. It is not required for
the Free product and does not represent limited managed hosting for Free.

Development from the monorepo, rather than from the installed package, can use
`npm run link:cli` at the root or `node packages/collector/bin/seorak.mjs`.

Manual/self-operated configuration remains available:

```bash
seorak login [--control-plane https://seorak.app] [--no-browser]
seorak setup                                   # uses the paired cell when present
seorak setup --worker-url https://my.worker    # non-interactive
seorak setup --worker-url https://my.worker --ingest-key <write> --read-key <read>
seorak setup --no-service                      # install hooks only; run the daemon yourself
```

On macOS, `setup` writes a launchd LaunchAgent to
`~/Library/LaunchAgents/app.seorak.collector.plist` (RunAtLoad + KeepAlive, with
`SEORAK_WORKER_URL` plus configured write/read authority baked in, logging to
`~/.seorak/daemon.log`) and loads it via `launchctl`. Re-running `setup` preserves
those values unless a flag or environment variable replaces them. The daemon
copy-truncates that exact log inode above 8 MiB at startup and on its 30-second
heartbeat, retaining one bounded `daemon.log.1`; this keeps launchd's already-open
stdout/stderr descriptors attached to the current pathname. On other platforms
(or with `--no-service`) it skips the service and prints the `seorak start
--foreground` command to run the daemon yourself. Ctrl-C or a termination signal stops
that daemon once it has finished what it is at. If the stop hangs, a second one, at least
5 seconds after the first, ends it at once, with exit code 130 or 143.

Verification checks both credential roles: the read key must reach `/live`, and
the ingest key must reach the `/events` parser through a deliberately invalid
request that cannot write data.

Then answer the #1 question — *is it actually working?*:

```bash
seorak status        # ✓/✗ checklist: hooks, daemon, read/ingest authority, shipping, capture, codex
seorak accounts      # list, discover, add, remove, or refresh connected multi-account AI profiles
```

All commands:

```bash
seorak [--once] [--days 7|30|90] [--worker-url URL] [--json]
seorak --version
seorak open [--print] [--worker-url URL]     # alias: seorak dashboard
seorak setup [--resources] [--connect-accounts] [--poll-quotas] [--no-service]
seorak setup --worker-url URL [--ingest-key KEY] [--read-key KEY]
seorak status [--worker-url URL] [--json]
seorak login [--control-plane URL] [--no-browser]
seorak start [--foreground]                  # load the LaunchAgent (or run the daemon in this shell)
seorak stop                                  # unload the LaunchAgent and on-demand action runner
seorak restart                               # cleanly restart the collector LaunchAgent (alias: seorak reload)
seorak reload                                # alias for seorak restart
seorak ask "<question>" [--days 1|7|30|90] [--all] [--cwd DIR] [--deterministic] [--json]  # grounded stat answer from local SQLite
seorak chat [--days 1|7|30|90] [--all] [--cwd DIR] [--deterministic]  # interactive grounded stat chat REPL
seorak uninstall [--hooks] [--purge] [--dry-run]
seorak home [NAME-OR-ID]                     # list or switch Personal / Shared workspace home
seorak local [report] [--json]
seorak local history-reach [--json]
seorak local sessions
seorak local replay <session-id>
seorak local dashboard [--port 4317]
seorak local export --output /absolute/path.json
seorak preflight [--cwd DIR] [--strict] [--json]  # live load, collisions, quota, and readiness verdict
seorak capacity [--requested <1..32>] [--json]
seorak verify [--session ID] [--cwd DIR] [--diff-file PATH] [--strict] [--json]
seorak scoreboard [--days 7|30|90] [--all] [--cwd DIR] [--json]
seorak fleet [--cwd DIR] [--all] [--watch] [--interval SEC] [--json]
seorak emit (--stdin | --file PATH | --event JSON) [--cwd DIR] [--url URL] [--local] [--device-id ID] [--json]
seorak mcp [setup] [--agent LIST] [--days N] [--scopes LIST] [--port PORT] [--url URL] [--rotate] [--env-var [NAME]] [--json]
seorak mcp status [--agent LIST] [--port PORT] [--url URL] [--json]
seorak mcp remove [--agent LIST] [--json]
seorak mcp print [--agent LIST] [--port PORT] [--url URL] [--env-var [NAME]] [--json]
seorak reclaim [plan] [--project LABEL|REF] [--kind KIND] [--json]
seorak reclaim clean|trash|remove-worktree|clear-lock <rsc_...> [--ack <reason>,...]
seorak reclaim run [--dry-run] [--max items=N,bytes=SIZE,time=DURATION] [--json]
seorak reclaim log [--json]
seorak reclaim doctor [--json]
seorak remote credential [--rotate]
seorak recovery download --cell URL --output /absolute/dir
```

Accounts:

```bash
seorak accounts [list] [--json]
seorak accounts discover [--connect-all] [--poll] [--no-hooks] [--json]
seorak accounts connect-all [--poll] [--agent <agent>] [--no-hooks] [--json]
seorak accounts add [<label> | --label <label>] --dir <path> [--agent <agent>] [--poll] [--no-hooks] [--json]
seorak accounts rename <label-or-ref> (<new-label> | --label <new-label>) [--json]
seorak accounts remove (<label-or-ref> | --account <label-or-ref>) [--strip-hooks] [--json]
seorak accounts poll <on|off> [<label-or-ref>] [--json]
seorak accounts refresh [<label-or-ref> | --account <label-or-ref>] [--json]
```

`seorak accounts add` refuses the bare labels `on`, `off`, `yes`, `no`, `true` and `false`.
To use one of them, write `--label off`.

`seorak verify` without `--session` covers every active session in the checkout.
If any of them is blocked, the answer is about a blocked session and `--strict` exits
nonzero; every active session is listed below with its own status. The newest run counts
also after it ended, and when it is reported above a list of active sessions, a line says
that it is no longer active. Pass `--session ID` to judge one run alone, for example from
an agent checking its own work next to another agent.

The diff of a session that is still open is read from the commit it began at to the
files as they are now, as it will be read at its end. So a skipped test is reported before
and after it is committed. A new file that git does not track yet is read when the edits on
record account for all of it: the run once wrote the whole file, or added every line in it.
Lines that you put into such a file later count too. Any other one, such as a scratch file
of yours, one that a shell command made, or one over 2 MB, is not read. A line says how many
of those were changed since the run began (`newFilesNotRead`), or that git did not name them
in time, and `--strict` passes. A session that is resumed
begins anew, unless it never ended, or its last receipt found such a shortcut or could
not inspect the diff. Each checkout has a diff of its own: a session that goes on in
another worktree or clone finds the open one again when it is back. So does one whose agent
goes there by itself: from its first edit there on, `seorak verify` answers in both folders.
A shell command alone, or an edit by the path of the other folder, does not show that the
agent is there. Where git needs more than two seconds at two edits to tell of which repository that
worktree is, it is asked again after three minutes, and until then the run is not known there. Where
nobody knows the commit that the run began at, or the diff is empty although the run made edits
since, the answer says `diff_not_inspected`.

What others commit does not count for the run. After a pull, a merge, a rebase or a step to
another branch only its own changes do: what is not committed, and the commits that git's log
of HEAD and of the branches says were made here since the run began. Those that it left on another
local branch count as long as the branch is there, so a skip on `feat` blocks after a step back to
`main` too. Dropped, amended or on a deleted branch they do not. Work of its subagents and
of a developer beside it counts too, because nobody can tell them apart. The log of a worktree
goes with it. So where a shortcut stands in a pushed commit of yours that no log holds, the
answer is `commits_unknown`, neither blocked nor ready. What was not committed when the run
began, and what another session does in the same checkout, still count for it.

What it does not see of a run that moves between folders or ends early:

- Edits and checks are not told apart by folder. A run that works in two checkouts and has an edit in
  one that no check followed yet is blocked in both, until a check passes or it ends. And a check that
  passed in one counts for the edits in the other.
- A session keeps the open diffs of 16 other checkouts. With more, the oldest is forgotten.
- A run that goes on after its end without a new start is not known in the folder it ended in. The
  answer there is about the newest other session, or `--strict` fails.
- A run that starts again in one checkout while its end in another one is still at work, as with a
  slow git, can read `ready` in the first until it edits there and that is not committed.
- A run that commits in a repository of another project has no diff there. With `--session` the
  answer is about the folder in which the run ended, wherever you ask.
- A run that began outside any repository, or before the first commit, and ended outside one passes
  `--strict` with `--session` from another folder, as `caution`.
- A commit that no log holds and whose author's and committer's dates are both older than the run
  counts as older work.
- A test that is missing from the disk under `skip-worktree` reads as unchanged, because a sparse
  checkout looks the same.

`diffUnread` tells why: `base_unknown`, `empty`, `commits_unknown`, `refused` where a filter of the repository
covers the diff or can (`.git/info/attributes`), `hidden` where git shows no line of a changed
test or gate file, because of `assume-unchanged` or `skip-worktree` or because it calls the file
binary, `not_read` when git was too slow, the diff over 2 MB, or git capture off, or `elsewhere`
where `--session` names a run of another folder that is still open, or that ended outside any
repository. After an end it is what the end saw, but asked in the folder of the run the diff is
read once more, unless it was `empty`. A shortcut that is found then counts, also one that you or a
pull put there since. Without one the folder has to have the work still. Where HEAD went to another
branch, the work was rebased or squashed, or something was stashed since and still is, the answer
stays what the end saw, and `not_read` when that end was outside any repository. Two things pass
there: a stash that was popped in another worktree since, and a commit that a clock set back dates
before the end. A run that edited files here and went on in another repository or worktree reads
`empty` or ready once its work here was stashed or is on no local branch any more. The diff of an
Antigravity or OpenCode run, whose end is seen half an hour late, is read once more only where git
did not give it to the daemon.
Where the machine slept or the daemon was off in the minutes after such a run, nobody read it, and
the answer is `unread_at_end`. An ended Codex run, whose end nobody sees, says `unread_at_end`.
Only `not_read` and `elsewhere` make `--strict` exit nonzero. A suppression in another source file
that git hides so is not looked for. The diff of a run that began before the first commit holds
every file, so a first commit of more than 2 MB is `not_read`.
A `--diff-file` that holds other text than a diff is an error, and an empty one of a run that
made edits is `empty`.
Content that Git LFS keeps does not count toward the 2 MB, but a new text file of up to 2 MB
under LFS does. Where it is left out, the rest has to be plain, or the diff is `not_read`: no
file is renamed since it was staged, turned into a link, in conflict, or put back on the disk
after it was staged. No picture or other binary file is changed and not staged. No more than 100
files are changed and not staged. And where a file is gone, no new one is like it unless both
are staged as a rename, and none is a large file of LFS. Each new file is compared with each
that is gone, so eight files that are moved and then changed are too many, and a deleted picture
counts toward the 2 MB once for every four new files under LFS. Also `not_read`, at any size, is
a file of a test folder that is moved unchanged into a folder under LFS outside of it. A shortcut
in a new file of more than 2 MB under LFS that has no test name is not looked for.

A `not verified` line names what the record cannot show: a run without edits or
check results, or an agent whose passing checks are not observable. That is a Codex
session of a CLI from 0.144.3 up to 0.147.x, which hides the commands of its scripts, one
below 0.116.0, or one that was recorded before Seorak read check results from Codex. Such
a run with edits stays blocked unless a passing check is on record, and blocks the
checkout for as long as it is active (until it ends or has been silent for 30 minutes) or
the newest run there. A session that waits for your answer to a permission prompt is
listed and blocks the checkout like an active one for a day, or until its turn ends. The
count names it apart: `active sessions in the same checkout: 1, 1 waiting for you`.

A `failed, no pass recorded since` line names every check whose last recorded result is a
failure, and an `out of date` line the strongest check that passed, when its last pass
did not see every edit (`openFailures` and `staleCheck` in the JSON). A command line is
recorded as one check, the strongest in it, and behind a pipe without a result. A lint that
failed is closed by `npm run lint && npm test` when that passes, because its exit code proves
both. `npm run lint; npm test` and `npm run lint | tail` prove no lint, so it stays open there.

A `last result not known` line names a check of which nobody knows how it ended
(`unknownChecks`): in `npm run lint && npm test | tail` the pipe hides whether the tests
failed, and nobody waits for a check in the background. Some filters (`jest -t name`, `go test
-run name`) and tools (`ctest` without `--no-tests=error`, `node --test`, `pnpm -r test`) end
with 0 also when no test ran, so they never put a pass on record. The verdict is then `caution`
at best and `--strict` exits nonzero, until that check passes. When a line failed and nobody can
tell what failed in it (`npm test && git push`, `npm ci && npm test`), the strongest check that
may have failed is named, also if it did not come to run. Cursor does not tell a check that prints
nothing from one that you declined, so there only `npx tsc --noEmit && echo ok` puts the pass on
record.

A check that no line held is not named, and neither is one that Seorak cannot see. It reads
nothing in a line with `if`, `for`, `while`, `case`, `[[`, `eval` or a function, not even the
check beside it, and it does not look into what `xargs`, `ssh` or `docker compose exec` starts,
or into a script whose name does not tell (`npm run check`). And a check that still ran when Codex
or Antigravity was killed is in the count alone (`1/2`), and is named a day later.

`seorak verify --strict` exits nonzero in a checkout or folder where no
session is recorded. Without `--strict` it answers for the newest run recorded
elsewhere and says so (`noSessionIn` in the JSON names the folder you asked about).
A run that was started elsewhere, as in the folder above, and is still at work joins the
answer once it edited a file of this checkout with its own tool. It can block, is named with
its folder (`recordedIn`), and never makes the answer ready.
Worktrees and clones of one repository are told apart by their folder names, so two that
share a name count as one checkout. Nothing on record tells a folder that was removed
from one that was renamed: where this folder has no run of its own, a run under a name it
may have had before is judged, and the answer says so (`askedIn`). A linked worktree
counts as never renamed, so its runs from before a `git worktree move` are not judged. When a
folder is renamed and another checkout is made under its old name, the runs recorded under
that name count as the other checkout's, also one that goes on in the renamed folder.
The first commit is part of what names a repository, also of one with a remote. After an amend
of it, or on an orphan branch, `seorak verify` finds the session that is open in the checkout,
or whose end found a shortcut or could not inspect the diff. One whose end inspected its diff and found none is not found, also when its tests
failed: the answer is then about the newest other session there, or `--strict` fails.

Local export creates a mode-0600 file and refuses overwrite. `seorak local
sessions` traverses every page, so it prints the complete local history rather
than a capped first page. `seorak local dashboard` is an alias: the daemon
already serves the plane, so the command prints where the primary dashboard is
and only starts a plane itself when none is running (a `--no-service` install,
or an ad-hoc read). Subscription state never narrows these local paths.

Session reads refuse the rows the daemon's momentum sweep manufactures. A
`git.momentum` swept under the synthetic `daemon-momentum` id opens a session row
with no repo identity, which the hosted side already filters out; the local
readers did not, so the two halves of one product disagreed about how many
sessions you ran. The rows stay in the database — history is the authority — and
the filter lives in the read path.

`--purge` is the irreversible local deletion path. It first revokes capture in a
content-free record outside `SEORAK_DIR`, proves the daemon stopped, removes
hooks, drains hook invocations that already started, and deletes only the exact
state-directory device/inode recorded before teardown. Interrupted deletion
resumes from the retained journal; `seorak setup` refuses until it completes,
hooks record nothing meanwhile, and `seorak status` fails and says so.
The external revocation receipt remains so cached hook commands cannot recreate
state. A later `seorak setup` explicitly reactivates capture.

Plain `uninstall` intentionally retains state. Because it also retains hook
bindings, use `--hooks` when the goal is to stop local capture without deleting
history. Both `--hooks` and `--purge` take the hooks out of Claude Code, Gemini
CLI, and Cursor, in the default settings and in every connected account. When a
file that holds Seorak's hooks cannot be changed, uninstall names it and exits 1.
None of these commands delete data already sent to a hosted worker.

`status` exits nonzero when anything critical is missing, so it doubles as a
CI/health check. What counts as critical depends on what was asked for: hooks and
the service always, and the worker legs only on an install that opted into a
connection. After `setup`, restart Claude Code (or start a new session) so the
hooks load.

### Upgrading

Run `setup` of the new version, then restart your agents. Only `setup`, the
daemon, and the hooks of a version upgrade the local history. Any other command
of a newer version leaves an older history as it is, and one that has to read
it, such as `npx seorak@latest scoreboard`, asks for `setup` first, because the
installed hooks could not write to an upgraded one. End a run
before you update: one that began under 0.3.0 or older, and goes on in another worktree
afterwards, can read `ready` in the folder it began in.

## The summary (`seorak`) vs setup (`seorak setup`)

`seorak setup` is the one-time step: it installs hooks and the background daemon
and verifies the chain. You run it once (and `seorak status` to check it).

`seorak init` remains a supported compatibility alias for existing scripts and
global installations. New instructions use `setup`.

`seorak` with **no subcommand** prints a short summary of this machine's record
and exits. It reads `history.sqlite` directly, so it needs no running daemon, and
it makes no network request.

```bash
seorak                       # print the summary and exit
seorak --once                # the same, spelled out for scripts
seorak --days 30             # add a line about the last 7, 30, or 90 days
seorak --json                # the same readings as JSON
```

On a small example history, `seorak --days 30` prints:

```text
seorak v0.3.0
  last 30d: 15 sessions, $25.19 est., 75% ship
  live: 2 active (0 subagents), 1 waiting on you, 0 file collisions
    claude-code [active] in checkout-web (38 calls)
    codex [idle] in billing-api (21 calls)
    claude-code [idle] in docs-site (12 calls) [waiting on you for 4m]
  preflight: clear [proceed] | capacity: go (room for 1)
  history: 27 sessions, 1169 tool calls, $47.88 estimated
  dashboard: http://127.0.0.1:4317/dashboard
  commands: seorak fleet [--watch] | seorak preflight | seorak verify | seorak status | seorak open
```

A stat that was not measured is left out or named, as in `capacity: unknown`, and
never printed as zero. Tokens that an older version counted wrongly are left out, and
a line below the figure says for which agent, up to when, and in how many sessions.
`--json` holds that as `usageCountedSince`: `since` is the time of the newest usage left
out, and `sessions` is `0` when only the period before this one misses some. The
dashboard link never carries a token or device credential.

Cost is worked out from list prices for the standard tier. A reply in Claude's fast mode costs
twice what is shown, and one with inference in the US only a tenth more. For OpenAI's models it
can be too low as well: Codex does not say how many input tokens were written to the cache, which
costs a quarter more since GPT-5.6, and no agent says that a request had more than 272,000 input
tokens, which doubles the price of its input and raises that of its output by half, or that it ran
in the fast tier. When a list price is corrected, the sums of a period and the replay of a session
follow it. In a list of sessions each keeps the cost it was stored with.

A change against the period before is left out when the record began after that period
did, and in the weeks after the update that names Claude's cache of one hour, until both
periods lie behind it: what was recorded before is priced as five minutes. Codex, Antigravity and OpenCode are read from their transcripts, so a conversation
from before the install counts from the time it was stored. A history of these three alone
that was rebuilt begins with its first stored hour of machine load, or with the rebuild.
In Claude Code such a conversation counts from the first start that Seorak recorded, and what
it used before is in no figure.

Everything deeper is a command of its own:

- `seorak fleet`: the open sessions, wait times, trees, and file collisions
  (`--watch` repeats it).
- `seorak preflight`: machine load, sibling runs, and file collisions, before you
  start more work here.
- `seorak verify`: the run verification receipt for this checkout: of a blocked
  active session if there is one, else of the newest run.
- `seorak scoreboard`: yield, rescues, and verification per agent in this
  repository (`--all` covers every project).
- `seorak ask "<question>"` and `seorak chat`: grounded answers about your own
  stats.
- `seorak open`: the dashboard.

Release notes live in `NEWS.md` inside this package, one `## <version>` heading
per release.

## Install hooks in Claude Code

`seorak setup` idempotently merges the eight Claude Code bindings (plus Gemini
CLI and Cursor bindings when detected) and backs up the existing settings file,
unless it holds Seorak's hooks alone. The backup is the file as it was, so it
can hold Seorak's hooks from before, and uninstall leaves it. Setup changes only
Seorak's own entries: your other hooks, comments, and formatting stay as they
are. When a settings file cannot be changed, setup names it and exits 1. It
still does the others, unless the file is Claude Code's own: then it stops
there. Seorak does not write through a symbolic link, so setup names a linked
settings file the same way. In a profile that no account names, setup renews the
commands that ran an older copy it had staged under `~/.seorak/runtime`, changes
nothing else there, and names every other file that runs the hooks of another
install. Use `seorak setup --no-service` when only hook
installation is wanted.

A binding names the Node that ran setup, by a path that outlives an upgrade when
your version manager keeps one (`/opt/homebrew/bin/node`, for example). When the
manager keeps none, as with nvm, removing that Node version stops the hooks:
`seorak status` then fails, and the next `seorak setup` repairs them.

`seorak status` is the source of truth for the exact installed set; hand-written
absolute hook commands are not supported.

`PostToolUse` and `PostToolUseFailure` are two SEPARATE Claude Code events: `PostToolUse` fires only when a tool call *succeeds*, `PostToolUseFailure` only when it *fails*. Both are bound to the SAME `hook-tool-use.mjs` script; it derives the `errored` flag from `hook_event_name` (false on success, true on failure). For a Bash command that is a check it also reads the exit code at the start of `error` and whether the command went to the background or was cut off: a check whose result nobody can tell carries no `errored`. **Both registrations are required**: omit `PostToolUseFailure` and failed tool calls are never recorded, so the error rate undercounts (it would look like nothing ever fails).

`Notification` captures the *needs-you* moments (permission prompts and idle
waits) that power the live "needs you" status and interventions; `UserPromptSubmit`
captures steering cadence (that a prompt was sent, envelope only, never the
prompt text); `Stop` and `StopFailure` bind `hook-turn-end.mjs` so turn
completion versus API-error failure is recorded without reading assistant text.
Omit any binding and those stats silently under-count, so install all that your version knows;
`seorak status` reports the exact set that is bound.

An older Claude Code ignores a whole settings file, permission rules included,
when the file names a hook event it does not know. `StopFailure` came with 2.1.78,
`PostToolUseFailure` with 2.0.56, `SessionEnd` with 1.0.85, `SessionStart` with
1.0.62 and `UserPromptSubmit` with 1.0.53. Setup reads the version from the newest
session file of the profile, leaves out what that version does not know, and says
so. Update Claude Code, send it one prompt, and run setup again to bind the rest. With
no session file to read, setup binds all eight. `seorak status` fails for a
profile whose settings are ignored this way, also when the event there is not
Seorak's: that entry is yours to take out.

Hooks block the Claude Code event loop, so they must be fast. The tool-use and
turn hooks of Claude Code each commit one event to `~/.seorak/history.sqlite` and
append it to `~/.seorak/events.jsonl`, after any line that a killed hook left out.
The session-start and session-end hooks also read the repository with `git`, each
call with a short time limit, and store up to four events. No hook makes a network
call.

Appends and acknowledged rollover share an owner-token lock:
every operation freezes its collector paths before waiting, a live owner is
never displaced merely because it is old, and an expired owner cannot remove a
successor's lock. If another live writer holds the lock for the full five-second
hook budget, the hook preserves the Claude session and atomically records a
content-free `capture-failure.json` marker. A hook that cannot register with the
collector, or that fails while it reads its input or records its event, leaves
the same marker and exits with an error. That error is the only trace when the
marker cannot be written either. `seorak status` says which of the three
happened and what to check, and fails until the gap is acknowledged and the
marker is removed.

An agent that ends a hook before it is done leaves no marker. Claude Code allows
a session-end hook 1.5 seconds unless its entry names more, so setup writes
`"timeout": 60` there, the longest it accepts. Closing a session usually takes a
fraction of a second and at most those 60 seconds. A value you set yourself is
kept. The other hooks keep the limit of their agent: 30 seconds for
`UserPromptSubmit` and ten minutes for the rest in Claude Code, one minute in
Gemini CLI.

The session-start hook uses `git` to say which repository the session is in and where its
history stands. It leaves the log of the week to the daemon, which records the momentum of that
repository (see below) within a minute or so, and when it runs again after it was off.
With `SEORAK_MOMENTUM=0` no momentum is recorded. The session-end hook uses `git` to say what
the session shipped. Tool calls run no `git`.

### Not every `claude` is your session (`SEORAK_CAPTURE`)

The bindings live in `~/.claude/settings.json`, which is global: they fire for
every `claude` process on the machine, including the ones some other program
spawns for itself. A tool that shells out to `claude -p` for its own work (a
build step, an enrichment pass, a bot) produces perfectly real agent
invocations that are nobody's development session, at volume: measured on one
machine, 1,038 of the 1,202 counted sessions in a 7-day window came from a
single such daemon.

Nothing in the payload tells them apart. `SessionStart` carries only
sessionId, cwd, transcriptPath, and a source of `"startup"` or `"resume"`, and
a programmatic invocation reports `"startup"` exactly as an interactive one
does. `CLAUDE_CODE_ENTRYPOINT` is present but INHERITED from the ancestor
process, so it names what launched the ancestor rather than what this
invocation is. The transcript would say, but it is prompt text and code, which
this collector does not read. So the spawning program is the one that gets to
say:

- `SEORAK_CAPTURE` — set `0` in the environment of an agent you spawn, and
  every Seorak hook that process fires exits 0 having recorded nothing. This is
  the switch a program that spawns coding agents sets so its OWN invocations are
  not recorded as the developer's sessions. Unset, or set to any other value,
  captures normally (same spelling of "off" as `SEORAK_CODEX` and
  `SEORAK_MOMENTUM`).
- `SEORAK_LAUNCHER`: set a short label (for example `my-launcher`) in the
  environment of an agent you launch ON the developer's behalf, when that
  session IS their work and should be kept. The session is recorded exactly as
  any other and counted in every stat; the SessionStart hook also records the
  label beside it, and the Integration API reports it as `launcher` on the
  session's summary. The label is lowercased and must be a letter or digit
  followed by up to 63 of `a-z 0-9 . _ -`; anything else records no label and
  still captures the session. The first label a session gets is kept. A label
  never rides on an event, so it never leaves this machine. `SEORAK_CAPTURE=0`
  wins over it. See ADR 007 (`docs/adr/007-native-session-resolve-and-launcher-labels.md`).

The refusal is whole and silent. All eight bindings check it at the same gate,
before the payload is parsed, so a refused invocation cannot leave a session
that never ends or tool calls belonging to no session; nothing reaches
`events.jsonl` or `history.sqlite`, no `git` is shelled out to, and the
collector state directory is not created. The hook exits 0 either way, because
a hook that fails is a hook that disrupts the agent that ran it.

Because it is read per invocation, it is a per-child switch, not a machine
setting: exporting it in your own shell turns off capture for the sessions you
start there, and `seorak status` says so on its own line
(`• capture: off (SEORAK_CAPTURE=0 in this environment)`) so a switch set and
forgotten reads as a switch rather than as a broken install. The daemon-side
capture families keep their own switches (`SEORAK_CODEX`, `SEORAK_MOMENTUM`),
since the daemon inherits nothing from a process it never launched.

## Run the daemon

```bash
SEORAK_WORKER_URL=http://localhost:8787 npm run dev --workspace seorak
```

From a source checkout, the daemon and the hooks run the collector's sources but
import `@seorak/types` from its built `packages/types/dist`. After pulling or
merging a change to `packages/types`, rebuild it before restarting the daemon:

```bash
npm run build:publish --workspace @seorak/types
```

`npm run types-dist:check` says whether the build is stale. Until it is rebuilt,
new collector code can fail to load on an export the old build lacks: the daemon
crash-loops on restart, and a hook that fails to load records nothing for that
call.

Env vars:
- `SEORAK_WORKER_URL` — worker base URL for an OPT-IN connection. Unset means
  local only: the daemon runs no worker settings sync and `seorak status` reports
  a healthy local install rather than an unreachable localhost default.
- `SEORAK_LOCAL_PLANE_PORT` — loopback data-plane port (default `4317`).
- `SEORAK_LOCAL_PLANE` — set `0` to stop the daemon serving the plane at all.
  Capture is unaffected; only the dashboard read path goes away.
- `SEORAK_SELF_HOSTED_ORIGIN`, `SEORAK_SELF_HOSTED_BIND`,
  `SEORAK_SELF_HOSTED_TLS_CERT`, `SEORAK_SELF_HOSTED_TLS_KEY` — remote access you
  operate. The same plane on a routable socket, behind a credential and TLS it
  terminates itself. **All four are required together**, plus a credential minted
  by `seorak remote credential`; anything short of that refuses to bind rather
  than binding something weaker. The origin must be `https:` and its port is the
  listen port. Loopback still needs no operator credential, but its Host/Origin
  admission is exact at the actual socket port. Why it is
  shaped this way: [`docs/reference/self-hosted-plane-hardening.md`](../../docs/reference/self-hosted-plane-hardening.md).
- `SEORAK_WEB_DIST` — absolute path to a built dashboard bundle to serve. Falls
  back to `@seorak/dashboard`, this package's exact-pinned dependency, resolved
  by name rather than by walking to a sibling directory; then to a source
  checkout's `packages/web/dist-dashboard`, which is the dashboard artifact
  rather than the combined website. With none present the plane still answers the
  route contract and says the bundle is not installed rather than printing a dead
  URL. A bundle whose declared `dataPlaneProtocolVersion` is not the one this
  collector speaks is REFUSED by name, and the plane serves the route contract
  without a UI: the alternative is a dashboard that reads the descriptor as
  unparseable and shows a sign-in screen over your own history.
- `SEORAK_INGEST_KEY` — shared secret sent as `Authorization: Bearer` on `/events`
  POSTs when the worker is owner-locked (unset for an open/local worker).
- `SEORAK_READ_KEY`: read token for gated GETs (settings sync, the managed
  entitlement, and the `/live` check in `seorak setup` and `seorak status`);
  defaults to `SEORAK_INGEST_KEY` when unset (one-token model). It never rides an
  `/events` POST, so a genuinely read-only token can be set here without touching
  ingest. Set it to an empty string and gated GETs go out unauthenticated —
  blanking the value asks for no header, not for the ingest key.
- `SEORAK_DIR` — collector state dir (default `~/.seorak`).
- `SEORAK_BATCH_DELAY_MS` — debounce before flush (default `250`, floor `1`).
- `SEORAK_SETTINGS_SYNC_MS` - how often a CONNECTED daemon refreshes the local
  `capture.json` cache from the worker's gated `GET /settings` (default `300000`
  = 5min, floor `1000`). One small GET per tick. A local-only install does not
  poll at all: the capture family has one authority per install, and there it is
  `capture.json` itself, written by the plane's `PUT /settings`.
- `SEORAK_RESOURCES` - opt-in OFF by default; set `1` to enable the local
  resource ledger scanner (`~/.seorak/resources.sqlite`, 10m poll, floor 2m)
  powering `/api/v1/{footprint,resources,leaks}`, MCP footprint/resource tools,
  and local disk/leak/lock readiness on `preflight` and `verify_run`.
- `SEORAK_ACTIONS` - ON by default; set `0` to refuse `POST /actions` (`503
  actions_disabled`) and all `seorak reclaim` queueing/runner actions.
- `SEORAK_MACHINE` - ON by default; set `0` to disable whole-machine load and
  process-tree observation (15s poll, floor 5s).
- `SEORAK_ANTIGRAVITY` / `SEORAK_OPENCODE` - ON by default; set `0` to disable
  the Antigravity or OpenCode local tailers.
- `SEORAK_CLAUDE_MCP_CONFIG`, `SEORAK_CODEX_CONFIG`, `SEORAK_CURSOR_MCP_CONFIG`,
  `SEORAK_GEMINI_SETTINGS`, `SEORAK_ANTIGRAVITY_MCP_CONFIG` - override target
  config paths for `seorak mcp setup` / `status` / `remove`.
- `SEORAK_RECOVERY_TOKEN` - one-time grant read only from the environment by
  `seorak recovery download` (refused as a CLI flag).

The daemon resolves the worker URL and both auth tokens once when it starts.
After changing any of them, re-run `seorak setup` so launchd rewrites and reloads
the service, or run `seorak stop && seorak start` after editing an existing
LaunchAgent deliberately.

Every `_MS` variable is parsed as a positive integer inside its own floor and a
`2147483647` ceiling (the signed-32-bit limit `setTimeout` holds). A blank,
non-numeric, zero, negative, or larger value reads as the documented default,
because `Number("")` is `0` and `Number("garbage")` is `NaN` — a timer given
either runs at ~1ms, which would turn a background cadence into a hot loop
against your worker.

## Codex capture

The daemon also tails Codex CLI rollout logs — no hooks needed, Codex already
writes its own session JSONL. Default ON; it costs one directory stat per tick
when `~/.codex` doesn't exist.

- `SEORAK_CODEX` — set `0` to disable the tailer (checked every tick, no restart
  needed).
- `SEORAK_CODEX_DIR` — sessions root to watch (default `~/.codex/sessions`).
- `SEORAK_CODEX_EXTRA_DIRS`: more sessions roots to watch beside it (unset by
  default). See [More than one Codex home](#more-than-one-codex-home).
- `SEORAK_CODEX_POLL_MS` — tail cadence (default `30000`, floor `1000`).

One look reads 500 rows of a transcript at most. While one has more, as when Seorak is
set up beside an open thread, the daemon looks again after a second instead of at the
next tick. It does the same for Antigravity and OpenCode.

Only sessions started AFTER the first tail tick are captured (an activation
cutoff, so history never floods the live board), and the same scrub rules apply:
counts and salted ids ship, file contents and prompts never do.

### More than one Codex home

Codex writes rollouts under its `CODEX_HOME`, so a program that runs Codex with a
home of its own writes them outside `~/.codex/sessions`, where the tailer does
not look. `SEORAK_CODEX_EXTRA_DIRS` names those roots. It adds to
`SEORAK_CODEX_DIR` and never replaces it, so your own sessions stay captured
whatever the list says.

- Colon-separated absolute paths. `~` is not expanded, and a relative path is
  refused.
- A path segment that is exactly `*` matches every directory at that level
  whose name does not start with a dot, which is how one entry covers a
  directory holding one Codex home per folder:
  `/Users/you/.example/homes/*/sessions`. No other wildcard exists.
- The roots are listed again on every tick, so a home created while the daemon
  runs is tailed on the next tick, with no restart.
- Each entry gets its own activation cutoff the first time it is watched. A
  root added months after your first run captures only sessions active from
  then on (with the same 30-minute grace), not its whole history.
- Session identity is unchanged: a session is still found by its own Codex
  session id, wherever its rollout lives.

On macOS, set it in the environment of `seorak setup`, which bakes it into the
LaunchAgent, restarts the daemon onto it, and keeps it on every later setup:

```bash
SEORAK_CODEX_EXTRA_DIRS='/Users/you/.example/codex-home/sessions:/Users/you/.example/homes/*/sessions' seorak setup
```

Quote the value, so the shell leaves the `*` alone. Run
`SEORAK_CODEX_EXTRA_DIRS= seorak setup` to remove it. Without launchd, set it in
the daemon's own environment. `seorak status` prints one `codex: also tailing`
line per entry, with how many homes a `*` entry names right now.

The oldest Codex CLI the tailer reads version-specific shapes from is `0.116.0`
(measured 2026-07-27 across 410 local rollout files and 259,332 rows). Older
versions still capture sessions, prompts, tool calls, and tokens; what they lose
is the shell error stamp and the quota window, and both go missing rather than
getting guessed. The daemon logs one warning per session when it sees a
below-floor version.

Git momentum / delta env vars:
- `SEORAK_MOMENTUM` — set to `0` to disable ALL git capture (momentum, session
  delta, the diff of a run, and the daemon sweep) entirely.
- `SEORAK_MOMENTUM_WINDOW_DAYS` — trailing window the momentum counts cover (default `7`).
- `SEORAK_MOMENTUM_IGNORE` — comma-separated extra ignore globs, APPENDED to the
  built-in generated/lockfile set (`package-lock.json`, `pnpm-lock.yaml`,
  `yarn.lock`, `dist/`, `build/`, `*.generated.*`, `*.snap`, `*.xcassets`). Lines
  changed in ignored files are still counted — but separately, as
  `generatedLinesExcluded`, never folded into the headline.
- `SEORAK_MOMENTUM_SWEEP_MS` — daemon commit-history sweep cadence (default `3600000`
  = 1h, floor `1000`). Each tick walks the local repo registry and emits a
  `git.momentum` per repo, catching manual/non-Claude commits. The floor is there
  because that takes up to 14 `git` commands per registered repo. A tick stops
  measuring after 30 seconds, and the next one starts with the repos it did not
  reach, so with very many repos each is refreshed less often than once per tick.
  Between two ticks the commits of a repo are also credited soon after a session in it
  ends, or one of its turns, and about a second after a tool call, a prompt or the start of
  a session when a `HEAD` has moved, before its worktree may be removed. What is committed
  after one such look gets no credit when it is squashed and its worktree and branch are
  removed before the next one. That can be work of a single command, and also a commit you
  make by hand after the last turn. A squash or a rebase is credited by comparing its lines
  with those of the old commits, so it gets no credit when they were in a clone that was
  deleted before a look, or when it is a squash and `git gc --prune=now` has removed them. Of a
  file of one commit that is committed again in two parts, the second part can get none.
  When a file is committed while some of its edits are not staged, the commit that has those
  later gets no credit for them. Nor does a new file that is renamed after `git reset` took
  its commit back.
  Where two sessions, or a session and you, wrote lines that are in one commit and nothing says
  which is whose, nobody is credited with them. An amend that renames more than 100 files and
  changes each keeps the credit of the first 100, and the log says so. With `diff.renames`
  switched off in your git configuration, files that an amend moves lose their credit.
  An amend that renames, joins or drops files moves their credit with them. When it is undone,
  or a further amend follows, some of that credit can be lost. A smaller file of somebody else
  that an amend appends to a file of a session counts for that session, and so do the lines
  that you add to such a file by hand when you amend its commit.
  When git cannot read the folder of the last session, or gives no answer in any folder of the
  repo, its credit waits for three ticks. Then it goes on without that folder, after a turn
  too. Another clone that git cannot read holds nothing up. A commit from before the daemon saw
  this, which no readable folder made, can be from there: it gets no credit until that clone
  can be read again, and none ever when the worktree it was made in is gone. "Before" is anew
  when the daemon is started again while the clone is still broken. While three or more folders
  of your repos are on a drive that is away, credit in a repo that the daemon has not looked
  into since it was started waits for that drive.
  Lines that you committed on another machine and pull here can be credited to a session that
  edited the same file in a worktree or a clone which was removed since the last look.
  A folder whose first commit changes, as when it is begun anew, on an orphan branch or after
  another history is merged, is another repo from the next session there. A clone that shares
  no history with it any more gets credit again with the next session in that clone, and work
  that is squashed in both can be counted in each when the clone was registered last.

State files in `~/.seorak/`:
- `history.sqlite` — versioned permanent raw event authority plus local session,
  hour, transition, archive, and managed-sync checkpoints. Hosted
  acknowledgement never deletes its raw rows.
- `archive-key-v1` — mode-0600 AES-256 key for managed archive ciphertext. It
  stays local and is included only when the owner backs up the full state
  directory.
- `archive-key-v1.replaced`: when a new key was made because the file of the old
  one was empty or gone, after archives had been sent. Those open only with the
  old key, and `seorak status` says so.
- `managed-sync-home`: the id of the managed home that holds this machine's sync chain,
  written with its first batch. While another home is connected, the daemon takes no
  request from it to send everything again. Empty when the home did not say who it is.
- `daemon.log` / `daemon.log.1` — local daemon diagnostics. The current log is
  checked at startup and every 30 seconds. Once it exceeds 8 MiB, the newest
  8 MiB is durably published as the sole archive before the current inode is
  truncated in place. A failed archive leaves the current log untouched for the
  next check; a long line can exceed the limit until that check runs.
- `events.jsonl` — active compatibility mirror. Once it reaches 16 MiB, the
  daemon rolls it over only when both the selected delivery protocol and local
  attribution acknowledge the exact end of file. SQLite remains complete across
  rollover and hosted outages. An event that a hook stored without its line, because
  another process held the log, gets the line from the next writer, but it can stay
  without one, in SQLite alone, when the clock was set back, the log rolled over or an
  import stored other events before that.
- `events.generation` — monotonic local rollover generation, used to
  disambiguate rejection-checkpoint offsets after compaction.
- `events.offset` — generation-bound byte offset of the last successfully
  shipped event, with a digest of the bytes before it. A log that no longer has
  those bytes there is read from its top.
- `events.rejections.json` — constant-bounded, content-free classifications for
  malformed or individually oversized complete records. It stores exact
  `offset`/`nextOffset`/byte/reason tuples only for the current unacknowledged
  chunk (at most 128), plus current and historical count/byte buckets by closed
  reason. It never copies rejected JSON, key names, ids, or values. `seorak
  status` fails when the current event-log generation has any classification;
  prior generations retain aggregate forensic evidence without failing a
  repaired chain.
- `capture-failure.json` — constant-size, content-free proof that one or more
  hooks failed in a way that can lose an event. It stores only a closed reason
  and the recorded time, never event, session, prompt, tool, path, or payload
  data. It keeps the first failure, and later ones do not replace it. It is
  deliberately separate from the offset-bound rejection checkpoint and makes
  `seorak status` fail until the gap is acknowledged and the marker is removed.
  The reasons are:
  - `event-log-lock-timeout`: events were not recorded after event-log
    contention. Other writers held the event-log lock for the full five seconds
    that a hook waits, and the history did not take the event within another
    two seconds. Fix the competing writer.
  - `hook-lease-failed`: events were not recorded because a hook could not
    register with the collector. It registers with a small file in
    `~/.config/seorak/collector-lifecycle`, so that `seorak uninstall --purge`
    waits for it. Check the permissions and free space of that directory and of
    `~/.seorak`.
  - `hook-failed`: events may be missing from the history or the event log
    because a hook failed after it had registered. Check the hook's error
    output, and the permissions and free space of `~/.seorak`.
- `settings.json` — the non-capture `/settings` families the dashboard writes
  through the local plane (notifications, Live Activity, project themes, merges,
  archive). The capture family is deliberately NOT here: it stays in
  `capture.json`, which the hook processes already read on every event, so there
  is one on-machine authority for it instead of two that can drift.
- `capture.json` — the effective Data & capture toggles. On a local-only install
  the plane writes it directly; on a connected install the daemon syncs it down
  from the worker. The dashboard's save replaces neither this file nor `settings.json`
  while it cannot be read or is damaged: it fails, and `seorak status` names the file.
  While `capture.json` itself cannot be read or is damaged, no switch in it comes on:
  the daemon keeps what it read last, and a hook, which starts anew, has them all off.
- `chat-config.json` - the provider, model and API key that Ask uses, mode 0600. The key goes
  only to the host it was saved for: with another provider Ask has none until you enter one.
  While the file cannot be read or is damaged, Ask answers without a model, a save of these
  settings fails so that the key is not lost, and `seorak status` names the file.
- `shipping-status.json` — content-free current delivery state (`caught-up`,
  `retrying`, or `blocked`) consumed by `seorak status`.
- `device-id` — stable UUID for this machine (created on first run).
- `heartbeat` — epoch-ms the daemon last proved it was alive (rewritten every
  30s; `seorak status` reads it to tell a hung daemon from a stopped one). While the
  daemon imports an older `events.jsonl`, two decimals say how many percent are read.
- `codex-tail.json` — the Codex tailer's cursor state (schema `version: 1`:
  activation cutoff, per-rollout byte offsets, per-model token walk, and tool
  calls held across a tick). Local only; holds absolute rollout paths. Only
  version 1 is accepted; a missing, retired, or future `version` fails closed and
  re-mints rather than guessing at cursor meaning. A session that was captured before is
  then read on when it is resumed or went on unread, unless its rollout was cut or rewritten
  before: its rows could be stored twice, so it is left out and the daemon's log names it.
  One that was read to its end and is over by then gets no receipt.
  An entry with a damaged field counts as missing, and only for its own rollout. The place
  in a rollout that is gone is kept for seven days, and one that turns up elsewhere is read
  on there. A row of more than 64 MB is passed over with one line in the log, and its session
  gets no receipt. `antigravity-tail.json` holds the same for Antigravity transcripts,
  and `opencode-tail.json` for the sessions in OpenCode's database.
- `gemini-chat-usage.cache`: what each reply in the chat files of Gemini CLI's subagents
  used, mode 0600, so that a hook reads a finished file once and not at every tool call. It
  holds token counts, model names, reply ids and hashed paths. A session that no hook asked
  for in a week is dropped, and the file stays below about 1 MB. Safe to delete: the files
  are then read again, with the same result.
- `repo-salt` — per-machine secret (32 random bytes hex) used to hash repo
  identities. Created lazily on first momentum capture. NEVER leaves the machine.
  Honors `SEORAK_DIR`. Single-machine tradeoff: the same repo gets a stable
  `repoId` on this machine but a different one elsewhere — intentional, so a
  `repoId` is never correlatable across machines or reversible to a path/origin.
  Lose this file and ids rotate.
- `session-cursors.sqlite` — versioned transactional local resume state for
  Claude transcript usage and session-bounded git delta. A subagent's own transcript
  has a cursor of its own, `<sessionId>/<agentId>`. Transcript cursors are
  retained across `SessionEnd` because Claude can resume the same session and
  transcript; deleting or age-pruning them would count old usage again. Git
  start state outlives a compaction and is consumed at session end, once a delta
  with a count and the receipt that were measured from it are stored. A receipt
  that found a shortcut or could not inspect the diff leaves the commit that its
  diff began at. Never-ended sessions remain as database rows instead of one inode
  each. The daemon losslessly imports legacy `cursor-<sessionId>` and
  `gitcursor-<sessionId>` files, commits them first, and only then removes the
  source files. Transcript UUIDs and git SHAs stay local.
- `repos.json` — local registry mapping `repoId` → absolute toplevel path (+ label,
  lastSeen), populated from observed session cwds. The absolute paths are
  used as git cwds for the daemon sweep and never ship.
- `commit-watch.json` and `ledger.json` (with `ledger.previous.json`): how far each
  repository's commits are credited to sessions, and which session edited which file. File ids
  are salted; commit SHAs and folder paths stay here and never ship. While one of them
  cannot be read, or is from a newer Seorak, the daemon credits no session with new commits
  and replaces nothing in them: `seorak status` names the file, and the credit goes on once
  it can be read, or once the newer version is back. With `ledger.json` from a newer Seorak
  `events.jsonl` is not rolled over meanwhile, so it grows past 16 MiB. What a damaged one holds is kept beside
  it as `<name>.unusable-<time>`, with one line in the daemon's log, and the credit goes on
  from the previous checkpoint of the edits, and from the records in `survival/`. A daemon
  that has read `ledger.json` before goes on with what it knows, and writes the file anew.
  Edits older than 90 days by then are dropped. A damaged record in `survival/` is not
  checked, and a copy is kept in the same way when its session earns more credit. A check
  that was sent before is then not sent again, as it would have less in it.
- `repo-identity.json` — schema-version-2 local ledger keeping each project's `repoId`
  STABLE across a GitHub rename/transfer, an https↔ssh change, a folder move, or a
  transient unreadable `.git/config`. Each entry anchors one `repoId` to its salted
  git root-commit key plus every origin url and toplevel path the repo has been seen
  at. The urls and paths never ship. Not a throwaway cache:
  deleting it re-mints the legacy seed, which preserves the id of a repo still at its
  recorded origin/path but rotates one whose origin has since changed. Only version
  2 loads; any other version is quarantined byte-for-byte.
  While it cannot be read (wrong owner or permissions) it stays in place with a warning,
  and no new project, folder or remote is saved to it until it can be read again.
- `repo-identity.json.lock`: an empty file. A process that adds to `repo-identity.json`
  holds a lock on it for that moment, so that two at once lose nothing. Never holds data.
  Where it cannot be used (another user's, damaged), `repo-identity.json.lock-<uid>` serves.
- `repo-identity.json.unusable-<timestamp>` — a corrupt or unrecognized-version
  identity ledger, moved aside rather than overwritten so the historical ids stay
  recoverable by hand. Its presence means a warning was logged and some repos may
  have been re-minted. Safe to delete once you have confirmed the dashboard shows no
  duplicate project.

## Git capture (privacy)

Three git-derived stats, all COUNTS + salted ids only:
- **`git.momentum`** (the daemon, soon after a session starts and in its sweep): files-touched + NET line
  change (`linesAdded - linesDeleted`) + commit count over a trailing window.
- **`session.delta`** (session-end hook, or an end inferred from a transcript): did
  this session ship or thrash: `commitsLanded` between start and end HEAD (a COUNT,
  never the shas), `headMoved`, and uncommitted files-touched + NET change. A session
  that ends again stores another one, and each of its commits still counts once. When
  git gives no answer within its time limit, none is stored: what the session left is
  then unknown, not zero. `git status` has 2 s in a hook and 30 s in the daemon, so a very
  large checkout can have one for Codex and none for Claude Code.
- The daemon **momentum sweep** re-emits `git.momentum` per registered repo on a
  timer so manual/non-Claude commits are captured too.

Anti-vanity: raw lines-of-code is never a score — the headline is files-touched and
NET change, and generated/lockfile lines are filtered and reported separately as
`generatedLinesExcluded` so the exclusion is auditable.

**Only counts, a salted `repoId`, and a basename-only `repoLabel` ship.** No file
path, no diff, no commit message, no absolute path, no origin url, and — by
deliberate decision — **no commit SHA** ever leaves the machine (a sha is a
correlatable fingerprint that would defeat the salted `repoId`). The absolute
path / origin url / start sha are consumed only locally (hashing, commit counting)
and discarded. A non-git working directory produces no event at all (honest-empty,
never a zero-filled row). Neither does a session whose uncommitted changes could not
be counted, and then its commits are not counted either: a git older than 2.31, a
read that ran out of time, a SHA-256 repository, or one with a
`.git/info/attributes` file. A changed file under a git filter has no count when
only the filter could say what would be stored, because Seorak never runs one: any
filter other than Git LFS (git-crypt, nbstripout) unless the file is staged or
deleted, an LFS file that needs more than 64 MB read in one go, one that was
committed before LFS tracked it, and one renamed into a filter or out of it while
something else is not staged. Nor has a repository with more than a hundred changed
files that `-diff` hides from a git older than 2.41. The resource views need git
2.41. The strict emit-allowlist in `emit.ts` is the runtime tripwire that enforces
this on every event before it is written.

## v1 slice scope

Shipping is at-least-once. This build emits exactly `schemaVersion: 1` and is
bounded by the shared `@seorak/types` contract to 128 events and 524,288 UTF-8
bytes. The delivery loop checks a bounded, three-second `GET /health` response
before reading a queue prefix. A proven empty intersection with the worker's
advertised accepted schemas blocks without reading, posting, or moving the
queue. Old, malformed, unavailable, or oversized health metadata stays unknown
and permits `POST /events`, which is the final authority. The verdict is cached
for five minutes and concurrent probes are coalesced.

A backlog drains as sequential prefixes: each prefix is retried in-flight with
bounded exponential backoff on a 5xx or network error (`ship.ts`), and its
durable byte offset advances only after a 2xx. A crash after acceptance but
before the offset write therefore replays that prefix; worker KV dedup and D1
`INSERT OR IGNORE` make the replay a no-op.

If those in-flight attempts exhaust, one independent durable-backlog timer retries
after half-to-full jitter: 30 seconds initially, exponentially capped at 15
minutes. A worker `Retry-After` delay (including 429) takes precedence. Successful
drain resets the backoff. Permanent 4xx responses remain blocked and keep the
offset in place. They retry only at the durable scheduler's 15-minute ceiling,
so a worker redeploy can heal the backlog without another local event while
avoiding a hot rejection loop. `seorak status` keeps the blocked condition
visible. New file events stay queued behind that open circuit and cannot bypass
the slow probe.
Closed worker protocol rejections are read through a 4 KiB byte-counted reader.
The status names emitted and accepted schema versions only when the worker
actually advertised them; legacy rejection stays explicitly unknown. The
expand-release-contract and rollback policy is
[`event-ingest-compatibility`](../../docs/reference/event-ingest-compatibility.md).

Every complete JSONL record is validated locally before batching. A malformed,
schema-invalid, or individually oversized record is classified in the bounded
`events.rejections.json` checkpoint and skipped only after that content-free
checkpoint is flushed to disk. An exact replay window distinguishes retry from
reclassification even when valid records create byte gaps, and an all-rejection
chunk stops at 128 records so the window cannot grow with backlog history. What
the window says of records that the log does not have in that place any more, or
that this version refuses for another reason, is dropped, and its counts stay. Later valid records continue. Each drain logs how many rejected records it encountered,
and `seorak status` fails on any distinct classification in the active
generation. Other 4xx responses retain the offset; specifically,
a worker 413/422 for a locally valid chunk is treated as collector/worker
protocol drift, never as permission to discard the record.

The active log generation and offset are the persistent send queue. A machine
that stays offline accumulates unsent events and resumes from the same byte after
recovery. Healthy, fully acknowledged generations are reclaimed; backlogs are
never deleted merely to meet a disk target.

## Repository boundaries

Nothing below changes how the package is installed or used. These are the rules
a contributor works under, and they are enforced by gates rather than by
convention.

Structured for extraction to a public `seorak-collector` repo (Apache 2.0).
Production source imports publish-safe `@seorak/types` and the exact
Apache-2.0-licensed `@modelcontextprotocol/server@2.4.0` runtime adapter, never worker
or web internals. The adapter serves the collector's private MCP resource at
the exact `/mcp/private` route; collector-owned authority and query services
remain on either side of it. The publish
artifact compiles collector-owned source to executable ESM and resolves shared
runtime contracts through the pinned `@seorak/types` release. It is a command package, not a library API: the eight declared executables are
the supported entry points.

The repository boundary gate checks `src` and `bin` against production
dependencies, then `test`, `scripts`, and package-level source configs against
the production-plus-development closure. Every manifest dependency section
and dependency alias is checked against the closed-package denylist.
Type-only imports and aliased or dynamic module loads do not bypass that
policy; computed module names fail closed.
