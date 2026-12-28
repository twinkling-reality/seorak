/**
 * Node 22 and early 24 print two lines about SQLite being experimental for every
 * process that loads it. A command and a hook leave those out, and no others.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const bin = (name: string) => fileURLToPath(new URL(`../bin/${name}`, import.meta.url));
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seorak-sqlite-warning-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function stderrOf(args: string[], input = ""): string {
  const { NODE_OPTIONS: _, NODE_NO_WARNINGS: __, ...env } = process.env;
  const child = spawnSync(process.execPath, args, {
    cwd: home,
    input,
    encoding: "utf8",
    env: { ...env, HOME: home, SEORAK_DIR: join(home, "s"), SEORAK_CONTROL_DIR: join(home, "c") },
  });
  expect(child.status).toBe(0);
  // Node says once that it strips types, which only a checkout makes it do.
  return child.stderr.replace(/^.*Type Stripping is an experimental.*\n(?:\(Use .*\n)?/m, "");
}

describe("Node's warning about SQLite", () => {
  it("is left out of a command and of a hook", () => {
    expect(stderrOf([bin("seorak.mjs"), "local", "sessions"])).toBe("");
    const turn = JSON.stringify({ session_id: "s1", hook_event_name: "Stop", cwd: home });
    expect(stderrOf([bin("hook-turn-end.mjs")], turn)).toBe("");
  });

  it("is the only one left out, and only while SQLite loads", () => {
    const module = new URL("../src/sqlite.ts", import.meta.url).href;
    const script = `
      const before = process.emitWarning;
      const loading = import(${JSON.stringify(module)});
      process.emitWarning("another", "ExperimentalWarning");
      const { DatabaseSync } = await loading;
      new DatabaseSync(":memory:").close();
      if (process.emitWarning !== before) throw new Error("still replaced");
      process.emitWarning("SQLite is an experimental feature, said by someone later");
    `;
    const stderr = stderrOf(["--input-type=module", "-e", script]);
    expect(stderr).toContain("ExperimentalWarning: another");
    expect(stderr).toContain("said by someone later");
    expect(stderr).not.toContain("might change at any time");
  });
});
