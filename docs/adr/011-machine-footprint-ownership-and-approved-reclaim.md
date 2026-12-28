# ADR 011: Seorak records what agent work leaves on the machine, fixes it in one click, and helps keep it fixed

- **Status:** accepted. Decided 2026-12-06 by the owner. Amended the same day,
  also by the owner: the footprint and its List view are a section of Seorak's
  own primary UI, not a separate shared web app, and are not drawn as islands (decision 9).
- **Date:** 2026-12-06
- **Builds on:** [ADR 002](./002-private-api-mcp-and-public-projection.md),
  [ADR 007](./007-native-session-resolve-and-launcher-labels.md),
  [ADR 008](./008-seorak-observes-and-does-not-control-agents.md),
  [ADR 009](./009-whole-machine-load-and-process-tree-observation.md), and
  [ADR 010](./010-independent-performance-and-verification-layer.md).
- **Narrows:** the "Control" refusal of ADR 009 for two acts the developer
  asks for with a click: removing files, and stopping a process whose work is
  over. Both are done by a separate on-demand runner, never by the daemon.
  ADR 008 is not reopened: no live session is stopped, steered, or approved.

## Context

On 2026-12-05 and 06 the owner cleaned a machine that runs many coding agents
at once (M5 Max, 18 logical cores, 64 GB, macOS 26). The private audit of that
cleanup found what generic cleaners miss on such a machine:

- **Test harnesses leaked about 18 GB of temp directories a day.** `$TMPDIR`
  held 64 GB in 348,850 directories. One test helper with 723 call sites made
  95% of the top-level entries. The fix was a cleanup in each of five
  repositories, not a cleaner; a day after the sweep, 38,344 new directories
  had already come back.
- **Clones make `du` lie.** `du` counted the home folder at 1.0 TiB on an
  893.5 GiB volume. 85 cloned lead worktrees showed 52.4 GB allocated and held
  3.25 GB of private bytes; `node_modules` showed 90.3 GB and held 19.6 GB.
- **Memory ran out before disk.** 22 sessions held 9.3 GB resident and their
  MCP servers about 2.4 GB more: each server in user scope starts once per open
  session, so 27 copies of one uvx server ran at once. 30+ open sessions drove
  the machine into swap.
- **Spotlight indexed 1.1 million items under `~/dev`**, 361,222 of them in
  `node_modules`, about 25 CPU-hours.
- **45 GB of Antigravity brain folders and 19 GB of Claude Code transcripts**,
  the only copy of those conversations.
- **Dozens of judgment calls:** credential files inside data folders,
  uncommitted work in backup folders, 66 Antigravity sandboxes of which 8 held
  commits found nowhere else, a stale `index.lock` that blocked a rescue commit,
  and a collector that broke when `main` moved.

Vendors clean up after themselves, each inside its own folders. Nothing knows
that a worktree was made by a Codex session that ended yesterday, that its
branch is pushed, and that the temp prefix growing beside it comes from one
repository's test helper. Seorak already has the pieces that know: session
start and end for every adapter, a host-pid join per session, a process table
every 15 seconds with working directories, a repository registry, and a salted
`repoId` for every project ([ADR 009](./009-whole-machine-load-and-process-tree-observation.md)).

The collector daemon crash-looped 264 times on 2026-12-06 from one schema
check. Whatever holds delete power must not be that process.

## Decision

### 1. Four parts, and only one of them removes or stops anything

| Part | Does | Never does |
|---|---|---|
| Collector daemon (`app.seorak.collector`) | Records resources and their owners, measures, classifies, answers reads | Removes, moves, or renames anything it does not own; signals any process |
| Reads (MCP tools and `/api/v1` HTTP) | How agents, the terminal, and the primary UI ask | Write anything, except queueing the developer's action request (decision 9) |
| The runner (`seorak reclaim run`, on-demand LaunchAgent `app.seorak.actions`) | The only code that removes files or stops a process. Acts within seconds of the developer's click, after re-running every check | Runs inside the daemon; acts without the developer's request or standing rule; touches a live session; runs as root |
| Seorak's primary UI, Footprint section ([ADR 003](./003-one-primary-ui-over-a-modular-data-plane.md)) | Shows the footprint and the List view, sends the developer's click to the loopback plane | Removes or stops anything itself; offers a working button on a plane that cannot act (hosted, self-hosted) |

The daemon's import graph must not reach the runner's action module. A
boundary check fails the build if it does, in the plain forms the check's
header names (decision 11).

### 2. The resource model

A **resource** is one thing on the machine that agent work made and that takes
disk, memory, a port, or a process slot. Kinds are a closed list:

| Kind | Example | Layer (decision 9) |
|---|---|---|
| `worktree` | `<repo>/.claude/worktrees/<name>`, a Codex or Cursor worktree | surface |
| `agent_data` | Claude Code transcripts for a project, Antigravity brain folders, Codex rollouts | surface (project) or machine |
| `dependencies` | `node_modules`, `.venv`, `.pnpm-store` inside a repo | sediment |
| `build_output` | `dist`, `.next`, `target`, `test-results`, `coverage` | sediment |
| `temp_dir` | a top-level `$TMPDIR` entry, a `pytest-of-<user>` folder | water |
| `cache` | the pnpm store, `~/.cache/uv`, `~/.cargo/registry`, Xcode DerivedData | machine |
| `process` | a dev server, a headless Chrome, a stdio MCP server | not a layer: drawn as load |
| `port` | a listening TCP port held by a process | not a layer |
| `mcp_server` | a stdio MCP server process and the session it serves | not a layer |

