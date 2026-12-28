# Open Local Ingest & Agent MCP Provisioning Specification

**Status**: Shipped ([ADR 010](../adr/010-independent-performance-and-verification-layer.md))  
**Scope**: `POST /v1/ingest`, `seorak emit`, `seorak mcp`, and zero-dependency TypeScript/Python emitter SDKs.

Seorak captures first-party coding agents passively (Claude Code, Gemini CLI, and Cursor via hooks; Codex, Antigravity, and OpenCode via local transcript/SQLite tailers). External multi-agent orchestrators (such as Salidium, custom Python/TypeScript coordinator loops, or CI verification runners) emit structured, content-free session telemetry directly to the local or self-hosted Seorak plane over **`POST /v1/ingest`** or **`seorak emit`**, and read live machine posture, session outcomes, and verification receipts back over **`POST /mcp/private`** (`seorak mcp setup`).

---

## 1. Non-Negotiable Content-Free Boundary

Every event submitted to `POST /v1/ingest` or `seorak emit` passes through **both** independent validation layers before a single byte is written to `history.sqlite` or `events.jsonl`:

1. **Wire schema validation (`parseSessionEvent`)**: strict Zod discriminated-union schemas enforcing exact field sets, bounded string lengths, non-negative integer magnitudes, and cross-field invariants.
2. **Runtime allowlist tripwire (`assertEmitSafe`)**: deep key-and-value allowlist pinning every top-level key, nested object key (`capabilities`, `models[]`, `receipt`, `hygiene`), closed enum (`toolName`, `verificationKind`, `fileCategory`, `fileLanguage`), and identifier format.

Raw file paths, directory paths, git remotes, commit SHAs, branch names, prompts, shell commands, tool arguments, tool outputs, and diff hunks **never** cross `/v1/ingest` and **never** appear in error responses.

---

## 2. Transport & Admission (`POST /v1/ingest`)

### Endpoint & Positional Rules

- **Loopback default**: `http://127.0.0.1:4317/v1/ingest` (or `SEORAK_LOCAL_PLANE_PORT`).
  - Requires exact loopback `Host` (`127.0.0.1:<port>` or `localhost:<port>`) and refuses foreign `Origin` headers (`403`). No CORS headers are ever granted.
  - Requires **no** bearer token on loopback (positional machine ownership).
- **Self-hosted TLS plane**: `https://<origin>/v1/ingest` (configured via `SEORAK_SELF_HOSTED_ORIGIN`, `_BIND`, `_TLS_CERT`, `_TLS_KEY`; see [self-hosted plane hardening](../reference/self-hosted-plane-hardening.md)).
  - Requires the operator credential minted by `seorak remote credential` in `Authorization: Bearer <operator-credential>` (verified via timing-safe SHA-256 digest comparison).
- **Strict credential separation (`401`)**:
  - Narrow read-only integration tokens (`srkx_...` and `srmcp_...`) are **unconditionally rejected** with `401 Unauthorized` on `/v1/ingest`, even on loopback, so an agent's read credential can never write or spoof telemetry.
- **Capture kill-switches (`403`)**:
  - Returns `403 {"error":"capture disabled"}` when `SEORAK_CAPTURE=0` is set on the plane or after `seorak uninstall --purge` has revoked collector state.

### Request Envelope, Batch Limits, and Status Codes

- **Method**: `POST` only (`405` with `Allow: POST` otherwise; query strings on `/v1/ingest` return `404`).
- **Headers**: `Content-Type: application/json` (`415` otherwise).
- **Body limits**:
  - Maximum payload size: **`524,288` bytes (`512 KiB`)** (`413` when exceeded).
  - Maximum events per request: **`500` events** (`413` when exceeded).
- **Envelope**:
  ```json
  {
    "schemaVersion": 1,
    "collectorVersion": "0.3.0",
    "deviceId": "salidium-node-1",
    "events": []
  }
  ```
- **Atomic validation (`422`)**:
  - Every item in `events[]` is validated before appending. If **any** event fails `parseSessionEvent` or `assertEmitSafe`, the entire batch is rejected with `422 {"error":"invalid event"}` and **zero** events from that batch are written.
