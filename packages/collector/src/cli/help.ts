import { DEFAULT_CONTROL_PLANE_URL } from "../device-login.ts";
import { DEFAULT_LOCAL_PLANE_PORT } from "../local-plane-defaults.ts";

export const HELP = `seorak: performance tracking for agentic development
  captures: Claude Code, Codex, Antigravity, Gemini CLI, Cursor, OpenCode, and open local ingest

start here:
  npx seorak setup                                 set up local capture without a global install

usage:
  seorak [--once] [--days 7|30|90] [--worker-url URL] [--json]
                                                   print a direct-SQLite summary and dashboard link
  seorak --version, -v                             print the collector version
  seorak open [--print] [--worker-url URL]         open the primary web dashboard (http://127.0.0.1:${DEFAULT_LOCAL_PLANE_PORT}/dashboard)
  seorak login [--control-plane URL] [--no-browser] pair this machine through OAuth
  seorak home [NAME-OR-ID]                         list or select a saved home
  seorak local [report] [--json]                   read complete on-machine statistics
  seorak local dashboard [--port 4317]             serve/open the dashboard from local history
  seorak local sessions                            list complete local session history (all pages)
  seorak local replay <session-id>                 replay one session from local history
  seorak local history-reach [--json]              print the earliest time stored in local history
  seorak local export --output /absolute/file.json export all local history
  seorak preflight [--cwd DIR] [--strict] [--json] check machine load, active sibling runs, and file collisions
  seorak capacity [--requested <1..32>] [--json]   check how many more agent sessions fit now (memory, swap, CPU, disk)
  seorak verify [--session ID] [--cwd DIR] [--diff-file PATH] [--strict] [--json]
                                                   derive Run Verification Receipt and check readyToFinish; without
                                                   --session, blocked while any active session in this checkout is
  seorak ask "<question>" [--days 1|7|30|90] [--all] [--cwd DIR] [--deterministic] [--json]
                                                   ask a grounded stat question over your local Seorak record: cost,
                                                   quota, sessions, projects, what a run with a landed commit costs, how
                                                   long agents waited for you, failed checks that passed again, and more
  seorak chat [--days 1|7|30|90] [--all] [--cwd DIR] [--deterministic]
                                                   interactive multi-turn grounded stat chat in your terminal
  seorak scoreboard [--days 7|30|90] [--all] [--cwd DIR] [--json]
                                                   per-agent yield, rescues, and observed verification gates
  seorak fleet [--cwd DIR] [--all] [--watch] [--interval SEC] [--json]
                                                   inspect active multi-agent sessions, wait times, trees, and collisions
  seorak emit (--stdin | --file PATH | --event JSON) [--cwd DIR] [--url URL] [--local] [--device-id ID] [--json]
                                                   validate and emit content-free events to loopback ingest or local store
  seorak mcp [setup] [--agent LIST] [--days N] [--scopes LIST] [--port PORT] [--url URL] [--rotate] [--env-var [NAME]] [--json]
                                                   provision scoped /mcp/private credential across coding agents
  seorak mcp status [--agent LIST] [--port PORT] [--url URL] [--json]
                                                   inspect per-agent MCP provisioning and credential health
  seorak mcp remove [--agent LIST] [--json]        strip seorak MCP config and revoke CLI-minted credential
  seorak mcp print [--agent LIST] [--port PORT] [--url URL] [--env-var [NAME]] [--json]
                                                   preview Streamable HTTP MCP config snippets without writing files
  seorak remote credential [--rotate]              mint the credential the plane's routable binding requires
  seorak recovery download --cell URL --output /absolute/dir
                                                   download the Seorak-operated copy during the recovery window
  seorak setup [--no-service] [--connect-accounts] [--poll-quotas] [--resources]
                                                   install hooks + background service (optionally connect profiles or enable Footprint scanner)
  seorak setup --worker-url URL [--ingest-key KEY] [--read-key KEY]
                                                   the same, plus an explicit worker connection
  seorak init [options]                            compatibility alias for setup
  seorak status [--worker-url URL] [--json]        ✓/✗ checklist
  seorak accounts [list|discover|connect-all|add|rename|remove|poll|refresh]
                                                   manage multi-account AI profiles, hooks, and local quota visibility
  seorak local [report|sessions|replay|history-reach|export|dashboard]
                                                   inspect, check reach, or export your complete local SQLite history
  seorak reclaim [plan] [--project LABEL|REF] [--kind KIND] [--json]
                                                   what can be fixed, as the footprint shows it; takes and removes nothing
  seorak reclaim clean|trash|remove-worktree|clear-lock <rsc_...> [--ack <reason>,...]
                                                   queue a fix for one footprint item from a terminal
  seorak reclaim run [--dry-run] [--max items=N,bytes=SIZE,time=DURATION] [--json]
                                                   carry out the queued fixes, within the run's bounds
  seorak reclaim log [--json]                      what each run did, newest first
  seorak reclaim doctor [--json]                   what can stop a removal on each folder the runner sets items
                                                   aside in, and on the Trash; changes nothing
  seorak start [--foreground]                      load the background daemon (or run it here)
  seorak stop                                      unload the background daemon
  seorak restart | reload                          reload the background daemon and actions runner
  seorak uninstall [--hooks] [--dry-run]             remove service; retain collector data
  seorak uninstall --purge [--dry-run]               remove service, hooks, and local collector data

env:
  SEORAK_WORKER_URL   worker base URL for an opt-in connection (unset = local only)
  SEORAK_LOCAL_PLANE_PORT  loopback dashboard port (default ${DEFAULT_LOCAL_PLANE_PORT})
  SEORAK_RESOURCES    set 1 to enable the opt-in Footprint / machine resource scanner (or use \`seorak setup --resources\`)
  SEORAK_SELF_HOSTED_ORIGIN  exact public https origin for remote access (all four are required together)
  SEORAK_SELF_HOSTED_BIND    interface address the routable plane listens on
  SEORAK_SELF_HOSTED_TLS_CERT / _TLS_KEY  absolute PEM paths; the plane terminates TLS itself
  SEORAK_CONTROL_PLANE_URL  hosted login base URL (default ${DEFAULT_CONTROL_PLANE_URL})
  SEORAK_INGEST_KEY   shared secret for writes, when your worker is locked
  SEORAK_READ_KEY     read token, defaults to SEORAK_INGEST_KEY
  SEORAK_RECOVERY_TOKEN  one-time recovery grant for \`seorak recovery download\`
  SEORAK_DIR          collector state dir (default ~/.seorak)
  SEORAK_SETTINGS     hook-install target (default ~/.claude/settings.json)
  SEORAK_CAPTURE      set 0 in the environment of an agent you SPAWN and every
                      Seorak hook it fires records nothing, so a program that
                      runs coding agents of its own (\`claude -p\` for a build
                      step, an enrichment pass, a bot) keeps those invocations
                      out of your session history. Unset captures normally.
  SEORAK_LAUNCHER     a short label a program sets in the environment of an
                      agent it launches on your behalf: the session is kept and
                      counted as usual, and carries the label locally.
`;