`source` (a repository's tracked files and its `.git`) is measured as the
project's bedrock layer but is never a resource: nothing can classify it reclaimable.

Each resource row records:

- `resourceId`: local id, `rsc_` plus 32 hex, stable for the same kind and
  location. Minted again as an opaque external ref at the API boundary, like
  `ses_` and `prj_`.
- `kind`, `tool` (the tool family that makes it: `claude-code`, `codex`,
  `cursor`, `antigravity`, `gemini-cli`, `opencode`, `pnpm`, `npm`, `cargo`,
  `uv`, `xcode`, `playwright`, `chrome`, `test-harness`, `unknown`; an open
  union like `AgentId`), and `scope` (`project` with a `repoId`, or `machine`).
- `location`: the absolute path, or pid plus process start time, or port plus
  pid. **Local only.** It never enters an event, Compact Sync, the hosted
  worker, or any integration read ([ADR 010](./010-independent-performance-and-verification-layer.md)
  decision 1). Reads carry a `label` instead (decision 7).
- `owner`: `{ sessionId | null, agent | null, attribution }` (decision 3).
- `bytes`: `{ apparent, private, measuredAt, basis }`. `private` is what
  removing the item would free. The darwin adapter takes the smaller of the
  APFS private-size attribute and a physical-extent check, because hard links
  inflate the first (cargo `target`). A lone worktree whose main checkout stays
  frees almost nothing, and the number says so. Where private bytes cannot be
  measured, `private` is null and the read says the size is unmeasured. A
  folder on another volume is not entered, and a listing shorter than the
  count its volume reports makes the folder unreadable; either leaves the
  item's size unknown. Reclaimable totals sum `private` only and never
  substitute `apparent`.
- `firstSeenAt`, `bornAt` (filesystem birth time where the OS gives one),
  `lastActivityAt` (newest sampled modification), `goneAt`.
- `classification`: `{ state, reasons[], checkedAt, fingerprint }` (decision 4).

### 3. Ownership follows the session that made it

**Attribution** says how Seorak knows the owner, strongest first. A read always
carries it, so a guess never looks like a fact.

| Attribution | Evidence |
|---|---|
| `recorded` | The session started with this path as its working directory (a worktree), or the agent's own files name it (Claude Code's per-project transcript folder, an Antigravity workspace URI, a Codex rollout). |
| `declared` | A harness said so through open local ingest ([ADR 010](./010-independent-performance-and-verification-layer.md) decision 2). Optional, for the developer's own harnesses. Not built yet: `seorak emit` has no event for it, so no item is `declared` today. |
| `lineage` | A process in the session's tree had its working directory inside it, or held a file in it open, when the observer sampled. |
| `correlated` | Born while exactly one heavy command of a known descriptor ran in one project (for example `node:vitest` in one repository). Names the project and the command; names a session only if that command was joined to one. |
| `pattern` | A rule in the catalog names the tool from the path alone (a prefix, a vendor folder). No session. |
| `none` | Nothing ties it to a project or session. |

**Owner state** comes from what Seorak already records per adapter:

- `live`: the session has an event inside the idle threshold, or its host
  process (pid plus start time, `local_session_pid`) is alive.
- `ended`: a `session.end` or an inferred end ([ADR 010](./010-independent-performance-and-verification-layer.md)
  decision 2), and the host process is gone.
- `archived`: the adapter has evidence the developer archived or deleted the
  session in its host app. Adapters without such evidence never report it.
- `unknown`: no owning session.

**The lifecycle rule.** A resource whose owner is `live` is never offered.
Knowing the owner is what lets Seorak offer an item early; not knowing it
means waiting until the item has gone quiet:

- **Owned** (`recorded`, `declared`, `lineage`): a candidate once the owner
  has been `ended` or `archived` for the kind's grace period. 1 hour for
  `temp_dir`, `build_output`, and `process`; 24 hours for `worktree`,
  `dependencies`, and `agent_data`, because an ended Claude Code or Codex
  session can be resumed in the same directory.
- **Not owned** (`correlated`, `pattern`, `none`): a candidate once nothing
  inside it has changed for the kind's quiet window. 2 days for `temp_dir` (the
  audit's rule), 1 day for `build_output`, 3 days for `worktree` and
  `dependencies`, 7 days for `agent_data`. Quiet is measured on the newest
  sampled content, not the top-level modification time, because the audit
  found old temp folders with files written that day.

A candidate is not a removal. The classifier decides what each candidate is.

An owned item whose owner's end time is not on record is unverified, however
quiet it is: the grace period cannot be counted without it.

### 4. The classifier

Three states. A resource is in exactly one.

- **`safe`**: removing it loses nothing, because it regenerates from something
  that is still present. Every `safe` carries the one reason that proves it:

  | Safe reason | Proof required |
  |---|---|
  | `restores_from_lockfile` | `dependencies` inside a repo whose lockfile or manifest is tracked and present (a venv with `uv.lock` or `pyproject.toml`; `node_modules` with a lockfile) |
  | `rebuilds_from_source` | `build_output` that git ignores (`git check-ignore`) and holds no tracked file |
  | `refetches_from_registry` | `cache` that its tool rebuilds on demand, named by a catalog rule, with no process using it |
  | `superseded_version` | an old tool or app version that the active symlink or manifest no longer points at (an old Claude Code binary, an Electron `app-<ver>` older than the newest by version order, an extension listed as obsolete) |
  | `unreferenced_temp` | `temp_dir` past its lifecycle rule, not a socket, with no process inside it and no file open in it |
  | `recreatable_worktree` | `worktree` that is clean (no uncommitted or untracked files), whose HEAD is merged into the default branch **and** on a remote, with no process inside. Only a linked worktree of a registered repository, with a readable HEAD, qualifies: a standalone clone's other branches and stashes are never checked. Removed with `git worktree remove`; its branch is kept. |

- **`needs_review`**: removing it could lose something, or Seorak could not
  prove otherwise. It carries every reason that applies:

  | Reason | Meaning |
  |---|---|
  | `unmerged` | HEAD or its branch has commits not in the default branch (a clean, pushed, unmerged worktree lands here) |
  | `unpushed` | It has commits on no remote |
  | `dirty` | Uncommitted changes or untracked, unignored files |
  | `in_use` | Its owner is `live`, or a live process has its working directory, executable, or an open file inside it (uvx MCP servers run from the uv cache), or the app that owns a cache is running |
  | `holds_credentials` | It contains a file whose **name** matches the credential catalog (`.env*`, `*.pem`, `*.p8`, `*.p12`, `id_*`, `auth.json`, `credentials*`, `client_secret*.json`, `*.tfstate`, `.vault-token`, `kubeconfig`, keychains, GPG files, token and key files), in any case and with the nine characters whose full case fold is ASCII spelled out (`ß` and `ẞ` as `ss`, `ﬀ` ff, `ﬁ` fi, `ﬂ` fl, `ﬃ` ffi, `ﬄ` ffl, `ﬅ` and `ﬆ` st), as a volume that ignores case takes them. Contents are never read, and those files are never moved (decision 8a). Dependencies are exempt: packages and virtual environments ship fixture keys and certifi's `cacert.pem`, and their contents restore from the lockfile. |
  | `only_copy` | No remote and no other copy: transcripts, backup folders with uncommitted changes, sandboxes with commits found nowhere else, a repository with no remote |
  | `broken` | Its state cannot be computed, for example a worktree whose `.git` points into a deleted repository; treated as a possible only copy |
  | `not_reproducible` | Dependencies with no lockfile or manifest to restore them from |
  | `stale_lock` | It holds a git lock file older than a day with no git process running. Reported so the developer can clear it. Apart from `clear_lock`, reclaim never edits `.git`; `clear_lock` removes only the row's own stale lock files (a linked worktree's `index.lock` and `HEAD.lock` in its own admin folder, and its repository's shared `config.lock`, `packed-refs.lock` and `shallow.lock`) while no git process runs. |
  | `synced` | Inside an iCloud-synced folder: removal propagates to every device and a dataless file frees nothing. Dataless files are never opened. |
  | `owner_unknown` | Attribution `none`, or a live database written by a process Seorak cannot name, and no catalog rule says it regenerates |
  | `recently_active` | Changed inside the lifecycle rule's window |
  | `unverified` | A check could not run (timeout, permission, unmeasured size). Seorak fails closed. |