- **Idempotency (`200`)**:
  - Accepted batches commit atomically to `history.sqlite` (`INSERT OR IGNORE` keyed on `eventId`) and append to `events.jsonl`, returning `200 {"accepted": <count>}`. Retrying the same `eventId` values is a safe duplicate no-op in SQLite.
  - `at` is any ISO 8601 time with seconds and a zone (`Z` or `±HH:MM`). The history stores it in one spelling, UTC with three fraction digits and `Z`; digits past the millisecond are cut, as the hosted ingest cuts them, and events inside one millisecond keep the order they arrived in. The event itself is kept as sent.
  - A session may send a `session.delta` each time it ends. Give it a random UUID as its `eventId`, and let `commitsLanded` count from the latest start: the counts add up. An `eventId` of 64 hex digits or a UUID of version 5 says that the count is from the first start of the session, so that the highest one stands for the session.

---

## 3. On-Machine Salt, Salted IDs, and Git Survival Compatibility

To join external orchestrator sessions with Seorak's live cross-agent file-collision radar (`ActiveFileCollision`), `seorak preflight`, and asynchronous `3d`/`7d`/`30d` git line-survival sweeps, emitters running on the same machine share Seorak's local salt and canonicalization recipe:

1. **Machine salt (`<SEORAK_DIR>/repo-salt`)**:
   - Located at `~/.seorak/repo-salt` (or `$SEORAK_DIR/repo-salt`), mode `0o600`, holding 32 random bytes encoded as 64 lowercase hex characters. Never transmitted over the network.
2. **Salted SHA-256 recipe**:
   $$\text{saltedHash}(\text{salt}, \text{seed}) = \text{SHA256}_{\text{hex}}(\text{salt} \mathbin{\|} \text{0x00} \mathbin{\|} \text{seed})$$
3. **Repository identity (`repoId` & `repoLabel`)**:
   - Canonicalize the working directory with `realpath` and `git rev-parse --show-toplevel`.
   - Consult `<SEORAK_DIR>/repo-identity.json` (v2) when present so repository renames or remote URL changes resolve to the existing `repoId`.
   - Otherwise seed from normalized `remote.origin.url` (lowercased, `.git` and trailing `/` stripped) when a git `origin` remote exists, falling back to the canonical git toplevel path.
   - `repoLabel` is strictly the slash-free basename (`<= 255` chars).
4. **File & directory identity (`fileId` & `dirId`)**:
   - Canonicalize edited file paths via `realpath` on the deepest existing ancestor (so `/var/folders/...` symlinks on macOS canonicalize to `/private/var/folders/...` matching `git rev-parse --show-toplevel`).
   - `fileId = saltedHash(salt, canonicalFilePath)` and `dirId = saltedHash(salt, dirname(canonicalFilePath))`.
5. **Local repository registration (`repos.json`)**:
   - When an external orchestrator runs on the same machine, registering the git toplevel via `seorak emit --cwd /path/to/repo ...`, `registerLocalRepo(repoPath)` (TS), or `register_local_repo(repo_path)` (Python) upserts `<SEORAK_DIR>/repos.json` locally so the daemon's commit watcher attributes landed lines and schedules 3d/7d/30d blame survival sweeps.

---

## 4. Core Event Shapes for External Orchestrators

### 4.1 Custom Agent Capabilities (`session.start`)

`agent` accepts any bounded identifier matching `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` (for example `"salidium"`, `"salidium-worker"`, `"langgraph"`). Because unknown agent names default to `NO_CAPABILITIES` ([multi-tool capability contract](./multi-tool.md)), custom orchestrators **must** declare `capabilities` on `session.start` so Seorak's projections include their token usage, estimated model cost, tool error rates, and verification pass rates:

```json
{
  "kind": "session.start",
  "eventId": "ext-9f53d0c4-1823-4b88-90b5-5826a746c2ef",
  "sessionId": "salidium-run-001",
  "at": "2026-12-01T18:00:00.000Z",
  "repoId": "a1b2c3...64hex",
  "repoLabel": "my-service",
  "agent": "salidium",
  "agentVersion": "2.1.0",
  "capabilities": {
    "hasTokens": true,
    "hasCacheTokens": true,
    "cost": "estimated",
    "toolResult": "both",
    "endReason": true,
    "duration": "measured",
    "verification": "both",
    "costScope": "session",
    "usageWindow": "count"
  }
}
```

