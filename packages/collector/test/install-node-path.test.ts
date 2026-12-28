/**
 * Hooks after the Node that ran setup is gone. A version manager keeps each Node
 * in a folder named after its version and deletes that folder on an upgrade.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addOrUpdateAccountProfile } from "../src/accounts-registry.ts";
import { geminiCommandFor, mergeGeminiHooks, mergeHooks, stripGeminiHooks } from "../src/install.ts";
import * as nodePath from "../src/node-path.ts";
import { durableNodePath } from "../src/node-path.ts";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "linux",
}));

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "absent" }),
  launchdServiceLoaded: () => false,
}));

const { at, read, write, seorak } = useCliHome();
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-node-path-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Put a file named `node` at `path` below the root and return its whole path. */
function node(path: string, linkTo?: string): string {
  const whole = join(root, path);
  mkdirSync(join(whole, ".."), { recursive: true });
  if (linkTo === undefined) writeFileSync(whole, "");
  else symlinkSync(linkTo, whole);
  return whole;
}
const pick = (execPath: string, ...folders: string[]) =>
  durableNodePath({ execPath, path: folders.map((f) => join(root, f)).join(":"), shortLived: [join(root, "tmp")] });

describe.skipIf(process.platform === "win32")("the Node path setup binds", () => {
  it("is a link on PATH that a version manager keeps, not the file in its version folder", () => {
    const real = node("Cellar/node/24.1.0/bin/node");
    const link = node("bin/node", real);
    expect(pick(real, "Cellar/node/24.1.0/bin", "bin")).toBe(link);
  });

  it("is never one that a shell, npm or the system removes", () => {
    const real = node("versions/v24/bin/node");
    for (const folder of ["tmp/x", "fnm_multishells/1_2/bin", "p/node_modules/.bin", "c/_npx/1/bin"]) {
      node(`${folder}/node`, real);
      expect(pick(real, folder)).toBe(real);
    }
  });

  it("is Node itself when its folder carries no version", () => {
    const real = node("sys/bin/node");
    node("project/bin/node", real);
    expect(pick(real, "project/bin")).toBe(real);
  });

  it("is never another Node, and never a relative path", () => {
    const real = node("versions/v24/bin/node");
    node("bin/node", node("versions/v22/bin/node"));
    expect(pick(real, "bin")).toBe(real);
    node("bin2/node", real);
    const here = relative(process.cwd(), join(root, "bin2"));
    expect(existsSync(join(here, "node"))).toBe(true);
    expect(durableNodePath({ execPath: real, path: `${here}:.:`, shortLived: [] })).toBe(real);
    expect(durableNodePath({ execPath: real, path: join(root, "bin2"), shortLived: [] })).not.toBe(real);
  });

  it("is the link that Homebrew or fnm keeps when PATH has none", () => {
    const brew = node("brew/Cellar/node@24/24.1.0/bin/node");
    expect(pick(brew, "nowhere")).toBe(brew);
    const opt = node("brew/opt/node@24/bin/node", brew);
    expect(pick(brew, "nowhere")).toBe(opt);
    const fnm = node("fnm/node-versions/v24.1.0/installation/bin/node");
    const alias = node("fnm/aliases/default/bin/node", fnm);
    expect(pick(fnm, "nowhere")).toBe(alias);
  });
});

