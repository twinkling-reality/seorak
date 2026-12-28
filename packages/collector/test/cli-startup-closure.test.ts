/**
 * cli-startup-closure.test.ts: which modules every `seorak` command waits for.
 *
 * Node loads whatever `bin/seorak.mjs` imports before the first line of a command runs, also
 * for `seorak --version`. The rules name modules, so that a failure says what to load later.
 */
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { staticModuleClosure } from "../scripts/bench-hook-startup.mjs";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** What only some commands need. A trailing slash names a whole folder. */
const COMMANDS = [
  "src/accounts-cli.ts",
  "src/capacity-cli.ts",
  "src/cli-agent-tools.ts",
  "src/cli-tools/",
  "src/cli/connect.ts",
  "src/cli/lifecycle.ts",
  "src/cli/local.ts",
  "src/cli/setup.ts",
  "src/cli/uninstall.ts",
  "src/mcp-setup.ts",
  "src/reclaim-cli.ts",
  "src/status.ts",
];
const READINGS = ["src/local-projection.ts", "src/local-readings/", "src/local-chat/"];
/** The loopback server, which brings the MCP runtime with it. */
const SERVER = ["src/daemon.ts", "src/local-plane.ts", "src/local-private-mcp.ts"];

function reserved(entry: string, modules: readonly string[]): string[] {
  const closure: Map<string, string | null> = staticModuleClosure(join(PACKAGE_ROOT, entry));
  return [...closure.keys()]
    .map((file) => relative(PACKAGE_ROOT, file))
    .filter((module) =>
      modules.some((named) => (named.endsWith("/") ? module.startsWith(named) : module === named)),
    );
}

describe("command startup closure", () => {
  it("loads no command, reading or server before it knows which command was asked for", () => {
    expect(reserved("bin/seorak.mjs", [...COMMANDS, ...READINGS, ...SERVER])).toEqual([]);
  });

  it.each([
    "src/status.ts",
    "src/cli/local.ts",
    "src/cli-tools/preflight.ts",
    "src/cli-tools/verify.ts",
    "src/cli-tools/scoreboard.ts",
    "src/cli-tools/fleet.ts",
    "src/cli-tools/emit.ts",
  ])("runs %s without the loopback server", (command) => {
    expect(reserved(command, SERVER)).toEqual([]);
  });

  it("names only modules that exist", () => {
    for (const named of [...COMMANDS, ...READINGS, ...SERVER]) {
      expect(existsSync(join(PACKAGE_ROOT, named)), named).toBe(true);
    }
  });
});