Give your orchestrator **an agent name of its own**. Older versions of Seorak counted the usage of Claude Code, Gemini CLI, and OpenCode wrongly, and Seorak knows what they stored by the event id alone, which was a bare UUID. So a `tool.call` under the name `claude-code`, and a `session.tokens` under `gemini-cli` or `opencode`, is read as an older Seorak's usage when its `eventId` is a bare UUID of the version that they stored (4, and 5 for `opencode`). Its tokens and dollars are left out of every figure. The same holds for a session that never sent a `session.start`, because its agent is unknown. The rest of the event still counts. An answer that misses some says so in `usageCountedSince`, with the `agent`, the time of the newest usage left out (`since`), and how many `sessions` of the answer miss some (`0` when only the period it is compared with does).

`eventId` is any text of 1 to 256 characters that is unique to the event. The SDKs send `ext-<uuid>` when you give none, and an id you give is sent as it is.

### 4.2 Multi-Agent Subagent DAG Lineage

Parent orchestrators and spawned workers form an explicit execution DAG:

- On the parent's delegating `tool.call`, set **`spawnedSessionId`** to the child's `sessionId` (with `toolName: "Task"` or another closed `KnownToolName`).
- On the child's `session.start`, set **`parentSessionId`**, **`rootSessionId`** (top-level tree root), and **`depth`** (`1..64`; `0` for root sessions).
- Active sibling sessions sharing a `rootSessionId` are recognized as coordinated (`sameRootTree: true`) by Seorak's live contention classifier rather than independent cross-agent collisions.

### 4.3 Edits, Verification Calls, and Sanitized Tool Names (`tool.call`)

- **`toolName`** must belong to the closed set: `Task`, `Bash`, `BashOutput`, `KillShell`, `KillBash`, `Glob`, `Grep`, `Read`, `Edit`, `MultiEdit`, `Write`, `NotebookEdit`, `WebFetch`, `WebSearch`, `TodoWrite`, `ExitPlanMode`, `SlashCommand`, `ListMcpResources`, `ReadMcpResource`, `Shell`, `ApplyPatch`, `mcp` (for `mcp__*` and `mcp_*` calls), or `other`. Both SDKs send `Agent` as `Task`.
- **File edits**: populate `fileId`, `dirId`, `fileCategory` (`source | test | config | styles | docs | data | other`), optional `fileLanguage`, and `linesAdded` / `linesRemoved`. A verification receipt counts an edit by its `toolName` (`Edit`, `MultiEdit`, `Write`, `NotebookEdit`, `ApplyPatch`), so an edit sent as `mcp` or `other` is not counted.
- **Verification gates**: populate `verificationKind` (`test | build | typecheck | lint`) and `verificationPassed` (`true | false`) when a runner executes tests, builds, typechecks, or linters. A check that says only `errored` counts in the receipt and the check stats as failed (`true`) or passed (`false`), an `errored: true` overrules `verificationPassed: true`, and a check that says neither has no known result. The error rate and the retry loop watch read `errored` alone, so send it for a failed check too. When one command line runs several kinds and its exit code proves that others passed too (`npm run lint && npm test` that ended with 0), name them in `alsoPassedKinds`: each closes an open failure of its kind and is no run of its own. It stands only beside a `verificationKind`, never names that kind, and never on a call that failed. Name in `unresolvedKinds` the other kinds that ran in the line, or may have, and of which nobody can tell how they ended (`lint` for `npm test && npm run lint | tail`). Of a line that failed name only the strongest, which is the first in the order above (`test` for `npm ci && npm run lint && npm test` that ended with 1). That is no run and no failure, but an earlier pass of the kind no longer lets `seorak verify` say `ready`.
- **Usage by model**: an item of `models[]` holds `model`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, and `costUsd`. Where the API of Claude tells how long a cache write is kept, name the one-hour part in `cacheWrite1hTokens` (`usage.cache_creation.ephemeral_1h_input_tokens`), and 0 when all of it is kept for five minutes. It is a part of `cacheWriteTokens`, which still holds all writes, so an event with more is refused. Without the field every write is priced as five minutes. An item of `session.tokens` does not take it.

### 4.4 Cumulative Session Tokens (`session.tokens`)

