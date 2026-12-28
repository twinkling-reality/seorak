/**
 * hook-startup-closure.test.ts: which package modules each hook executable loads.
 *
 * A hook is a new Node process for every prompt and every tool call, and the agent
 * waits for it. An import that reaches the installer or the integrity engine is paid
 * for each time, by a hook that never calls it. The rules name modules and not a
 * number of modules: a number says that something grew, and a name says what to import
 * from somewhere else.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HOOKS, staticModuleClosure } from "../scripts/bench-hook-startup.mjs";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The only hooks that may load each module. A trailing slash names a whole folder. */
const RULES: readonly { hooks: readonly string[]; modules: readonly string[] }[] = [
  {
    // The facades, and what only the CLI and the daemon use.
    hooks: [],
    modules: [
      "src/hooks.ts",
      "src/local-store.ts",
      "src/local-intervention-store.ts",
      "src/local-sync-store.ts",
      "src/accounts-registry.ts",
      "src/install.ts",
    ],
  },
  {
    hooks: ["hook-session-start.mjs"],
    modules: [
      "src/hook-events/session-start.ts",
      "src/hook-session-binding.ts",
      "src/local-machine-store.ts",
      "src/machine-hardware.ts",
      "src/registry.ts",
      "src/session-pid.ts",
      "src/toolchain.ts",
    ],
  },
  {
    // Ids need only `src/salt.ts`, and only the start and the end of a session ask git.
    hooks: ["hook-session-start.mjs", "hook-session-end.mjs"],
    modules: ["src/git.ts", "src/git/", "src/repo-identity.ts"],
  },
  { hooks: ["hook-tool-use.mjs"], modules: ["src/hook-events/tool-call.ts", "src/usage.ts"] },
  { hooks: ["hook-session-end.mjs"], modules: ["src/hook-events/session-end.ts", "src/integrity/"] },
];

/** Each module the executable loads, with the imports that lead to it. */
function importChains(hook: string): Map<string, string> {
  const importers: Map<string, string | null> = staticModuleClosure(join(PACKAGE_ROOT, "bin", hook));
  const chains = new Map<string, string>();
  for (const [file, importer] of importers) {
    const module = relative(PACKAGE_ROOT, file);
    const before = importer === null ? "" : `${chains.get(relative(PACKAGE_ROOT, importer))} > `;
    chains.set(module, `${before}${module}`);
  }
  return chains;
}

const closures = Object.keys(HOOKS).map((hook) => ({ hook, chains: importChains(hook) }));

const covers = (named: string, module: string) =>
  named.endsWith("/") ? module.startsWith(named) : module === named;

describe("hook startup closure", () => {
  it.each(closures)("$hook loads no module reserved for another hook, the CLI, or the daemon", (closure) => {
    const { hook, chains } = closure;
    const reserved = RULES.filter((rule) => !rule.hooks.includes(hook)).flatMap((rule) => rule.modules);
    const loaded = [...chains]
      .filter(([module]) => reserved.some((named) => covers(named, module)))
      .map(([, chain]) => chain);
    expect(loaded).toEqual([]);
  });

  it("names only modules that exist and that their own hook still loads", () => {
    // A renamed module would leave its rule guarding nothing.
    for (const { hooks, modules } of RULES) {
      for (const named of modules) {
        expect(existsSync(join(PACKAGE_ROOT, named)), `${named} exists`).toBe(true);
        for (const { hook, chains } of closures.filter((closure) => hooks.includes(closure.hook))) {
          const loaded = [...chains.keys()].some((module) => covers(named, module));
          expect(loaded, `${hook} loads ${named}`).toBe(true);
        }
      }
    }
  });

  it.each(closures)("$hook loads exactly the modules its import statements reach", ({ hook, chains }) => {
    // The rules read import statements and `const ... = await import()` at the top level, and
    // this holds them to what Node does. A module that a running hook loads through any other
    // `import()` would be missing from them, and one that type stripping erases would be one
    // too many.
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-closure-"));
    try {
      const log = join(sandbox, "modules.log");
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          new URL("./support/log-module-loads.mjs", import.meta.url).href,
          join(PACKAGE_ROOT, "bin", hook),
        ],
        {
          input: JSON.stringify({
            session_id: "closure-probe",
            cwd: sandbox,
            ...HOOKS[hook as keyof typeof HOOKS],
          }),
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            HOME: sandbox,
            SEORAK_DIR: join(sandbox, "state"),
            SEORAK_CONTROL_DIR: join(sandbox, "control"),
            SEORAK_MODULE_LOG: log,
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const loaded = readFileSync(log, "utf8")
        .split("\n")
        .filter((url) => url.startsWith("file:"))
        .map((url) => relative(PACKAGE_ROOT, fileURLToPath(url)))
        .filter((file) => /^(?:bin|src)\//.test(file));
      expect(loaded.sort()).toEqual([...chains.keys()].sort());
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
