# ADR 009: Seorak observes the whole machine beside its agent adapters

- **Status:** accepted, from the owner's brief after the 2026-11-14 incident.
- **Date:** 2026-11-24 (contracts drafted 2026-11-17)
- **Builds on:** [ADR 008](./008-seorak-observes-and-does-not-control-agents.md),
  which this does not reopen.

## Context

On 2026-11-14 an 18-core, 64 GB M5 Max ran several agent sessions across
checkouts. The 1-minute load average sat between about 60 and 117, meaning that
many threads were running or waiting on 18 cores, with about 30 GB of swap in
use. Most of the CPU went to processes started underneath the agents: Python
workers, test suites, headless Chrome, the editor's GPU process. Claude Code
hooks saw almost none of them, and killing a stray did not stick because its
host restarted it. A record that has only sessions cannot explain that night.

## Decided

1. **A local observer in the collector daemon.** It reads the machine once
   (chip, physical and logical cores, memory) and then every 15 seconds reads
   the 1-minute load, swap, and the process table: pid, parent pid, working
   directory, cumulative CPU time, resident memory, and the executable's name.
   If cores or memory cannot be read, it records nothing.
2. **Attribution by path.** A process belongs to a project when its working
   directory, or an ancestor's, is inside a repository Seorak knows. A process
   outside every repository counts as unattributed load.
3. **Join by time and pid.** Where an agent already has a log, its session is
   bound to its host process: Claude Code's SessionStart hook records the pid,
   and a Codex session binds to the process holding its rollout open, or to the
   one `codex` process in its repository. Descendants started during the
   session belong to it and stay with it if reparented. An agent with no log
   still counts, as unlogged load in the project where it runs.
4. **Units never mix.** Load is threads against one machine's logical cores,
   so "past one full set of cores" means load above 1x. CPU is core-seconds
   from CPU-time deltas between samples, a floor rather than an estimate.
   Memory is bytes. None of these fold into tokens, dollars, calls, or error
   rates, and one reading describes one machine.
5. **Two events and two reads.** `machine.load` is an hourly, latest-wins
   rollup per device, and `machine.command` is a latest-wins record of one heavy
   command. `OverviewSnapshot.machine` and a local read over any window answer:
   which projects and agents spent the machine, when it was past one full set
   of cores, and which commands were running then. Compact Sync carries an
   hourly summary inside existing records.
6. **One nudge.** `full_machine` fires when a heavy command starts while load is
   already at or past the user's multiple of the core count. It tells. It does
   not act.
7. **One fact for other products.** Private v1 session reads carry
   `startedIntoFullMachine`: true, false, or null when nothing was observed.

## Refused

- **Control.** Seorak never kills, stops, pauses, renices, throttles, or
  schedules a process, installs no blocking hook, and answers no prompt
  ([ADR 008](./008-seorak-observes-and-does-not-control-agents.md)). The
  reading is not a control panel. The one narrow exception is
  [ADR 011](./011-machine-footprint-ownership-and-approved-reclaim.md): the
  on-demand reclaim runner may stop a process the developer picked whose work
  is over, and nothing else may.
- **An inference special case.** A local inference server is a process like
  any other. No model router, no CUDA or Metal stack, no Ollama case.
- **Blended denominators.** No figure mixes load, core-seconds, or memory with
  token, cost, call, or error figures, or folds two machines' cores together.
- **Invented cross-tool totals.** Per-agent figures count only processes joined
  to a logged session. Unlogged work is never assigned a guessed agent.
- **Reading prompts or arguments.** argv is read in memory only to name the
  executable and, for an interpreter, a runner from a closed list (for example
  `python:pytest`). No argument, path, flag, environment value, or prompt is
  stored or emitted.
- **New hook cost.** PostToolUse stays a plain append. Only SessionStart does
  new work, and it runs no blocking step.
- **Ownership by a session-story product.** Salidium, or any product that tells
  a session's story, does not own machine state. It may read the one fact
  above.
- **A cloud control plane.** A second computer runs the same observer under its
  own device id. Seorak runs no fleet scheduler.

## Consequences

- Processes that start and exit between two samples are not counted. The first
  sample after start, or after a gap longer than four poll intervals, only sets
  a baseline. Working-directory lookups are capped at 48 processes per sample.
- `SEORAK_MACHINE=0` turns the observer off. `SEORAK_MACHINE_POLL_MS` sets the
  interval (default 15 s, floor 5 s).
- `@seorak/types` stays publish-safe: wire shapes, closed patterns, and catalog
  copy only.

## Integration contract round (2026-11-24)

### Decided

- **Per-computer readings.** `OverviewSnapshot.machine.machines[]` holds one
  entry per computer that sent `machine.load`, each with its own hardware, live
  sample, saturation summary, past-cores episodes carrying `cpuCores`, and an
  hourly load series capped at 31 days. The local overview projection and the
  worker serve the same shape and pass projection parity.
- **Continuous past-cores episodes.** Adjacent hourly saturation windows that
  meet across an hour boundary join into one continuous episode on that
  computer.
- **Per-installation compact hours.** Migration `0045` keys `compact_hour` by
  `(owner_id, installation_id, hour)` so a second computer syncing the same UTC
  hour never overwrites the first.
- **Observer-backed watch availability and 24-hour dedupe.** `full_machine`
  becomes `available` only once `machine.load` has been observed on the plane,
  independent of agent capabilities. Both the local observer and the worker
  dedupe `full_machine` nudges at most once per project and command per rolling
  24 hours, keeping the worker's check that the run is still live and started
  recently.
- **One stored reading an hour, and a heavy floor.** The collector stores one
  `machine.load` for a UTC hour, when that hour has ended. Local reads take the
  running hour from the state the observer saves every sample. A self-hosted
  worker gets an hour when it ends, so it shows no live load for most of the
  next one, and on a new worker `full_machine` becomes `available` only after
  the first hour has ended. Rows that earlier builds stored every two minutes
  stay, and the newest of an hour wins. Every heavy command past
  `MACHINE_HEAVY_FLOOR` (1 core, or 2 GiB resident with 0.25 cores) emits at
  most two `machine.command` snapshots (start and exit), so lowering worker
  nudge thresholds still evaluates the start snapshot and hosted sync receives
  every heavy-run summary without pids, paths, or argv.
- **Explicit adapter process-join table.** `MACHINE_PROCESS_JOIN` declares how
  each adapter binds sessions to processes; adapters without a join count as
  unlogged project load and never enter `machine.byAgent`.
- **Copy and span honesty.** Load is stated as threads running or waiting,
  core-time totals are disclosed as a sampled floor, and the machine panel's
  nudge list is scoped to the selected noon-to-noon day or night span.

### Refused

- **Cross-computer load totals.** Load averages and saturated seconds from two
  computers with different core counts are never summed or averaged.
- **Machine figures in Agents comparison.** Per-agent core-seconds stay out of
  the Agents comparison view because process joining is not uniform across all
  adapters.
- **Mid-run command heartbeats.** Periodic mid-run `machine.command` refreshes
  were dropped in favor of at most two snapshots per heavy run (start and exit).