describe.skipIf(process.platform === "win32")("hooks whose Node was removed", () => {
  const withoutNode = (name: string) =>
    write(name, read(name).replaceAll(/'[^']*\/node'/g, "'/gone/v22/bin/node'"));

  it("fail status in every settings file, and setup repairs them", async () => {
    for (const folder of [".gemini", ".cursor", ".claude-work"]) mkdirSync(at(folder));
    await seorak("setup", "--no-service");
    addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: at(".claude-work"),
      label: "work",
      directory: at(".seorak"),
    });
    expect((await seorak("status")).code).toBe(0);
    const files = [
      [".claude/settings.json", "✘ hooks: 8/8 bound, but the SessionStart hook in "],
      [".gemini/settings.json", "✘ gemini-cli: the SessionStart hook in "],
      [".cursor/hooks.json", "✘ cursor: the sessionStart hook in "],
      [".claude-work/settings.json", '✘ account "work": the SessionStart hook in '],
    ] as const;
    for (const [file, line] of files) {
      const good = read(file);
      withoutNode(file);
      const status = await seorak("status");
      expect(status.code).toBe(1);
      expect(status.out).toContain(`${line}${at(file)} runs /gone/v22/bin/node, which does not exist`);
      expect((await seorak("setup", "--no-service")).code).toBe(0);
      expect(read(file)).toBe(good);
    }
    expect((await seorak("status")).code).toBe(0);
  });

  it("name the link on PATH that setup found", async () => {
    // The Node that runs this, under a versioned folder, and a link to it.
    const versioned = node("versions/v24.1.0/bin/node", process.execPath);
    const link = node("keep/node", versioned);
    const picked = vi.spyOn(nodePath, "durableNodePath").mockReturnValue(link);
    await seorak("setup", "--no-service");
    picked.mockRestore();
    expect(read(".claude/settings.json")).toContain(`'${link}'`);
  });

  it("fail status when the script is gone, or SessionEnd has no timeout", async () => {
    mkdirSync(at(".gemini"));
    await seorak("setup", "--no-service");
    const good = read(".claude/settings.json");
    write(".claude/settings.json", good.replace(/,\s*"timeout": 60/, ""));
    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).toContain("names no timeout, so the agent can end it before it is done");
    write(".claude/settings.json", good);
    write(".gemini/settings.json", JSON.stringify(mergeGeminiHooks({}, "/gone/dist").settings));
    expect((await seorak("status")).out).toContain("runs /gone/dist/hook-session-start.mjs, which does not exist");
  });

  it("fail status when the link that setup bound leads to a Node that is too old", async () => {
    await seorak("setup", "--no-service");
    const link = node("current/node", node("versions/node/v18.20.4/bin/node"));
    const newer = node("next/node", node("versions/node/v24.1.0/bin/node"));
    const good = read(".claude/settings.json");
    write(".claude/settings.json", good.replaceAll(/'[^']*\/node'/g, `'${newer}'`));
    expect((await seorak("status")).out).not.toContain("Seorak needs");
    write(".claude/settings.json", good.replaceAll(/'[^']*\/node'/g, `'${link}'`));
    const status = await seorak("status");
    expect(status.code).toBe(1);
    expect(status.out).toContain(`runs ${link}, which is Node 18.20 now, and Seorak needs 22.18 or later`);
  });

  it("end with 1 for Gemini CLI, which blocks a tool result on anything higher", () => {
    const hooks = mergeGeminiHooks({}, "/opt/seorak/dist").settings.hooks as Record<
      string,
      Array<{ hooks: Array<{ command: string }> }>
    >;
    for (const [{ hooks: [hook] }] of Object.values(hooks) as Array<[{ hooks: [{ command: string }] }]>) {
      const gone = hook.command.replace(/^'[^']*'/, "'/gone/node'");
      expect(spawnSync("sh", ["-c", gone]).status).toBe(1);
      expect(spawnSync("sh", ["-c", hook.command.replace(/^'[^']*' '[^']*'/, "true")]).status).toBe(0);
    }
  });

  it("gets that ending once, before a command its owner joined with &&, and loses it on uninstall", () => {
    const own = geminiCommandFor("hook-tool-use.mjs", "/opt/seorak/dist");
    const merged = (command: string) => {
      const settings = { hooks: { AfterTool: [{ matcher: "*", hooks: [{ type: "command", command }] }] } };
      const once = mergeGeminiHooks(settings, "/opt/seorak/dist").settings;
      expect(mergeGeminiHooks(once, "/opt/seorak/dist").repaired).toEqual([]);
      const list = (from: Record<string, unknown>) =>
        (from.hooks as { AfterTool?: Array<{ hooks: Array<{ command: string }> }> } | undefined)?.AfterTool;
      return {
        after: list(once)![0]!.hooks[0]!.command,
        left: list(stripGeminiHooks(once).settings)?.[0]!.hooks[0]!.command,
      };
    };
    expect(merged(own)).toEqual({ after: `${own} || exit 1`, left: undefined });
    expect(merged(`${own} 2>&1`)).toEqual({ after: `${own} 2>&1 || exit 1`, left: undefined });
    expect(merged(`${own} || true`)).toEqual({ after: `${own} || true`, left: undefined });
    expect(merged(`${own} && mine`)).toEqual({ after: `${own} || exit 1 && mine`, left: "true && mine" });
    expect(merged(`${own} # mine`).after).toBe(`${own} || exit 1 # mine`);
    expect(merged(`${own}; mine`)).toEqual({ after: `${own}; mine`, left: "true; mine" });
  });

  it("have no ending of their own for Claude Code, which blocks on 2 only", () => {
    expect(JSON.stringify(mergeHooks({}, "/opt/seorak/dist").settings)).not.toContain("||");
  });
});