For session-costed orchestrators (`costScope: "session"`), emit running **cumulative, cache-exclusive** per-model token totals on `session.tokens`. They are never summed: a session used what its total grew by, in the order of `at`. A total that falls begins anew from there, and what was used before stays counted, so a total cannot be corrected downwards. Give each total its own time, and name each model in it once: two lines for one model are not added up. Send 0 for the tokens and the cost on the `tool.call` rows of such an agent: its running total is what counts, and a period leaves usage on its calls out of its money. An agent whose calls name their usage (`costScope: "call"`) sends no running total beside them. Model identifiers must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` (sanitize `:` and `/` to `-`, e.g. `ollama/qwen3:32b` -> `ollama-qwen3-32b`).

### 4.5 Run Verification Receipts & Rescues (`session.integrity`)

At run completion (or checkpoint), emit `session.integrity` carrying a `RunVerificationReceipt` (`status`: `clean | stale_verification | hygiene_warning | unverified`, edit/verification counters, and content-free `hygiene` counts). `lastVerificationPassed` is `false` while any kind of check has failed and not passed since, `verifiedKinds` holds the kinds that pass now, and `unverifiedEditsAfterCheck` counts the edits that the last pass of the strongest kind that passed in the run did not see ([ADR 010](../adr/010-independent-performance-and-verification-layer.md)). When a session stabilizes files left broken or unverified by a prior session, provide all three rescue fields together: `rescuedFromSessionId`, `rescuedFromAgent`, and `rescuedFilesCount` (`>= 1`).

---

## 5. Zero-Dependency Emitter SDKs & CLI

Seorak ships standalone, copy-pasteable emitter SDKs requiring zero third-party packages:

- **TypeScript / Node 22+**: [`packages/collector/sdk/seorak-ingest.ts`](../../packages/collector/sdk/seorak-ingest.ts) (`node:*` built-ins + global `fetch` only).
- **Python 3.10+**: [`packages/collector/sdk/seorak_ingest.py`](../../packages/collector/sdk/seorak_ingest.py) (Python standard library only).

### TypeScript Example

```ts
import {
  SeorakIngestClient,
  registerLocalRepo,
  resolveRepoIdentity,
  sessionEnd,
  sessionIntegrity,
  sessionStart,
  sessionTokens,
  toolCall,
} from "./seorak-ingest.ts"; // copy packages/collector/sdk/seorak-ingest.ts into your project (`seorak` exposes binaries only, not a library export)

const repoDir = process.cwd();
const repo = resolveRepoIdentity(repoDir);
registerLocalRepo(repoDir);

const client = new SeorakIngestClient({
  url: "http://127.0.0.1:4317/v1/ingest",
});

client.enqueue([
  sessionStart({
    sessionId: "salidium-root-1",
    repoId: repo.repoId,
    repoLabel: repo.repoLabel,
    agent: "salidium",
    agentVersion: "2.1.0",
    capabilities: {
      hasTokens: true,
      hasCacheTokens: true,
      cost: "estimated",
      toolResult: "both",
      endReason: true,
      duration: "measured",
      verification: "both",
      costScope: "session",
      usageWindow: "count",
    },
  }),
  toolCall({
    sessionId: "salidium-root-1",
    toolName: "Task",
    errored: false,
    spawnedSessionId: "salidium-worker-1",
  }),
  toolCall({
    sessionId: "salidium-root-1",
    toolName: "Edit",
    errored: false,
    filePath: `${repoDir}/src/index.ts`,
    linesAdded: 18,
    linesRemoved: 4,
  }),
  toolCall({
    sessionId: "salidium-root-1",
    toolName: "Bash",
    errored: false,
    verificationKind: "test",
    verificationPassed: true,
  }),
  sessionTokens({
    sessionId: "salidium-root-1",
    models: [
      {
        model: "claude-sonnet-4-5",
        inputTokens: 4200,
        outputTokens: 950,
        cacheReadTokens: 12000,
        cacheWriteTokens: 0,
      },
    ],
  }),
  sessionIntegrity({
    sessionId: "salidium-root-1",
    repoId: repo.repoId,
    repoLabel: repo.repoLabel,
    receipt: {
      status: "clean",
      editCalls: 1,
      verifiedKinds: ["test"],
      verificationRunsTotal: 1,
      verificationRunsPassed: 1,
      lastVerificationPassed: true,
      unverifiedEditsAfterCheck: 0,
      hygiene: {
        diffInspected: true,
        testFilesDeleted: 0,
        testCasesDeleted: 0,
        skipsAdded: 0,
        suppressionsAdded: 0,
        editThrashFiles: 0,
        assertionsWeakened: 0,
        gateFilesModified: 0,
        emptyCatchesAdded: 0,
      },
    },
  }),
  sessionEnd({ sessionId: "salidium-root-1", reason: "clear" }),
]);