- **`protected`**: shown, never offered, whatever the developer selects. A
  protected row still says why, so the List view can show it honestly:

  | Reason | Meaning |
  |---|---|
  | `source` | Tracked files and `.git` of any checkout, and the main checkout of every registered repository (`clear_lock` excepted: it removes a stale lock file and nothing else) |
  | `seorak_store` | Seorak's own `~/.seorak` |
  | `credential_home` | `~/.ssh`, keychains, and the credential catalog's home-level paths |
  | `app_managed` | Data its app manages itself (Antigravity conversations and brain folders, Cursor `state.vscdb`, an agent's `memory/` folder): remove it in the app |
  | `needs_root` | Root-owned or OS-protected; Seorak never uses `sudo` |
  | `outside_roots` | Outside every adapter's declared roots, a mount point, or on another volume |
  | `keep_list` | On the developer's keep list |

The keep list is `keep.json` in the Seorak folder, `{"version":1,"paths":[...]}`,
and only the developer writes it: each absolute path keeps itself, everything
under it, and any row that holds it. A missing file keeps nothing; a file that
cannot be read or parsed, or that holds anything but absolute paths, keeps every
row from `safe` (`unverified`), because Seorak cannot tell what it was asked to
keep.

Paths compare in one of three ways. Where a match protects, keeps, sets aside,
or holds a row back (protection, the keep list, a group member set aside or in
use, a process inside a row, a git process that may hold a lock, and the privacy
guard), paths compare after NFC normalization and case folding (upper case, then
lower case, then a sharp s as ss), on every platform and volume, because
matching more only leaves more alone. Where two spellings
are taken for one place (a row's real path and the path it was found at, a real
path and its root's, a launcher's folder and a version's), they compare exactly,
unless a probe finds that every volume involved ignores case, and then only
ASCII case is ignored. Catalog and temp patterns match names exactly as the
volume stores them.

A row is `safe` only on a complete walk less than an hour old whose item still
has the top-level modification time, inode and device that walk saw; an older
or changed walk makes it `unverified` and due for another walk.

`safe` needs positive evidence for its one reason and no `needs_review` reason.
Any missing check makes the resource `needs_review` with `unverified`, never
`safe`. Every git call the scanner makes runs with `GIT_OPTIONAL_LOCKS=0`, and
it never runs `git worktree prune` (pruning while a session's worktree folder
is missing drops metadata that session still uses).

**Clone groups.** Items that share blocks (APFS clones, hard links) are sized
and classified as a group: removing one member frees about nothing, and the row
says so instead of promising the apparent size. Not built yet: no scan puts a row
into a group. The size of a row already leaves out blocks that other items share.

**Group rows.** A temp folder can hold a hundred thousand top-level entries,
so they are not a row each. An entry whose name a catalog pattern matches is a
member of that pattern's group row, one per temp root, and an entry no pattern
matches is a member of one more row per root, "other temp entries". That row is
always `needs_review` with `owner_unknown` and offers no fix and no prevent; it
exists so the water layer's floor and unmeasured count cover the whole temp
folder. A group row says how many members it holds and how many are measured,
and its size is the floor over the measured ones. Its fingerprint is a hash of
the rule, the pattern, the temp root, the state, and the reasons. Members and
bytes stay out of it: a fingerprint over the member set would change with every
birth and void every approval.

A matched group row is classified from its members. It says how many were
eligible when the row was last checked (measured whole, nothing unreadable or
dataless and no checkout, credential name, socket or other special file
inside, no more entries than one removal visits, its own folder and every
folder inside this user's and writable by no one else, born and last changed,
by modification or status change time, longer ago than the temp quiet window,
no process inside, no owner the runner's owner check finds live or cannot rule
out, not kept, under a temp root the runner may act in) and the bytes those
hold. It is
`safe` with `unreferenced_temp` when at least one is and `needs_review`
otherwise, and every reclaimable total counts the eligible bytes, never the
group's size. Both values are null when they could not be established, and the
row is then `needs_review` with `unverified`. The runner checks each member
again before it acts.

The **fingerprint** is a hash of what the decision rested on: kind, real path,
device and inode, private bytes rounded to a bucket, newest modification, and
for a worktree its HEAD, upstream, and status digest. A changed fingerprint
voids any approval given for the old one. The fingerprint a plane serves is
keyed with the machine salt, like the refs, so a reader cannot test a guessed
path against it, and an action request quotes that served form.

The **rule catalog** is data, not code: each rule names a tool, a kind, a path
pattern under that tool's root, the safe reason it may grant, and its
preconditions. It is seeded from the owner's audit: its SAFE tier becomes the
first rules (see "Seed catalog" below), and its ASK tier becomes the fixtures
that must classify `needs_review` with the stated reason.

### 5. Adapters keep the model general

Two kinds of adapter, both behind interfaces in the collector:

- **Tool adapters** declare roots, kinds, catalog rules, owner evidence, and
  (optionally) the tool's own prune command. One each for Claude Code, Codex,
  Cursor, Antigravity, Gemini CLI, OpenCode, pnpm, npm, cargo, uv, Xcode,
  Playwright, Chrome, and a generic `test-harness` adapter that learns
  `$TMPDIR` prefixes from leak findings (decision 10).
- **Platform adapters** answer a fixed set of questions: private bytes of a
  path, which processes have a working directory or open file under a path,
  listening ports by pid, memory available and memory pressure, swap, volume
  free space, birth time, and whether a path is indexed by the desktop search
  service. `darwin` uses APFS private size, `lsof`, `launchctl`, `vm_stat`,
  `sysctl kern.memorystatus_vm_pressure_level`, `vm.swapusage`, and `mdutil`;
  `linux` uses `/proc`, PSI, and `du`. A question the platform cannot answer
  returns null, and the classifier treats null as `unverified`.

The general model never names APFS, `lsof`, or `launchctl`; only the darwin
adapter does.

### 6. The capacity check

Before an agent or an orchestrator fans out, it asks one question: how many
more sessions fit now. Memory, swap, and CPU decide first; disk second.

`capacity_check` (MCP), `GET /api/v1/capacity`, and `seorak capacity` return:

```ts
interface CapacityReading {
  verdict: "go" | "go_reduced" | "wait" | "unknown";
  requested: number;              // sessions asked about, 1..32, default 1
  allowedNow: number | null;      // null when unknown
  binding: "memory" | "swap" | "cpu" | "disk" | null; // first limit hit, in that order
  reasons: CapacityReason[];      // closed enum, below
  memory: { totalBytes: number; availableBytes: number | null;
            compressedBytes: number | null;
            pressure: "normal" | "warn" | "critical" | null };
  swap:   { usedBytes: number | null; totalBytes: number | null;
            growthBytesPerMinute: number | null };  // over the last 10 minutes
  cpu:    { load1m: number | null; logicalCores: number;
            saturatedSecondsLast15m: number | null };
  disk:   { volumeFreeBytes: number | null; volumeTotalBytes: number | null;
            reclaimableSafeBytes: number | null };  // what approving `safe` items would free
  sessions: { live: number; idle: number;           // idle: live but quiet >= 2 h
              mcpServers: number;                   // stdio MCP server processes
              perSessionMemoryBytes: number | null; // median measured tree RSS, null until measured
              idleHeldMemoryBytes: number | null }; // what closing idle sessions would free
  observedAt: string | null;
  stale: boolean;                 // newest sample older than two observer intervals
}
type CapacityReason =
  | "memory_pressure_warn" | "memory_pressure_critical" | "memory_below_reserve"
  | "swap_growing" | "swap_high" | "load_past_cores" | "sustained_saturation"
  | "disk_below_floor" | "idle_sessions_holding_memory"
  | "mcp_servers_per_session" | "unobserved";
```

Rules, evaluated in order, each with a setting and the default shown:

1. Stale or unobserved readings give `unknown`, never `go`.
2. Memory: `pressure` critical, or available memory below the reserve
   (max of 4 GiB and 10% of RAM) gives `wait`. Otherwise
   `fitByMemory = floor((available - reserve) / perSessionMemoryBytes)`.
3. Swap: growth past 256 MiB a minute, or use past half of swap total, gives
   `wait`.
4. CPU: more than half of the last 15 minutes past one full set of cores gives
   `wait`; load past 0.8x cores caps `allowedNow` at 1.
5. Disk: volume free below max(20 GiB, 5%) gives `wait`.
6. `allowedNow = min(requested, fitByMemory, cpu cap)`; `go` when it equals
   `requested`, `go_reduced` when between, `wait` when 0.

The reading is advice. Seorak blocks nothing ([ADR 008](./008-seorak-observes-and-does-not-control-agents.md));
the caller decides. Two reasons name the step that frees the most without
taking it: `idle_sessions_holding_memory` (close idle sessions in their host
app) and `mcp_servers_per_session` (stdio MCP servers configured in user scope
start once per open session; moving them to project scope stops the copies).

`preflight` keeps its shape and its hosted parity. Capacity is a separate,
local-only read because a fresh memory and swap reading exists only on the
machine; a hosted answer from hourly rollups would be stale exactly when it
matters.

### 7. MCP tools and HTTP reads

All served by the collector's loopback plane only (`127.0.0.1`, `/mcp/private`
and `/api/v1`). The hosted worker does not list them, and the projection parity
gate records them as local-only reads, because their data never leaves the
machine. Every tool is read-only (`readOnlyHint: true`), uses opaque refs, and
is bounded like the existing catalog. Seorak's MCP is one HTTP endpoint on the
one daemon, so these tools add no per-session process.

| Tool / route | Scope | Input | Returns |
|---|---|---|---|
| `capacity_check`, `GET /api/v1/capacity` | `resources:read` | `{ sessions?: 1..32 }` | `CapacityReading` |
| `machine_footprint`, `GET /api/v1/footprint` | `footprint:read` | `{ projectRef? }` | `FootprintReading` (decision 9) |
| `list_resources`, `GET /api/v1/resources` | `resources:read` | `{ projectRef?, kinds?, states?, sessionRef?, cursor?, limit? <= 100 }` | rows below, opaque cursor |
| `session_footprint`, `GET /api/v1/sessions/:sessionRef/footprint` | `resources:read` | `{ sessionRef }` | what one session made and how each item classifies now |
| `leak_report`, `GET /api/v1/leaks` | `resources:read` | `{ rangeDays: 7 \| 30 }` | leak findings (decision 10) |

A resource row:

```ts
interface ResourceRow {
  resourceRef: string;            // rsc_ + 32 hex, opaque
  kind: ResourceKind; tool: string; scope: "project" | "machine";
  projectRef: string | null; project: string | null;   // display label, never a path
  layer: "sediment" | "surface" | "water" | "machine" | null;
  label: string;                  // repo-relative ("node_modules", ".claude/worktrees/x"),
                                  // tool-relative ("pnpm store"), or a temp prefix ("seorak-compact-sync-*")
  owner: { sessionRef: string | null; agent: string | null;
           attribution: Attribution; state: "live" | "ended" | "archived" | "unknown" };
  bytes: { private: number | null; apparent: number | null; measuredAt: string | null };
  state: "safe" | "needs_review" | "protected";
  reasons: ResourceReason[];       // safe reason, or every needs_review reason
  fingerprint: string;             // what an action request must quote
  lastActivityAt: string | null;
  fix: "clean" | "trash" | "remove_worktree" | "stop" | "clear_lock" | null;  // null: nothing Seorak may do
  fixVia: "tool_prune" | null;    // a clean the tool's own prune carries out (A2); null otherwise
  prevent: "auto" | "fix_at_source" | "disable_supervisor" | "config_change" | null;
  pending: { requestRef: string; queuedAt: string } | null;
  lastOutcome: ResourceLastOutcome | null;   // how its last fix request ended, from the last day's audit; null: none recorded there
  group: { members: number; measuredMembers: number; eligible: number | null; eligibleBytes: number | null } | null;  // a temp group (decision 4); null otherwise
}

interface ResourceLastOutcome {   // how the last fix request for a row ended, from the recent audit
  at: string;                     // when the run recorded it
  outcome: ResourceRequestOutcome;              // codes from the closed catalogs in packages/types,
  reason: ResourceRequestReason | null;         // paired with the runner's audit at compile time
  left: ResourceMemberSkipReason[];             // why items were left as they were, codes only, never counts
}
```

Agents use these to look before they leap (`capacity_check` before spawning),
to see what they leave behind (`session_footprint` before ending), and to find
leaks to fix (`leak_report`). No MCP tool approves or removes anything.
`seorak mcp setup` adds `resources:read` and `footprint:read` to the credential
it mints for agents. No integration scope can ask for an action: the action
request is a first-party write of the primary UI on the loopback plane
(decision 9).

### 8. One click fixes it, and one more click keeps it fixed

Finding a problem is not enough. Every row the developer sees has a button
that fixes it, and, where possible, a second button that stops it coming back.
Delete and stop power still never sits in the daemon or in the UI.

#### 8a. How a click becomes an action

1. The click (the List view in Seorak's primary UI, or `seorak reclaim` in a
   terminal) makes an **action request**. The UI sends it to the collector's
   loopback plane (`POST /actions`, decision 9); the terminal command queues
   it through the same validator without HTTP. Either validates it, writes it
   as one file into `~/.seorak/actions/inbox/`, and does nothing else.
2. A new file in that folder starts `app.seorak.actions`, an on-demand
   LaunchAgent (`WatchPaths`, no `KeepAlive`; a systemd path unit on linux).
   It runs `seorak reclaim run`, which re-runs every check below, acts, writes
   the audit, and exits.
3. The next footprint read shows the layer drained. Target: under 30 seconds
   from click to drained for a `safe` item.

The runner is the only code that removes files or signals a process, and it
acts only on a request the developer made. A crash-looping daemon cannot
remove or stop anything.

**Fix actions**, a closed list:

| Action | Offered on | What the runner does |
|---|---|---|
| `clean` | `safe` files | Removes them, since they regenerate, or, when the catalog entry declares one, runs the tool's own prune: uv's, pinned to exactly that folder (`uv cache prune --cache-dir <folder>`). It runs a self-contained binary at a declared place, never one found through PATH, and only when the binary, every link on the way to it and every folder holding either are owned by root or the developer and writable by no one else (a sticky folder, as `/tmp` is, counts as held); the mode bits are read, an ACL is not. pnpm's store is not built: `pnpm store prune` also deletes in pnpm's own cache folder, which no pin of the row reaches. A prune is never a drain; the new size shows at the next measure, within a day |
| `trash` | `needs_review` files | Moves them to the platform Trash (the user's Trash on darwin, the XDG trash on linux), as the audit did, so emptying it stays the developer's separate decision. Files whose names match the credential catalog stay where they are; everything else goes. A folder that holds a protected path is not protected itself: trash moves the rest of it and leaves the protected part, such as an agent's `memory/`, in place. |
| `remove_worktree` | worktrees | `git worktree remove` without `--force`; the branch is kept |
| `stop` | processes, ports, and MCP servers whose work is over (below) | `SIGTERM`, then `SIGKILL` after 10 seconds if the same process is still running |
| `clear_lock` | a stale git lock | Removes the lock file once no git process runs in that repository |

**Which processes can be stopped.** Only processes tied to work that is over:

- running as the developer's own user, and matched by an adapter (a dev
  server, a test runner, headless Chrome, an MCP server, a language server).
  The developer's own apps, editors, terminals, shells, and the main browser
  are never offered;
- not the host process of a `live` session and not in a live session's tree;
- either in the tree of a session that has `ended` or been `archived`, or
  reparented to launchd with no live session ancestor and under 1% of a core
  for an hour;
- not restarted by a supervisor. If a LaunchAgent or another supervisor would
  start it again, `stop` is not offered; the row names what restarts it and
  offers `disable_supervisor` (8b) instead.

Right before each signal the runner checks the pid and its start time again,
so a reused pid is never signalled. Live sessions are never stopped
([ADR 008](./008-seorak-observes-and-does-not-control-agents.md)): an idle
session holding memory shows as "close it in <host app>", and Seorak does not
close it.

**A click is the approval.** It names exact items (`resourceRef`,
`fingerprint`, and every acknowledged reason), is used once, and lapses after
10 minutes if the runner has not taken it. A `safe` item is one click. A
`needs_review` item opens a confirm dialog that lists each reason, and every
reason must be ticked.

**Only the developer grants approval.** Seorak offers two ways to approve: a
click in the primary UI on the loopback plane, and the terminal commands,
which need an interactive terminal and refuse to run inside a known agent
session (the session markers Seorak's hooks already read). No integration
credential and no MCP tool can queue an action. An agent can run
`seorak reclaim plan` and show the developer what it found; Seorak offers it
no tool, scope, or command that turns that into an action. Seorak is not a
sandbox: an agent with a shell can remove files without Seorak, and a process
running as the developer can imitate the browser and reach the loopback click
route (`POST /actions`). What Seorak guarantees is that every request, however
it arrives, passes every check in 8c.

#### 8b. Prevent: plug it for the future

Each row and each leak finding also offers the strongest prevention that
applies:

| Prevent | When | What happens |
|---|---|---|
| `auto` | the item is `safe` under a catalog rule | A standing rule from then on: items of that rule (scoped to its tool, pattern, and project) are cleaned automatically once their owner session ends and the grace period passes. The runner checks at each session end and once a day. The List view lists every rule; one click withdraws it. Never covers `needs_review` items or `stop`. |
| `fix_at_source` | a leak finding traced to a repository and a command (decision 10) | Seorak writes a fix brief (the pattern, the repository, the command, the files that create it, found by searching the repository for the prefix, and the known fix: remove what each test made when it finishes) and starts a fix session through a launcher adapter, in a fresh worktree of that repository. The session opens a draft pull request. The finding shows "fix pending" with the link, then "fixed" once surviving births stop. Nothing merges without the developer. |
| `disable_supervisor` | a process keeps coming back | Shows the LaunchAgent (or other supervisor) that restarts it, and on click boots it out and disables it. Always `needs_review`; re-enabling is one click. |
| `config_change` | stdio MCP servers in user scope start once per open session; Spotlight indexes `node_modules` | Shows the exact change and what it saves. A change to an agent's config file is applied only when no open session is writing that file (the audit saw 30+ sessions writing `~/.claude.json` at once); until then it waits and says so. A change that needs an administrator (the search privacy list) is shown for the developer to make. |

A row or a leak finding is offered a fix or a Prevent only once the runner
builds it (for a Prevent, once the plane accepts it too); until then the
field is null, and the row keeps its state and reasons. A row whose stored
owner is `live` is offered no fix at all, as the lifecycle rule says: the
runner refuses every request on such a row, reading the same stored owner,
so the offer comes back once the owners pass sees the session end, any grace
period passes where it applies, and the row is classified again. The table above is
the target, `auto` included: a `safe` row under a catalog rule offers it once
standing rules are built.

The first launcher adapter is Claude Code's CLI, started headless in the
fix worktree under the developer's own permission settings. Seorak starts a
fix session only on the developer's click, hands it the brief, and never
steers it afterwards; controlling running sessions stays out of scope
([ADR 008](./008-seorak-observes-and-does-not-control-agents.md)).

#### 8c. Checks the runner re-runs before every action

Any failure skips that item, records why, and moves on; an unexpected error
stops the run. An action on a group row covers exactly the members that pass
every check below at run time, each re-verified on its own (the same inode,
past its lifecycle window measured from now, no process inside it, files with
credential names left in place), and its result says how many were removed and
how many were skipped, and why.

1. `SEORAK_ACTIONS=0` is not set, no other run holds the lock, and the process
   is not the collector daemon (checked by environment and by parent launchd
   label).
2. The request is unexpired and unused, and its fingerprint equals the
   fingerprint computed now.
3. The classifier, run now, gives the same state, and every current reason is
   acknowledged. A new reason voids the request; the row comes back with it.
4. The owner is not `live`: no event inside the idle threshold, and the host
   pid with its start time is not running. The stored owner is checked before
   the classifier's comparisons in items 2 and 3, so a row whose owner runs
   says so whatever else changed since the click. The host facts each item's
   owner check reads are read again before an item once they are a default
   wall bound (60 s) old, so a raised run never judges an owner from facts
   staler than a default run does.
5. Not in use (files): one open-files snapshot per run (not a recursive
   `lsof +D` per path) shows no process with its working directory,
   executable, or an open file under the path, and the app that owns a cache
   is not running. If the platform adapter times out, skip.
6. Path guard (files): the real path equals the recorded path, sits inside the
   adapter's declared root, is not a symlink, is on the recorded device, is not
   a mount point, and is not `protected`. Removal never follows symlinks.
7. Kind rules: `dependencies` and `build_output` must be ignored by git and
   hold no tracked file; a `temp_dir` must be a top-level entry of the temp
   root; `stop` follows the process rules in 8a. Commands run with argument
   arrays, never a shell string, and never with `sudo`.
8. Bounds: at most 500 items and 200,000,000,000 bytes (186.3 GB as the app
   shows sizes) per run, and no item started after its first 60 s, which any
   caller may tighten. Only `seorak reclaim run --max`, from a
   terminal a person is at (stdin and stdout both terminals), raises them,
   each to at most ten times its default (5,000 items, 2 TB, 600 s); a click,
   a queued request, and the LaunchAgent never do. A bound that is not a
   finite number of at least 0, a raise where no person is at a terminal, or
   one past that ceiling refuses the run before it reads or takes anything;
   no bound is clamped. Each bound is read once, from an object naming only
   items, bytes, and wallMs, and the item bound must be a whole number;
   anything else refuses the run the same way. A raised wall bound lengthens
   the run's whole budget with it, so each write still starts only with its
   own bounds left.
9. Audit: an append-only `~/.seorak/actions/audit.jsonl` line before and after
   each item, with the request, action, kind, location, private bytes, and
   outcome, and one line naming a raised run's bounds before anything else it
   writes. Locations stay local, like every other path. At a run's start,
   once it holds the lock and before its first line, an audit of 4 MiB or
   more is renamed aside to `audit-<UTC stamp>.jsonl` beside it, never
   replacing a file, so one run's lines stay in one file; nothing is
   truncated or deleted, every rotated file is kept, and a rotation that fails
   stops nothing. An audit group or others may write is not rotated, since no
   reader takes such a file: the run tightens it to 0600, and a later run
   rotates it. Beside it, `~/.seorak/actions/remainders.jsonl` names each
   item set aside for removal until it is gone, so a run cut short still
   reports what it left. An entry outside the folders a run sets aside in
   leaves it once the entry, or its folder, is gone, and the audit names it
   first, across as many lines as keep each one a line every reader takes. A dry run
   (`--dry-run`) makes every check above and stops at each point a run would
   write: it takes no request from the inbox, holds no lock, writes no line,
   journal entry, or folder, rewrites no remainder record, rotates no audit,
   and closes out no abandoned request, and each request says what it would act on, counted
   against the bounds. It does not check that the audit can be written, since
   that check may create the file. It refuses a state directory that is not
   there, as a run does, and reports a request a live run has taken as in
   flight, not abandoned.

#### 8d. The terminal

```text
seorak reclaim [plan]  [--project <label>] [--kind <kind>] [--json]   show what can be fixed; takes and removes nothing
seorak reclaim clean|trash|remove-worktree|clear-lock <rsc_...> [--ack <reason>,...]   the same as a click
seorak reclaim run [--dry-run] [--max items=N,bytes=SIZE,time=DURATION]   what the on-demand LaunchAgent runs
seorak reclaim doctor [--json]                                     each folder the runner sets aside in, and the Trash: what can stop it (a flag or ACL, a mode that keeps you out, not a folder); changes nothing
seorak reclaim log [--json]                                        audit history

# Planned (not yet implemented in packages/collector/src/reclaim-cli.ts):
# seorak reclaim prevent <rsc_...|leak_...> auto|fix|disable-supervisor|config
# seorak reclaim rules [list | withdraw <rule-id>]
# seorak reclaim restore <entry>
```

### 9. Where the developer sees it and clicks: Seorak's primary UI

The footprint, the List view, and every fix and Prevent button are one
Footprint section of Seorak's primary UI
([ADR 003](./003-one-primary-ui-over-a-modular-data-plane.md)), served by the
collector's loopback plane. No external shared web app reads or triggers it:
a shared site people sign into remotely can never act on one person's machine.
Nothing is drawn as islands under projects; the owner rejected that (amended 2026-12-06).

**Reads.** First-party routes of the plane in `seorakRoutes`, declared
local-only for the parity gate like the reads in decision 7. The hosted and
self-hosted planes leave them out of `/data-plane`, so the section shows as
unavailable there, with the line "Open Seorak on your Mac to see and fix
this", rather than as an empty footprint.

- `GET /footprint`, the summary at the top of the section (agents read the
  same shape through `machine_footprint`). Content-free: no paths, no item
  labels.

  ```ts
  interface FootprintReading {
    observedAt: string | null;
    volume: { totalBytes: number; freeBytes: number } | null;
    projects: Array<{
      projectRef: string; project: string;          // display label
      layers: Record<"bedrock" | "sediment" | "surface" | "water", LayerTotals>;
      sessions: { live: number; ended: number };
    }>;                                             // at most 64, largest first
    machine: { layers: Array<{ tool: string; kind: "cache" | "agent_data" | "temp_dir"; totals: LayerTotals }> };
    drained: Array<{ at: string; projectRef: string | null;   // null: machine-wide
                     layer: "sediment" | "surface" | "water" | "cache" | "agent_data" | "temp_dir";
                     bytesFreed: number }>;                   // last 24 h, from the reclaim audit
    capacity: Pick<CapacityReading, "verdict" | "binding" | "reasons"> | null;
  }
  interface LayerTotals {
    privateBytes: number | null;   // null: unmeasured, never 0
    safeBytes: number | null; needsReviewBytes: number | null;
    items: number;
    unmeasuredItems: number;       // left out of every total above
    approvedItems: number;
  }
  ```

  A total is a floor: it sums the items whose private size is measured, and
  `unmeasuredItems` says how many it leaves out, so a reader shows "at least"
  that size. A total is null only when its layer has items and none is
  measured.

  `bedrock` is source and `.git`, measured and never reclaimable. `sediment` is
  `dependencies` and `build_output`. `surface` is `worktree` and per-project
  `agent_data`. `water` is `temp_dir`. The machine group holds every `cache`,
  the `agent_data` no project owns, and the `temp_dir` no project owns. A layer drains when `drained` reports
  it; the view updates from that, not from guessing at a size change. A drain's `bytesFreed` counts only
  items removed whole, each at the smaller of what the removal counted and the
  ledger's private size for the item when the runner took the request. A size
  the ledger holds due for re-measuring gives no drain: a temp member's by the
  ledger's mark, a path or worktree row's by the scanner's own rule (never
  sized, flagged, sized at another top-level time or inode, a day old, or
  sized at a time after the clock). The
  figure is a floor, and a reader may show "at least" that
  size, only while the item's data has not been cloned elsewhere since the
  ledger measured it: such a clone keeps blocks that measure counted as
  private, so the drain can read as more than was freed.

- `GET /resources`, the List view (agents: `list_resources`): the rows in
  decision 7, each with the fix action and the prevent action it offers.
- `GET /leaks`, the leak findings beside the list (agents: `leak_report`),
  each with its Fix at Source button (decision 10).

**The click.** The List view puts a fix button (Clean Up, Move to Trash,
Stop, Remove Worktree) and a Prevent button on each row. `safe` items take
one press; a `needs_review` item opens a confirm dialog that lists every
reason, and each must be ticked. Each press is one `POST /actions` whose
body is a `ResourceActionRequest` (the action, the `resourceRef` or
`leakRef`, the fingerprint, and the acknowledged reasons). The collector
queues it for the runner (decision 8a) and answers with the request id; the
UI then reads the footprint until the layer drains. The UI removes nothing,
stops nothing, and runs nothing. The route is:

- served on the loopback binding only: the self-hosted binding and the
  hosted worker have no such route;
- behind the plane's positional gate: the `Host` must be a loopback name and
  a cross-origin `Origin` is refused;
- stricter than `PUT /settings`, because this write leads to removal: it
  requires `content-type: application/json`, an `Origin` equal to the plane's
  own, and an `x-seorak-csrf` header equal to the token this plane start
  minted, and it refuses anything else before reading the body;
- bounded like every plane write, and answering `ResourceActionQueued`.

Footprint data does not sync to the hosted worker. A later decision may add
content-free totals to a hosted reading; it would carry totals only, never
rows, labels, paths, or approvals.

### 10. Leak findings

A **leak** is a resource pattern that keeps being born and is never removed
after its maker finishes. Seorak groups `temp_dir` and other `correlated`
resources by tool, prefix (or path pattern), and project, and raises a finding
when, over the window:

- births exceed 50 a day or 500 MB a day, and
- at least 90% of items born more than an hour ago outlived the command or
  session they correlate with.

```ts
interface LeakFinding {
  leakRef: string;
  fingerprint: string;            // what a fix_at_source request must quote
  pattern: string;                // a temp prefix or a tool-relative pattern, never a path
  kind: ResourceKind; tool: string;
  tracedTo: { projectRef: string | null; project: string | null;
              command: string | null;           // MACHINE_COMMAND_DESCRIPTOR_PATTERN, e.g. "node:vitest"
              sessionRefs: string[];            // up to 5 joined sessions
              confidence: "joined" | "correlated" | "pattern" };
  bornPerDay: number; bytesPerDay: number | null; survivalRate: number;
  firstSeenAt: string; lastBornAt: string;
  status: "open" | "fix_pending" | "fixed"; // fixed: no surviving births for 3 days
  prevent: "fix_at_source" | null;          // an open finding, once fix_at_source is built (8b)
  fix: { pullRequestUrl: string | null; startedAt: string } | null;
}
```

A finding's `fingerprint` is a hash of its pattern, kind, tool, project,
command, and status, so a request made against an older reading of the
finding is void, like a row's. The fingerprint a plane serves for a finding is
keyed with the machine salt in the same way, and a `fix_at_source` request
quotes that served form.

Seorak itself never edits a repository. An open finding offers
`fix_at_source` (decision 8b) once the plane's Prevent path and the leak loop
are built: one click starts a fix session that changes the harness and opens
a draft pull request, and Seorak then shows whether births stopped. An agent
that already works in that repository can read `leak_report` and do the same
on its own.

### 11. Storage, cost, and failure isolation

- **A separate store.** The resource ledger and leak findings live in
  `~/.seorak/resources.sqlite`, not in `history.sqlite`. Everything in it can
  be rebuilt by rescanning. Action requests are not stored there: each is one
  file in `~/.seorak/actions/inbox/` (decision 8a), and standing rules live in
  the actions folder. If the store's schema version is unknown, the daemon
  moves the file aside and rebuilds; it never refuses to start over it. The
  audit log is plain append-only JSONL.
- **One history migration.** New scopes and audit operations widen the closed
  lists in `history.sqlite`, so it goes to schema v16. Before that lands, the
  lead takes a `VACUUM INTO` copy of the live database, and the upgrade test
  builds a fixture of every historical version from 1 to 15 and upgrades each
  (the 2026-12-06 crash came from one missing version).
- **Isolation.** The resource scanner runs in its own guarded loop. Any throw
  disables the scanner and records why; the daemon and its existing observers
  keep running.
- **Cost.** The scanner runs every 10 minutes (`SEORAK_RESOURCES_POLL_MS`,
  floor 2 minutes) with a 2-second wall budget a pass, resuming where it
  stopped. `$TMPDIR` is read one level deep; rows are measured on first sight
  and again only when the top-level modification time changes or once a day.
  Temp entries are group members, measured once and again only when their
  top-level modification or status change time changes, matched groups before the other
  entries and oldest first; a group's size is the floor over its measured
  members until the backlog clears. `SEORAK_RESOURCES=0` turns it off.
  A folder whose listing would take a measuring process past the entries it
  may list, or past the bytes it may hold (the directory entries it decodes
  and the walk it carries), is measured alone, in a process bounded the same
  way; a folder or a walk that needs more is not measured, so its item's size
  stays unknown rather than partial. One such listing can carry a pass past
  its 2-second budget.
- **Boundary check.** A new `npm run actions-boundary:check` fails if, in
  the plain forms its header names (a tripwire, not a proof: the forms it
  cannot see are named there by class, in a list that is not exhaustive),
  `daemon.ts`, `machine-daemon.ts`, the local projection worker, or anything
  they import reaches the runner's action module or sends a signal (a
  signal-0 liveness probe sends none) other than at a declared site, or if
  any collector module outside the runner calls a removal API on a path that
  the same function did not create exclusively earlier in its source
  (compared by expression text), spawns a command that is not a listed
  read-only tool named bare or by absolute path, or imports the runner's own
  removal, which no module may re-export or hold other than to call it.
  Today the one declared signal is the process-group kill of a tool
  `runCapture` spawned detached; the check holds its callers, and that only
  `runCapture` adds to the groups it kills, not which groups `runCapture`
  adds. Each allowance is declared, with what it owns, in
  `docs/reference/actions-boundary-acceptance.json`.
  It runs in the pre-push gate.

