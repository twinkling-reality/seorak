import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.ts";
import { startLocalPlane, type StartedLocalPlane } from "../src/local-plane.ts";
import { openLocalHistory } from "../src/local-store.ts";
import {
  inspectCodexTomlSection,
  MCP_AGENT_IDS,
  mcpCliCredentialPath,
  parseMcpScopes,
  readStoredMcpCliCredential,
  writeBackupNoClobber,
  writeRegularTextFileNoFollow,
  type McpAgentId,
  type McpSetupResult,
  type McpStatusResult,
} from "../src/mcp-setup.ts";
import { freePort } from "./support/free-port.ts";

const STREAMABLE_MCP_VERSION = "2025-11-25";

async function postMcpJsonRpc(
  url: string,
  authorization: string,
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });
  const rawText = await response.text();
  if (rawText.trim().length === 0) {
    return { status: response.status, body: {} };
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream") || rawText.startsWith("event:")) {
    const dataLines = rawText
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter((line) => line.length > 0);
    const lastData = dataLines.at(-1);
    const body = lastData ? (JSON.parse(lastData) as Record<string, unknown>) : {};
    return { status: response.status, body };
  }
  const body = JSON.parse(rawText) as Record<string, unknown>;
  return { status: response.status, body };
}

describe("seorak mcp setup, status, rotation, env-var, remove, and live /mcp/private e2e", () => {
  let sandbox: string;
  let homeDir: string;
  let stateDir: string;
  let plane: StartedLocalPlane | null = null;

  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "HOME",
    "SEORAK_DIR",
    "SEORAK_CONTROL_DIR",
    "SEORAK_LOCAL_PLANE_PORT",
    "SEORAK_LOCAL_PORT",
    "SEORAK_SELF_HOSTED_ORIGIN",
    "SEORAK_CLAUDE_MCP_CONFIG",
    "SEORAK_CODEX_CONFIG",
    "SEORAK_CURSOR_MCP_CONFIG",
    "SEORAK_GEMINI_SETTINGS",
    "SEORAK_ANTIGRAVITY_MCP_CONFIG",
  ] as const;

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    sandbox = mkdtempSync(join(tmpdir(), "seorak-mcp-setup-"));
    homeDir = join(sandbox, "home");
    stateDir = join(sandbox, "state");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    process.env.HOME = homeDir;
    process.env.SEORAK_DIR = stateDir;
    process.env.SEORAK_CONTROL_DIR = join(sandbox, "control");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (plane !== null) {
      await plane.close();
      plane = null;
    }
    for (const key of envKeys) {
      const prev = savedEnv[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    rmSync(sandbox, { recursive: true, force: true });
  });

  function countCredentialsInSqlite(): { active: number; revoked: number } {
    const db = openLocalHistory(stateDir);
    try {
      const nowIso = new Date().toISOString();
      const activeRow = db
        .prepare(
          `SELECT COUNT(*) AS count FROM local_integration_credential
            WHERE revoked_at IS NULL AND expires_at > ?`,
        )
        .get(nowIso) as { count: number };
      const revokedRow = db
        .prepare(
          `SELECT COUNT(*) AS count FROM local_integration_credential
            WHERE revoked_at IS NOT NULL`,
        )
        .get() as { count: number };
      return { active: Number(activeRow.count), revoked: Number(revokedRow.count) };
    } finally {
      db.close();
    }
  }

  function agentPaths(): Record<McpAgentId, string> {
    return {
      "claude-code": join(homeDir, ".claude.json"),
      codex: join(homeDir, ".codex", "config.toml"),
      cursor: join(homeDir, ".cursor", "mcp.json"),
      "gemini-cli": join(homeDir, ".gemini", "settings.json"),
      antigravity: join(homeDir, ".gemini", "config", "mcp_config.json"),
    };
  }

  it("provisions exact Streamable HTTP shapes across all 5 agents, preserves existing keys/hooks/TOML comments, and is strictly idempotent", async () => {
    const paths = agentPaths();

    // Seed existing user configurations across all 5 agents.
    writeFileSync(
      paths["claude-code"],
      JSON.stringify(
        {
          numStartups: 42,
          mcpServers: {
            existingClaudeServer: { type: "stdio", command: "npx", args: ["-y", "foo"] },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    mkdirSync(dirname(paths.codex), { recursive: true });
    const initialCodexToml = [
      "# User Codex top-level config",
      'model = "gpt-5.4"',
      'approval_policy = "on-request"',
      "",
      "[mcp_servers.other_tool]",
      'url = "http://127.0.0.1:9000/mcp"',
      "",
      "# Keep this project comment untouched",
      '[projects."/tmp/demo-repo"]',
      'trust_level = "trusted"',
      "",
    ].join("\n");
    writeFileSync(paths.codex, initialCodexToml, "utf8");

    mkdirSync(dirname(paths.cursor), { recursive: true });
    writeFileSync(
      paths.cursor,
      JSON.stringify(
        {
          mcpServers: {
            cursorOther: { url: "http://127.0.0.1:8123/mcp" },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    mkdirSync(dirname(paths["gemini-cli"]), { recursive: true });
    writeFileSync(
      paths["gemini-cli"],
      JSON.stringify(
        {
          selectedAuthType: "oauth-personal",
          hooks: {
            SessionStart: [
              {
                matcher: "*",
                hooks: [{ name: "seorak", type: "command", command: "echo start" }],
              },
            ],
          },
          mcpServers: {
            geminiCustom: { command: "node", args: ["server.js"] },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    mkdirSync(dirname(paths.antigravity), { recursive: true });
    writeFileSync(
      paths.antigravity,
      JSON.stringify(
        {
          mcpServers: {
            devtools: { command: "npx", args: ["devtools-mcp"] },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const exitCode = await run(["mcp", "setup", "--json"]);
    expect(exitCode).toBe(0);

    const firstSetup = JSON.parse(log.mock.calls.flat().join("\n")) as McpSetupResult;
    expect(firstSetup.ok).toBe(true);
    expect(firstSetup.audience).toBe("http://127.0.0.1:4317/mcp/private");
    expect(firstSetup.scopes).toEqual([
      "period:read",
      "sessions:read",
      "replay:read",
      "footprint:read",
      "resources:read",
    ]);
    expect(firstSetup.reusedCredential).toBe(false);
    expect(firstSetup.rotated).toBe(false);
    expect(firstSetup.agents.map((a) => a.agent)).toEqual([...MCP_AGENT_IDS]);

    // Verify CLI credential file mode and contents.
    const credFile = mcpCliCredentialPath(stateDir);
    expect(existsSync(credFile)).toBe(true);
    expect(statSync(credFile).mode & 0o777).toBe(0o600);
    const storedCred = readStoredMcpCliCredential(stateDir)!;
    expect(storedCred).not.toBeNull();
    expect(storedCred.token).toMatch(/^srkx_[0-9a-f]{32}_[0-9a-f]{64}$/);
    expect(countCredentialsInSqlite()).toEqual({ active: 1, revoked: 0 });

    const expectedAuth = `Bearer ${storedCred.token}`;

    // 1. Claude Code: `type: "http"` + `url` + existing keys preserved.
    const claudeJson = JSON.parse(readFileSync(paths["claude-code"], "utf8")) as Record<
      string,
      unknown
    >;
    expect(claudeJson.numStartups).toBe(42);
    expect((claudeJson.mcpServers as Record<string, unknown>).existingClaudeServer).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "foo"],
    });
    expect((claudeJson.mcpServers as Record<string, unknown>).seorak).toEqual({
      type: "http",
      url: "http://127.0.0.1:4317/mcp/private",
      headers: { Authorization: expectedAuth },
    });
    expect(statSync(paths["claude-code"]).mode & 0o777).toBe(0o600);

    // 2. Codex: `[mcp_servers.seorak]` merged while preserving comments & tables.
    const codexToml = readFileSync(paths.codex, "utf8");
    expect(codexToml).toContain("# User Codex top-level config");
    expect(codexToml).toContain('model = "gpt-5.4"');
    expect(codexToml).toContain("[mcp_servers.other_tool]");
    expect(codexToml).toContain("# Keep this project comment untouched");
    expect(codexToml).toContain('[projects."/tmp/demo-repo"]');
    expect(codexToml).toContain("[mcp_servers.seorak]");
    expect(codexToml).toContain('url = "http://127.0.0.1:4317/mcp/private"');
    expect(codexToml).toContain(`http_headers = { Authorization = "${expectedAuth}" }`);
    expect(statSync(paths.codex).mode & 0o777).toBe(0o600);

    // 3. Cursor: `url` + `headers` + existing server preserved.
    const cursorJson = JSON.parse(readFileSync(paths.cursor, "utf8")) as Record<string, unknown>;
    expect((cursorJson.mcpServers as Record<string, unknown>).cursorOther).toEqual({
      url: "http://127.0.0.1:8123/mcp",
    });
    expect((cursorJson.mcpServers as Record<string, unknown>).seorak).toEqual({
      url: "http://127.0.0.1:4317/mcp/private",
      headers: { Authorization: expectedAuth },
    });

    // 4. Gemini CLI: CRITICAL `httpUrl` (not `url`) + `hooks` preserved!
    const geminiJson = JSON.parse(readFileSync(paths["gemini-cli"], "utf8")) as Record<
      string,
      unknown
    >;
    expect(geminiJson.selectedAuthType).toBe("oauth-personal");
    expect(geminiJson.hooks).toBeDefined();
    expect((geminiJson.mcpServers as Record<string, unknown>).geminiCustom).toEqual({
      command: "node",
      args: ["server.js"],
    });
    const geminiSeorak = (geminiJson.mcpServers as Record<string, unknown>).seorak as Record<
      string,
      unknown
    >;
    expect(geminiSeorak).toEqual({
      httpUrl: "http://127.0.0.1:4317/mcp/private",
      headers: { Authorization: expectedAuth },
    });
    expect("url" in geminiSeorak).toBe(false);

    // 5. Antigravity: CRITICAL `serverUrl` (not `url`) + existing `devtools` preserved!
    const agyJson = JSON.parse(readFileSync(paths.antigravity, "utf8")) as Record<
      string,
      unknown
    >;
    expect((agyJson.mcpServers as Record<string, unknown>).devtools).toEqual({
      command: "npx",
      args: ["devtools-mcp"],
    });
    const agySeorak = (agyJson.mcpServers as Record<string, unknown>).seorak as Record<
      string,
      unknown
    >;
    expect(agySeorak).toEqual({
      serverUrl: "http://127.0.0.1:4317/mcp/private",
      headers: { Authorization: expectedAuth },
    });
    expect("url" in agySeorak).toBe(false);

    // First merge backed up each pre-existing file with mode 0o600.
    for (const agent of MCP_AGENT_IDS) {
      const bak = `${paths[agent]}.bak`;
      expect(existsSync(bak)).toBe(true);
      expect(statSync(bak).mode & 0o777).toBe(0o600);
      rmSync(bak, { force: true });
    }

    // Re-run `seorak mcp setup`: must reuse credential, write ZERO `.bak` files,
    // leave every agent status `unchanged`, and keep active credential count at 1.
    log.mockClear();
    expect(await run(["mcp", "setup", "--json"])).toBe(0);
    const secondSetup = JSON.parse(log.mock.calls.flat().join("\n")) as McpSetupResult;
    expect(secondSetup.reusedCredential).toBe(true);
    expect(secondSetup.credentialRef).toBe(firstSetup.credentialRef);
    expect(secondSetup.agents.every((a) => a.status === "unchanged" && !a.backedUp)).toBe(true);
    for (const agent of MCP_AGENT_IDS) {
      expect(existsSync(`${paths[agent]}.bak`)).toBe(false);
    }
    expect(countCredentialsInSqlite()).toEqual({ active: 1, revoked: 0 });

    // `seorak mcp status --json`: reports active status and never leaks raw token.
    log.mockClear();
    expect(await run(["mcp", "status", "--json"])).toBe(0);
    const rawStatusOut = log.mock.calls.flat().join("\n");
    expect(rawStatusOut).not.toContain(storedCred.token);
    const statusResult = JSON.parse(rawStatusOut) as McpStatusResult;
    expect(statusResult.ok).toBe(true);
    expect(statusResult.credential.active).toBe(true);
    expect(statusResult.agents.every((a) => a.configured && a.credentialMatchesActive)).toBe(true);
  });

  it("supports --rotate (revoking old credential and updating all 5 configs) and --env-var (with Antigravity warning)", async () => {
    const paths = agentPaths();
    for (const agent of MCP_AGENT_IDS) {
      mkdirSync(dirname(paths[agent]), { recursive: true });
    }
    // Create Antigravity detection directory so auto-detection includes all 5.
    mkdirSync(join(homeDir, ".gemini", "antigravity"), { recursive: true });

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await run(["mcp", "setup", "--agent", "all", "--json"])).toBe(0);
    const firstCred = readStoredMcpCliCredential(stateDir)!;
    expect(countCredentialsInSqlite()).toEqual({ active: 1, revoked: 0 });

    // Rotate credential!
    log.mockClear();
    expect(await run(["mcp", "setup", "--agent", "all", "--rotate", "--json"])).toBe(0);
    const rotateResult = JSON.parse(log.mock.calls.flat().join("\n")) as McpSetupResult;
    expect(rotateResult.rotated).toBe(true);
    expect(rotateResult.reusedCredential).toBe(false);
    expect(rotateResult.credentialRef).not.toBe(firstCred.credentialRef);

    const secondCred = readStoredMcpCliCredential(stateDir)!;
    expect(secondCred.token).not.toBe(firstCred.token);
    expect(countCredentialsInSqlite()).toEqual({ active: 1, revoked: 1 });

    // All 5 configs now carry the rotated token, never the first token.
    for (const agent of MCP_AGENT_IDS) {
      const text = readFileSync(paths[agent], "utf8");
      expect(text).toContain(secondCred.token);
      expect(text).not.toContain(firstCred.token);
    }

    // Now test `--env-var` mode in a clean home directory via env-override paths.
    const envHome = join(sandbox, "env-mode");
    mkdirSync(envHome, { recursive: true });
    process.env.SEORAK_CLAUDE_MCP_CONFIG = join(envHome, "claude.json");
    process.env.SEORAK_CODEX_CONFIG = join(envHome, "config.toml");
    process.env.SEORAK_CURSOR_MCP_CONFIG = join(envHome, "cursor-mcp.json");
    process.env.SEORAK_GEMINI_SETTINGS = join(envHome, "gemini-settings.json");
    process.env.SEORAK_ANTIGRAVITY_MCP_CONFIG = join(envHome, "agy-mcp.json");

    log.mockClear();
    expect(await run(["mcp", "setup", "--agent", "all", "--env-var", "--json"])).toBe(0);
    const envResult = JSON.parse(log.mock.calls.flat().join("\n")) as McpSetupResult;
    expect(envResult.ok).toBe(true);
    expect(envResult.envVar).toBe("SEORAK_MCP_TOKEN");
    expect(envResult.warnings.some((w) => w.includes("Antigravity"))).toBe(true);

    // None of the env-mode files embed the raw srkx_ token!
    const claudeEnv = JSON.parse(
      readFileSync(process.env.SEORAK_CLAUDE_MCP_CONFIG, "utf8"),
    ) as { mcpServers: { seorak: { headers: { Authorization: string } } } };
    expect(claudeEnv.mcpServers.seorak.headers.Authorization).toBe(
      "Bearer ${SEORAK_MCP_TOKEN}",
    );

    const codexEnv = inspectCodexTomlSection(
      readFileSync(process.env.SEORAK_CODEX_CONFIG, "utf8"),
    );
    expect(codexEnv).toEqual({
      ok: true,
      configured: true,
      url: "http://127.0.0.1:4317/mcp/private",
      bearerToken: null,
      envVar: "SEORAK_MCP_TOKEN",
    });

    const cursorEnv = JSON.parse(
      readFileSync(process.env.SEORAK_CURSOR_MCP_CONFIG, "utf8"),
    ) as { mcpServers: { seorak: { headers: { Authorization: string } } } };
    expect(cursorEnv.mcpServers.seorak.headers.Authorization).toBe(
      "Bearer ${env:SEORAK_MCP_TOKEN}",
    );

    const geminiEnv = JSON.parse(
      readFileSync(process.env.SEORAK_GEMINI_SETTINGS, "utf8"),
    ) as { mcpServers: { seorak: { httpUrl: string; headers: { Authorization: string } } } };
    expect(geminiEnv.mcpServers.seorak.headers.Authorization).toBe(
      "Bearer $SEORAK_MCP_TOKEN",
    );

    // Antigravity was skipped cleanly without writing a raw secret or broken placeholder.
    expect(existsSync(process.env.SEORAK_ANTIGRAVITY_MCP_CONFIG)).toBe(false);
  });

  it("isolates malformed JSON/TOML per-agent errors and rejects HTTP-only scopes cleanly", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    // HTTP-only scope `limits:read` must fail cleanly before writing configs.
    expect(await run(["mcp", "setup", "--scopes", "period:read,limits:read"])).toBe(1);
    expect(error.mock.calls.flat().join("\n")).toContain("limits:read");

    // Malformed Cursor JSON does not corrupt the file or abort Claude Code setup.
    const paths = agentPaths();
    mkdirSync(dirname(paths.cursor), { recursive: true });
    writeFileSync(paths.cursor, "{ broken json", "utf8");

    log.mockClear();
    error.mockClear();
    expect(
      await run(["mcp", "setup", "--agent", "claude-code,cursor", "--json"]),
    ).toBe(1);
    const partial = JSON.parse(log.mock.calls.flat().join("\n")) as McpSetupResult;
    expect(partial.ok).toBe(false);
    expect(partial.agents.find((a) => a.agent === "claude-code")?.status).toBe("configured");
    expect(partial.agents.find((a) => a.agent === "cursor")?.status).toBe("error");
    expect(readFileSync(paths.cursor, "utf8")).toBe("{ broken json");
  });

  it("proves live Streamable HTTP POST /mcp/private calls using headers extracted from all 5 agent configs and 401 after remove", async () => {
    const port = await freePort();
    plane = await startLocalPlane({
      port,
      directory: stateDir,
      assetsDirectory: null,
    });

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(
      await run([
        "mcp",
        "setup",
        "--agent",
        "all",
        "--port",
        String(port),
        "--json",
      ]),
    ).toBe(0);

    const paths = agentPaths();

    // Extract `(url, authorizationHeader)` directly from each generated config file!
    const extractedConfigs: Array<{
      agent: McpAgentId;
      url: string;
      authorization: string;
    }> = [];

    const claudeDoc = JSON.parse(readFileSync(paths["claude-code"], "utf8")) as {
      mcpServers: { seorak: { type: string; url: string; headers: { Authorization: string } } };
    };
    expect(claudeDoc.mcpServers.seorak.type).toBe("http");
    extractedConfigs.push({
      agent: "claude-code",
      url: claudeDoc.mcpServers.seorak.url,
      authorization: claudeDoc.mcpServers.seorak.headers.Authorization,
    });

    const codexParsed = inspectCodexTomlSection(readFileSync(paths.codex, "utf8"));
    expect(codexParsed.ok).toBe(true);
    if (codexParsed.ok) {
      extractedConfigs.push({
        agent: "codex",
        url: codexParsed.url!,
        authorization: `Bearer ${codexParsed.bearerToken!}`,
      });
    }

    const cursorDoc = JSON.parse(readFileSync(paths.cursor, "utf8")) as {
      mcpServers: { seorak: { url: string; headers: { Authorization: string } } };
    };
    extractedConfigs.push({
      agent: "cursor",
      url: cursorDoc.mcpServers.seorak.url,
      authorization: cursorDoc.mcpServers.seorak.headers.Authorization,
    });

    const geminiDoc = JSON.parse(readFileSync(paths["gemini-cli"], "utf8")) as {
      mcpServers: { seorak: { httpUrl: string; headers: { Authorization: string } } };
    };
    extractedConfigs.push({
      agent: "gemini-cli",
      url: geminiDoc.mcpServers.seorak.httpUrl,
      authorization: geminiDoc.mcpServers.seorak.headers.Authorization,
    });

    const agyDoc = JSON.parse(readFileSync(paths.antigravity, "utf8")) as {
      mcpServers: { seorak: { serverUrl: string; headers: { Authorization: string } } };
    };
    extractedConfigs.push({
      agent: "antigravity",
      url: agyDoc.mcpServers.seorak.serverUrl,
      authorization: agyDoc.mcpServers.seorak.headers.Authorization,
    });

    expect(extractedConfigs).toHaveLength(5);

    // Execute real Streamable HTTP `initialize`, `tools/list`, and `tools/call` (`preflight`)
    // against the live `startLocalPlane` server for every single agent config!
    for (const item of extractedConfigs) {
      expect(item.url).toBe(`http://127.0.0.1:${port}/mcp/private`);

      const initRes = await postMcpJsonRpc(item.url, item.authorization, "initialize", {
        protocolVersion: STREAMABLE_MCP_VERSION,
        capabilities: {},
        clientInfo: { name: item.agent, version: "1.0.0" },
      });
      expect(initRes.status).toBe(200);
      expect(initRes.body.result).toBeDefined();

      const listRes = await postMcpJsonRpc(item.url, item.authorization, "tools/list", {}, 2);
      expect(listRes.status).toBe(200);
      const tools = ((listRes.body.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
        (t) => t.name,
      );
      expect(tools).toEqual(
        expect.arrayContaining(["preflight", "verify_run", "repo_scoreboard", "period_summary"]),
      );

      const preflightRes = await postMcpJsonRpc(
        item.url,
        item.authorization,
        "tools/call",
        { name: "preflight", arguments: {} },
        3,
      );
      expect(preflightRes.status).toBe(200);
      const callResult = preflightRes.body.result as {
        isError?: boolean;
        structuredContent?: { preflight?: { status?: string } };
      };
      expect(callResult.isError).not.toBe(true);
      expect(["clear", "caution", "congested"]).toContain(
        callResult.structuredContent?.preflight?.status,
      );
    }

    // Now run `seorak mcp remove`: strips `"seorak"` from all 5 configs, deletes
    // `mcp-cli-credential.json`, and revokes the credential so `/mcp/private` returns 401!
    log.mockClear();
    expect(await run(["mcp", "remove", "--json"])).toBe(0);
    expect(existsSync(mcpCliCredentialPath(stateDir))).toBe(false);
    expect(countCredentialsInSqlite()).toEqual({ active: 0, revoked: 1 });

    expect(
      (JSON.parse(readFileSync(paths["claude-code"], "utf8")) as { mcpServers?: unknown })
        .mcpServers,
    ).toBeUndefined();
    const strippedCodex = inspectCodexTomlSection(readFileSync(paths.codex, "utf8"));
    expect(strippedCodex).toEqual({
      ok: true,
      configured: false,
      url: null,
      bearerToken: null,
      envVar: null,
    });
    expect(JSON.parse(readFileSync(paths.cursor, "utf8"))).toEqual({ mcpServers: {} });
    expect(
      (JSON.parse(readFileSync(paths["gemini-cli"], "utf8")) as { mcpServers?: unknown })
        .mcpServers,
    ).toBeUndefined();
    expect(JSON.parse(readFileSync(paths.antigravity, "utf8"))).toEqual({ mcpServers: {} });

    // Replaying the revoked credential against live `/mcp/private` returns 401!
    const revokedAttempt = await postMcpJsonRpc(
      extractedConfigs[0]!.url,
      extractedConfigs[0]!.authorization,
      "tools/list",
    );
    expect(revokedAttempt.status).toBe(401);
  });

  it("preserves pre-existing regular .bak files without clobbering them across setup and rotate", async () => {
    const paths = agentPaths();
    const originalClaudeBak = '{"userBackup":true}\n';
    writeFileSync(paths["claude-code"], JSON.stringify({ numStartups: 7 }) + "\n", "utf8");
    writeFileSync(`${paths["claude-code"]}.bak`, originalClaudeBak, "utf8");

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await run(["mcp", "setup", "--agent", "claude-code", "--json"])).toBe(0);
    const first = JSON.parse(log.mock.calls.flat().join("\n")) as McpSetupResult;
    expect(first.ok).toBe(true);
    expect(first.agents[0]?.backedUp).toBe(false);
    expect(readFileSync(`${paths["claude-code"]}.bak`, "utf8")).toBe(originalClaudeBak);
    expect(statSync(paths["claude-code"]).mode & 0o777).toBe(0o600);

    // Rotation rewrites the config but still preserves the pre-existing .bak untouched.
    log.mockClear();
    expect(await run(["mcp", "setup", "--agent", "claude-code", "--rotate", "--json"])).toBe(0);
    const rotated = JSON.parse(log.mock.calls.flat().join("\n")) as McpSetupResult;
    expect(rotated.ok).toBe(true);
    expect(rotated.agents[0]?.backedUp).toBe(false);
    expect(readFileSync(`${paths["claude-code"]}.bak`, "utf8")).toBe(originalClaudeBak);
  });

  it("refuses symlinks at .bak and configPath without overwriting or chmodding symlink targets", async () => {
    const paths = agentPaths();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    // 1. Symlink at .bak for claude-code: victim file must remain untouched and 0o644.
    const bakVictim = join(sandbox, "bak-victim.txt");
    writeFileSync(bakVictim, "original-victim\n", { mode: 0o644 });
    chmodSync(bakVictim, 0o644);
    const initialClaude = JSON.stringify({ untouched: true }) + "\n";
    writeFileSync(paths["claude-code"], initialClaude, "utf8");
    symlinkSync(bakVictim, `${paths["claude-code"]}.bak`);

    // 2. Live symlink at codex config.toml: target must remain untouched and 0o644.
    const codexTarget = join(sandbox, "codex-target.toml");
    writeFileSync(codexTarget, 'model = "gpt-5.4"\n', { mode: 0o644 });
    chmodSync(codexTarget, 0o644);
    mkdirSync(dirname(paths.codex), { recursive: true });
    symlinkSync(codexTarget, paths.codex);

    // 3. Dangling symlink at cursor mcp.json: missing target must never be created.
    const cursorMissing = join(sandbox, "cursor-missing.json");
    mkdirSync(dirname(paths.cursor), { recursive: true });
    symlinkSync(cursorMissing, paths.cursor);

    // 4. Healthy gemini-cli config alongside the failing symlinked agents must still succeed.
    mkdirSync(dirname(paths["gemini-cli"]), { recursive: true });
    writeFileSync(paths["gemini-cli"], JSON.stringify({ ok: 1 }) + "\n", "utf8");

    expect(
      await run(["mcp", "setup", "--agent", "claude-code,codex,cursor,gemini-cli", "--json"]),
    ).toBe(1);
    const result = JSON.parse(log.mock.calls.flat().join("\n")) as McpSetupResult;
    expect(result.ok).toBe(false);
    expect(result.agents.find((a) => a.agent === "claude-code")?.status).toBe("error");
    expect(result.agents.find((a) => a.agent === "codex")?.status).toBe("error");
    expect(result.agents.find((a) => a.agent === "cursor")?.status).toBe("error");
    expect(result.agents.find((a) => a.agent === "gemini-cli")?.status).toBe("configured");
    expect(result.agents.find((a) => a.agent === "gemini-cli")?.backedUp).toBe(true);

    expect(readFileSync(bakVictim, "utf8")).toBe("original-victim\n");
    expect(statSync(bakVictim).mode & 0o777).toBe(0o644);
    expect(lstatSync(`${paths["claude-code"]}.bak`).isSymbolicLink()).toBe(true);
    expect(readFileSync(paths["claude-code"], "utf8")).toBe(initialClaude);

    expect(readFileSync(codexTarget, "utf8")).toBe('model = "gpt-5.4"\n');
    expect(statSync(codexTarget).mode & 0o777).toBe(0o644);
    expect(existsSync(`${paths.codex}.bak`)).toBe(false);

    expect(existsSync(cursorMissing)).toBe(false);
    expect(existsSync(`${paths.cursor}.bak`)).toBe(false);

    expect(statSync(`${paths["gemini-cli"]}.bak`).mode & 0o777).toBe(0o600);
    expect(statSync(paths["gemini-cli"]).mode & 0o777).toBe(0o600);
    error.mockRestore();
  });

  it("runMcpStatus fails closed on Codex symlinks and does not hang on a Codex FIFO", async () => {
    const paths = agentPaths();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mkdirSync(dirname(paths.codex), { recursive: true });

    // 1. Live symlink pointing at a valid Codex MCP config must still fail closed.
    const liveTarget = join(sandbox, "codex-status-target.toml");
    writeFileSync(
      liveTarget,
      [
        "[mcp_servers.seorak]",
        'url = "http://127.0.0.1:4317/mcp/private"',
        'bearer_token_env_var = "SEORAK_MCP_TOKEN"',
        "",
      ].join("\n"),
      "utf8",
    );
    symlinkSync(liveTarget, paths.codex);

    expect(await run(["mcp", "status", "--agent", "codex", "--json"])).toBe(1);
    const liveResult = JSON.parse(log.mock.calls.flat().join("\n")) as McpStatusResult;
    expect(liveResult.ok).toBe(false);
    expect(liveResult.errors.length).toBeGreaterThan(0);
    expect(liveResult.agents[0]?.configured).toBe(false);
    expect(liveResult.agents[0]?.error).toMatch(/regular file/i);

    // 2. Dangling symlink at Codex config must fail closed too.
    rmSync(paths.codex);
    symlinkSync(join(sandbox, "codex-missing.toml"), paths.codex);
    log.mockClear();
    expect(await run(["mcp", "status", "--agent", "codex", "--json"])).toBe(1);
    const danglingResult = JSON.parse(log.mock.calls.flat().join("\n")) as McpStatusResult;
    expect(danglingResult.ok).toBe(false);
    expect(danglingResult.agents[0]?.configured).toBe(false);
    expect(danglingResult.agents[0]?.error).toMatch(/regular file/i);

    // 3. FIFO at Codex config must fail closed immediately without blocking.
    if (process.platform !== "win32") {
      rmSync(paths.codex);
      execFileSync("mkfifo", [paths.codex]);
      log.mockClear();
      expect(await run(["mcp", "status", "--agent", "codex", "--json"])).toBe(1);
      const fifoResult = JSON.parse(log.mock.calls.flat().join("\n")) as McpStatusResult;
      expect(fifoResult.ok).toBe(false);
      expect(fifoResult.agents[0]?.configured).toBe(false);
      expect(fifoResult.agents[0]?.error).toMatch(/regular file/i);
      expect(lstatSync(paths.codex).isFIFO()).toBe(true);
    }
    error.mockRestore();
  });

  it("tightens existing 0644 config to 0600 before writing bearer content", () => {
    const configPath = join(sandbox, "bearer-config.json");
    writeFileSync(configPath, '{"old":true}\n', { mode: 0o644 });
    chmodSync(configPath, 0o644);
    expect(statSync(configPath).mode & 0o777).toBe(0o644);

    let modeAtWriteTime = -1;
    writeRegularTextFileNoFollow(configPath, '{"token":"srkx_secret"}\n', true, (fd, data) => {
      modeAtWriteTime = fstatSync(fd).mode & 0o777;
      writeFileSync(fd, data, "utf8");
    });
    if (process.platform !== "win32") {
      expect(modeAtWriteTime).toBe(0o600);
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }

    // Even when writing throws, an existing 0644 config is already tightened to 0600.
    const failingPath = join(sandbox, "bearer-failing.json");
    writeFileSync(failingPath, '{"old":true}\n', { mode: 0o644 });
    chmodSync(failingPath, 0o644);
    expect(() =>
      writeRegularTextFileNoFollow(failingPath, '{"token":"srkx_secret"}\n', true, () => {
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }),
    ).toThrow(/ENOSPC/);
    if (process.platform !== "win32") {
      expect(statSync(failingPath).mode & 0o777).toBe(0o600);
    }
  });

  it.each([
    ["longer", '{"projects":{"a":1,"b":2}}\n'],
    ["shorter", "{}\n"],
  ])("a break before the write of a %s text leaves the config as it was", (_length, next) => {
    const configPath = join(sandbox, "whole.json");
    const before = '{"projects":{"a":1}}\n';
    writeFileSync(configPath, before);
    expect(() =>
      writeRegularTextFileNoFollow(configPath, next, true, () => {
        throw new Error("killed");
      }),
    ).toThrow("killed");
    expect(readFileSync(configPath, "utf8")).toBe(before);
    writeRegularTextFileNoFollow(configPath, next, true);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(JSON.parse(next));
  });

  it("keeps the bytes of a config that is not UTF-8 text, which its backup would lose too", async () => {
    const paths = agentPaths();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const [agent, text] of [["cursor", '{ "name": "Gr\xfcn" }\n'], ["codex", 'name = "Gr\xfcn"\n']] as const) {
      const before = Buffer.from(text, "latin1");
      mkdirSync(dirname(paths[agent]), { recursive: true });
      writeFileSync(paths[agent], before);
      expect(await run(["mcp", "setup", "--agent", agent, "--json"])).toBe(1);
      expect(log.mock.calls.flat().join("\n")).toContain(`${paths[agent]}: it is not UTF-8 text`);
      expect(readFileSync(paths[agent]).equals(before)).toBe(true);
    }
  });

  it("refuses an empty config with a backup beside it, and takes one without", async () => {
    const paths = agentPaths();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const setup = (agent: McpAgentId) => run(["mcp", "setup", "--agent", agent, "--json"]);
    for (const agent of ["claude-code", "codex"] as const) {
      mkdirSync(dirname(paths[agent]), { recursive: true });
      writeFileSync(paths[agent], "");
      writeFileSync(`${paths[agent]}.bak`, "kept");
      log.mockClear();
      expect(await setup(agent)).toBe(1);
      expect(log.mock.calls.flat().join("\n")).toContain(`${paths[agent]}: it is empty, and ${paths[agent]}.bak is`);
      expect(readFileSync(paths[agent], "utf8")).toBe("");
      rmSync(`${paths[agent]}.bak`);
      expect(await setup(agent)).toBe(0);
    }
  });

  it("writeBackupNoClobber tightens mode before writing and unlinks incomplete .bak on write error", () => {
    const bakPath = join(sandbox, "backup-fail.json.bak");
    let modeAtWriteTime = -1;
    expect(() =>
      writeBackupNoClobber(bakPath, '{"original":true}\n', (fd) => {
        modeAtWriteTime = fstatSync(fd).mode & 0o777;
        writeFileSync(fd, '{"trunc', "utf8");
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }),
    ).toThrow(/ENOSPC/);

    if (process.platform !== "win32") {
      expect(modeAtWriteTime).toBe(0o600);
    }
    expect(existsSync(bakPath)).toBe(false);

    // Retry succeeds cleanly because no truncated .bak was left behind.
    expect(writeBackupNoClobber(bakPath, '{"original":true}\n')).toBe(true);
    expect(readFileSync(bakPath, "utf8")).toBe('{"original":true}\n');
    if (process.platform !== "win32") {
      expect(statSync(bakPath).mode & 0o777).toBe(0o600);
    }
  });
});

describe("MCP scopes for the local-only resource reads", () => {
  it("adds footprint:read and resources:read by default on the loopback plane only", () => {
    expect(parseMcpScopes(undefined, { loopback: true })).toEqual({
      ok: true,
      scopes: ["period:read", "sessions:read", "replay:read", "footprint:read", "resources:read"],
    });
    // A self-hosted plane does not serve them, so a grant for them would grant nothing.
    expect(parseMcpScopes(undefined, { loopback: false })).toEqual({
      ok: true,
      scopes: ["period:read", "sessions:read", "replay:read"],
    });
  });

  it("accepts them explicitly on loopback and refuses them for a self-hosted plane", () => {
    expect(parseMcpScopes("resources:read,period:read", { loopback: true })).toEqual({
      ok: true,
      scopes: ["period:read", "resources:read"],
    });
    const refused = parseMcpScopes("resources:read", { loopback: false });
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.error).toContain("loopback");
  });

  it("still offers no scope that could queue an action", () => {
    const all = parseMcpScopes(undefined, { loopback: true });
    expect(all.ok && all.scopes.some((scope) => scope.startsWith("actions"))).toBe(false);
    expect(parseMcpScopes("actions:approve", { loopback: true }).ok).toBe(false);
  });
});