await client.flush();
```

### Python 3.10+ Example

```python
from seorak_ingest import (
    SeorakIngestClient,
    register_local_repo,
    resolve_repo_identity,
    session_end,
    session_start,
    session_tokens,
    tool_call,
)

repo = resolve_repo_identity(".")
register_local_repo(".")

client = SeorakIngestClient(url="http://127.0.0.1:4317/v1/ingest")
client.send([
    session_start(
        session_id="py-orch-1",
        repo_id=repo.repo_id,
        repo_label=repo.repo_label,
        agent="salidium-py",
        agent_version="1.0.0",
        capabilities={
            "hasTokens": True,
            "hasCacheTokens": True,
            "cost": "estimated",
            "toolResult": "both",
            "endReason": True,
            "duration": "measured",
            "verification": "both",
            "costScope": "session",
            "usageWindow": "count",
        },
    ),
    tool_call(
        session_id="py-orch-1",
        tool_name="Edit",
        errored=False,
        file_path="./app.py",
        lines_added=12,
        lines_removed=2,
    ),
    session_tokens(
        session_id="py-orch-1",
        models=[{
            "model": "gemini-2.5-pro",
            "inputTokens": 3100,
            "outputTokens": 740,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
        }],
    ),
    session_end(session_id="py-orch-1", reason="clear"),
])
```

### CLI Emission (`seorak emit`)

Shell scripts and lightweight runners can also pipe JSON or JSONL directly through `seorak emit`, using `--cwd` to register the local git repository for daemon sweeps and falling back to direct SQLite append when the daemon is offline:

```bash
seorak emit --cwd /path/to/repo --file ./events.jsonl --json
```

---

## 6. One-Command Agent MCP Provisioning (`seorak mcp`)

To give coding agents live read access to the 8 shared tools (`preflight`, `verify_run`, `repo_scoreboard`, `period_summary`, `list_sessions`, `get_session_outcome`, `replay_lens`, `resolve_session`) plus the 5 loopback-only local resource tools (`capacity_check`, `machine_footprint`, `list_resources`, `session_footprint`, `leak_report`, 13 tools total on loopback) over Streamable HTTP (`POST /mcp/private`), run:

```bash
npx seorak mcp setup
npx seorak mcp status
npx seorak mcp print
npx seorak mcp setup --rotate
npx seorak mcp remove
```

On loopback (`http://127.0.0.1:4317/mcp/private`), `seorak mcp setup` mints (or idempotently reuses) one scoped `srkx_` credential carrying 5 scopes (`period:read`, `sessions:read`, `replay:read`, `footprint:read`, `resources:read`); against a remote self-hosted HTTPS `--url`, it defaults to the 3 shared scopes (`period:read`, `sessions:read`, `replay:read`). The credential is persisted mode `0o600` at `<SEORAK_DIR>/mcp-cli-credential.json` and merges the exact per-agent Streamable HTTP configuration without disturbing existing user settings, hooks, or TOML comments:

| Agent | Config Path (Env Override) | Streamable HTTP Shape | `--env-var` Expansion |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `~/.claude.json` (`SEORAK_CLAUDE_MCP_CONFIG`) | `mcpServers.seorak = { "type": "http", "url": ..., "headers": ... }` | `"Bearer ${SEORAK_MCP_TOKEN}"` |
| **Codex** | `~/.codex/config.toml` (`SEORAK_CODEX_CONFIG`) | `[mcp_servers.seorak]` `url = ...` + `http_headers = { Authorization = ... }` | `bearer_token_env_var = "SEORAK_MCP_TOKEN"` |
| **Cursor** | `~/.cursor/mcp.json` (`SEORAK_CURSOR_MCP_CONFIG`) | `mcpServers.seorak = { "url": ..., "headers": ... }` | `"Bearer ${env:SEORAK_MCP_TOKEN}"` |
| **Gemini CLI** | `~/.gemini/settings.json` (`SEORAK_GEMINI_SETTINGS`) | `mcpServers.seorak = { "httpUrl": ..., "headers": ... }` | `"Bearer $SEORAK_MCP_TOKEN"` |
| **Antigravity** | `~/.gemini/config/mcp_config.json` (`SEORAK_ANTIGRAVITY_MCP_CONFIG`) | `mcpServers.seorak = { "serverUrl": ..., "headers": ... }` | Skipped with warning (no env expansion) |