## Seed catalog (from the owner's 2026-12-05 audit)

The audit's SAFE tier becomes the first rules. Rules for agent and developer
tooling ship first; rules for unrelated apps (Unity, Docker, Ollama, Blender,
Final Cut Pro, Screen Studio) wait, and the monthly script keeps covering them
until then.

| Rule | Tool / kind | Root (pattern) | Safe reason | Preconditions | First |
|---|---|---|---|---|---|
| S1 | test harnesses / `temp_dir` | top-level entries of the user temp dir, on the prefix list the leak findings maintain | `unreferenced_temp` | lifecycle rule; not a socket; never `com.apple.*`, dot entries, or IPC sockets | yes |
| S2 | Chrome, headless Chrome / `cache` | Chrome and Chrome-headless caches, `scoped_dir*`, code-sign clone, Crashpad | `refetches_from_registry` | no Chrome (or no headless Chrome) process | yes |
| S3 | cargo / `build_output` | `target` beside a `Cargo.toml`, including inside worktrees | `rebuilds_from_source` | ignored by git; sized by the smaller private measure (hard links) | yes |
| S4 | Unity / `build_output` | Unity project `Library` | `rebuilds_from_source` | Unity not running | later |
| S5 | SwiftPM, Next.js, CocoaPods / `build_output` | `.build`, `.next`, `ios/Pods` | `rebuilds_from_source` | ignored by git | yes |
| S6 | cargo, uv, pnpm, Maven, NuGet / `cache` | `~/.cargo/registry/src`, uv caches, the pnpm store (only through `pnpm store prune`, and not built while that prune also deletes in pnpm's cache folder), `~/.m2`, NuGet caches | `refetches_from_registry` | no process running from the cache (uvx servers pin the uv cache) | yes |
| S7 | Docker Scout, Colima, Ollama, Unity Hub, Blender Cycles / `cache` | their download and template caches | `refetches_from_registry` | app not running | later |
| S8 | Cursor / `cache` | Chromium caches, `CachedData`, logs, compile cache, browser logs; extensions listed as obsolete | `refetches_from_registry`, `superseded_version` | Cursor not running | yes |
| S9 | Antigravity, Kiro, Codex / `cache` | app caches and logs, Codex `.tmp`, `cache`, log database, plugin staging | `refetches_from_registry` | the app not running | yes |
| S10 | Claude Code / `cache` | `versions/<ver>` the launcher no longer targets; per-project MCP logs older than a day | `superseded_version`, `refetches_from_registry` | logs: only files older than the window | yes |
| S11 | Electron updaters / `cache` | `<bundle-id>.ShipIt/update.*` | `superseded_version` | only after the app has restarted on the new version | yes |
| S12 | Final Cut Pro, Screen Studio / `cache` | GPU and render caches | `refetches_from_registry` | app not running | later |

The audit's ASK tier becomes fixtures that must classify as stated:

| Fixture (audit item) | Expected |
|---|---|
| clean worktree, HEAD on a remote but not merged (A21 exception) | `needs_review`: `unmerged` |
| lead worktree with 6 commits on no remote (A18 exception) | `needs_review`: `unmerged`, `unpushed` |
| backup folder with 179 uncommitted changes (A20) | `needs_review`: `dirty`, `only_copy` |
| Antigravity sandbox, no remote, dirty, unique commits (A30) | `needs_review`: `dirty`, `unpushed`, `only_copy` |
| Codex worktree whose `.git` points into a deleted repository (A25) | `needs_review`: `broken` |
| harness data folder with token and key files inside (A34) | `needs_review`: `holds_credentials`; apply leaves those files in place |
| transcripts of a repository that no longer exists (A32) | `needs_review`: `only_copy`; `memory/` is `protected`: `app_managed` |
| `node_modules` where another session works (A28) | `needs_review`: `in_use` |
| uv cache while uvx MCP servers run from it (Phase 3) | `needs_review`: `in_use` |
| venv with no lockfile or manifest (A9) | `needs_review`: `not_reproducible` |
| repository with a three-month-old `index.lock` (A23) | `needs_review`: `stale_lock`, `dirty`, `unpushed` |
| folder under iCloud-synced Documents (A50) | `needs_review`: `synced` |
| Antigravity conversation database and brain folders (A31) | `protected`: `app_managed` |
| root-owned framework (A10) | `protected`: `needs_root` |
| temp folder older than 2 days at the top with files written today (Lane D) | `needs_review`: `recently_active` |
| Electron `app-0.0.99` beside `app-0.0.424` | `app-0.0.99` is the older one by version order |

## Refused

- **Delete or stop power in the daemon**, and any `--force`, `git branch -D`,
  `sudo`, or shell-string command anywhere in the runner.
- **Stopping live work.** No live session, no process in a live session's
  tree, and none of the developer's own apps, editors, terminals, or browser is
  ever offered `stop` ([ADR 008](./008-seorak-observes-and-does-not-control-agents.md)).
- **Agents approving.** No MCP tool asks for an action, and the commands that
  grant approval refuse inside an agent session. An agent can show a developer
  its footprint; only the developer clicks.
- **Remote actions.** No hosted or self-hosted route, no synced request, and
  no action from another site's page.
- **External shared web apps.** No separate shared site reads anything from
  this decision or sends actions to one person's machine.
- **Merging fixes.** A fix session opens a draft pull request; the developer
  merges it or not.
- **Paths off the machine.** Locations stay local; reads carry labels.
- **Guessed sizes.** No reclaimable total uses apparent size for a clone, and
  an unmeasured size is null, not zero.
- **A vendor-specific cleaner.** Each vendor's folders are an adapter's roots
  under one model, not a separate feature.
- **Reading file contents** to classify. Credential detection is by file name
  only.

## Consequences

- `@seorak/types` gains `resources.ts`: kinds, states, reasons, attribution,
  `ResourceRow`, `FootprintReading`, `CapacityReading`, `LeakFinding`, and the
  local-only tool catalog. Wire shapes and closed enums only.
- `LOCAL_ONLY_INTEGRATION_SCOPES` holds `footprint:read` and `resources:read`:
  only the loopback plane issues them, the owner cell never does, and the local
  store goes to v16 for them. Both are machine-wide, like `limits:read`, so a
  credential restricted to projects or dates cannot hold them. No scope can
  queue an action.
- `seorakRoutes` gains `/footprint`, `/resources`, `/leaks`, and `/actions`,
  served on the loopback plane only, and the primary UI gains its Footprint
  section.
- One new LaunchAgent beside the collector: `app.seorak.actions`, started on
  demand by the inbox. The collector's own agent is unchanged.
- The parity gate gains a declared list of local-only reads with the reason.
- Copy says "reclaimable" and "needs your review", states sizes as private
  bytes, and never says "junk".
- ADR 009's "Control" refusal gains one sentence pointing here: the runner may
  stop a process the developer picked whose work is over, and nothing else may.

## Build order (after approval)

1. **Collector: ledger and classifier.** Types, `resources.sqlite`, the
   scanner, attribution, owner state, the classifier with the seed catalog, and
   the darwin and linux platform adapters, all tested on fixtures and temp
   directories.
2. **Reads, capacity, and actions.** The `/api/v1` routes and MCP tools,
   `capacity_check`, the v16 migration, the action inbox, the on-demand runner
   with its checks, `stop`, and the `auto` and `disable_supervisor` prevent
   actions. An auditor pass reads every runner and migration unit before it
   lands and tries to break it.
3. **Primary UI.** The Footprint section and its List view, on fixture data
   first;
   the live view waits for the reads to land.
4. **Leak loop.** Once ownership is recorded: `leak_report`, the
   `fix_at_source` launcher, and `config_change`.

## Falsifiers

- If a `safe` item ever proves to have held the only copy of something, the
  reason that admitted it is withdrawn from the catalog until a fixture covers
  the case.
- If `capacity_check` says `go` and swap grows past the threshold within 10
  minutes of the fan-out it allowed, the default thresholds are wrong.
- If the scanner costs more than 1% of one core averaged over a day on the
  owner's machine, its cadence or budget is wrong.
