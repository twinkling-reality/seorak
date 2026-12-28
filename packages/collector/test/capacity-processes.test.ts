import { describe, expect, it } from "vitest";
import {
  STDIO_MCP_MIN_ELAPSED_SECONDS,
  countStdioMcpServers,
  isShellProcess,
  isStdioMcpServerProcess,
  liveSessionHosts,
  namesMcpServer,
  parseCapacityPsTable,
  treeRssBytes,
} from "../src/capacity-processes.ts";

const NOW = Date.parse("2026-12-06T21:00:00.000Z");

/** `ps -axo pid=,ppid=,rss=,etime=,args=`: RSS in KiB, etime as ps prints it. */
const PS = [
  "    1     0   12000 10-00:00:00 /sbin/launchd",
  "  500     1  400000  02:00:00 /Users/dev/.local/bin/claude --resume",
  "  501   500  100000     30:00 npm exec @playwright/mcp@latest",
  "  502   501  150000     29:59 node /Users/dev/.npm/_npx/1/node_modules/.bin/playwright-mcp",
  "  503   500   50000     29:00 uv tool uvx mcp-server-fetch",
  "  504   500    2000     00:05 /bin/zsh -c -l source /tmp/snapshot.sh && npm test",
  "  505   504  300000     00:04 node vitest",
  "  506   500   20000     00:10 npx -y @modelcontextprotocol/server-filesystem /tmp",
  "  507   500   20000     45:00 node /Users/dev/tools/watcher.js",
  "  600     1  350000  05:00:00 codex",
  "  601   600   40000  04:59:00 node /opt/servers/context7-mcp/index.js",
  "  700     1  999999     01:00 /Applications/Editor.app/Contents/MacOS/Editor",
  "garbage line",
].join("\n");

describe("capacity process snapshot", () => {
  it("parses pid, ppid, RSS in bytes, elapsed and start time, and the args in memory", () => {
    const rows = parseCapacityPsTable(PS, NOW);
    expect(rows).toHaveLength(13 - 1);
    expect(rows.find((row) => row.pid === 500)).toEqual({
      pid: 500,
      ppid: 1,
      rssBytes: 400_000 * 1024,
      elapsedSeconds: 7_200,
      startedAtMs: NOW - 7_200_000,
      args: "/Users/dev/.local/bin/claude --resume",
    });
  });

  it("knows a shell by its program name, login shells included", () => {
    expect(isShellProcess("/bin/zsh -c -l source x")).toBe(true);
    expect(isShellProcess("-zsh")).toBe(true);
    expect(isShellProcess("bash")).toBe(true);
    expect(isShellProcess("node vitest")).toBe(false);
    expect(isShellProcess("/usr/local/bin/fish-mcp")).toBe(false);
  });

  it("names an MCP server by an mcp token or the protocol package scope", () => {
    for (const args of [
      "npm exec @playwright/mcp@latest",
      "node /x/node_modules/.bin/context7-mcp",
      "uv tool uvx mcp-server-fetch",
      "/opt/homebrew/bin/python3 -m mcp_server_git",
      "npx -y @modelcontextprotocol/server-filesystem /tmp",
      "node /opt/servers/context7-mcp/index.js",
      "MCP",
    ]) {
      expect(namesMcpServer(args), args).toBe(true);
    }
    for (const args of ["node server.js", "mcpbridge", "/bin/zsh -c ls", "node /x/vmcpu.js"]) {
      expect(namesMcpServer(args), args).toBe(false);
    }
  });

  it("counts a stdio MCP server only as a long-lived, non-shell, direct child of a session host that names one", () => {
    const longLived = STDIO_MCP_MIN_ELAPSED_SECONDS;
    expect(isStdioMcpServerProcess({ elapsedSeconds: longLived, args: "uvx mcp-server-fetch" }, true)).toBe(true);
    expect(isStdioMcpServerProcess({ elapsedSeconds: longLived - 1, args: "uvx mcp-server-fetch" }, true)).toBe(false);
    expect(isStdioMcpServerProcess({ elapsedSeconds: longLived, args: "uvx mcp-server-fetch" }, false)).toBe(false);
    expect(isStdioMcpServerProcess({ elapsedSeconds: longLived, args: "/bin/zsh -c mcp" }, true)).toBe(false);
    expect(isStdioMcpServerProcess({ elapsedSeconds: longLived, args: "node watcher.js" }, true)).toBe(false);
  });

  it("finds each session's host only when its pid AND start time still match", () => {
    const rows = parseCapacityPsTable(PS, NOW);
    const hosts = liveSessionHosts(rows, [
      { sessionId: "claude-live", pid: 500, startedAtMs: NOW - 7_200_000 + 2_000 },
      // Same pid, different start: the pid was reused, the session's host is gone.
      { sessionId: "claude-reused", pid: 600, startedAtMs: NOW - 60 * 60_000 },
      { sessionId: "codex-live", pid: 600, startedAtMs: NOW - 5 * 3_600_000 },
      { sessionId: "gone", pid: 9_999, startedAtMs: NOW - 1_000 },
    ]);
    expect([...hosts.entries()]).toEqual([
      ["claude-live", 500],
      ["codex-live", 600],
    ]);
  });

  it("sums a host's whole tree, grandchildren included", () => {
    const rows = parseCapacityPsTable(PS, NOW);
    expect(treeRssBytes(rows, 500)).toBe(
      (400_000 + 100_000 + 150_000 + 50_000 + 2_000 + 300_000 + 20_000 + 20_000) * 1024,
    );
    expect(treeRssBytes(rows, 600)).toBe((350_000 + 40_000) * 1024);
    expect(treeRssBytes(rows, 12_345)).toBeNull();
  });

  it("counts stdio MCP servers across live hosts, not the short-lived or the grandchildren", () => {
    const rows = parseCapacityPsTable(PS, NOW);
    // 501 and 503 under claude, 601 under codex. 506 is too young; 502 is a
    // grandchild (the server npm exec started), so it is the same server.
    expect(countStdioMcpServers(rows, new Set([500, 600]))).toBe(3);
    expect(countStdioMcpServers(rows, new Set([500]))).toBe(2);
    expect(countStdioMcpServers(rows, new Set())).toBe(0);
  });
});
