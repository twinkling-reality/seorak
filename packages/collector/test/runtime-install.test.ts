import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectorRuntimeLayout,
  collectorRuntimeOrigin,
  collectorRuntimeReady,
  durableBinDir,
  ensureCollectorRuntime,
  type CollectorRuntimeLayout,
} from "../src/runtime-install.ts";

const roots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "seorak-runtime-install-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeEntryPoints(layout: CollectorRuntimeLayout): void {
  mkdirSync(layout.binDir, { recursive: true });
  writeFileSync(join(layout.packageRoot, "package.json"), '{"name":"seorak","version":"1.2.3"}\n');
  for (const file of [
    "seorak.mjs",
    "daemon.mjs",
    "hook-session-start.mjs",
    "hook-tool-use.mjs",
    "hook-session-end.mjs",
    "hook-notification.mjs",
    "hook-user-prompt.mjs",
    "hook-turn-end.mjs",
  ]) {
    writeFileSync(join(layout.binDir, file), "");
  }
}

describe("durable collector runtime", () => {
  it("uses a versioned directory inside Seorak state", () => {
    const layout = collectorRuntimeLayout("/tmp/seorak-state", "1.2.3");
    expect(layout.prefix).toBe("/tmp/seorak-state/runtime/1.2.3");
    expect(layout.binDir).toBe(
      "/tmp/seorak-state/runtime/1.2.3/node_modules/seorak/dist",
    );
  });

  it("requires the collector entry points and dashboard dependency together", () => {
    const root = temporaryRoot();
    const layout = collectorRuntimeLayout(root, "1.2.3");
    writeEntryPoints(layout);
    expect(collectorRuntimeReady(layout)).toBe(false);
    const dashboard = join(layout.prefix, "node_modules", "@seorak", "dashboard");
    mkdirSync(dashboard, { recursive: true });
    writeFileSync(join(dashboard, "package.json"), '{}\n');
    expect(collectorRuntimeReady(layout)).toBe(false);
    writeFileSync(join(layout.prefix, "complete"), "");
    expect(collectorRuntimeReady(layout)).toBe(true);
  });

  it("keeps source-checkout setup local and makes no runtime copy", () => {
    const state = temporaryRoot();
    const result = ensureCollectorRuntime(state);
    expect(result.origin).toBe("source");
    expect(result.installed).toBe(false);
    expect(result.binDir).toMatch(/packages\/collector\/bin$/);
    expect(existsSync(join(state, "runtime"))).toBe(false);
  });

  // The origin decides whether a copy is staged. Deciding it from the subcommand
  // instead is what let `init` bind hooks into npm's disposable cache and let
  // `setup` stage a second copy for someone who already had a durable install.
  it("classifies by location, not by which command was typed", () => {
    const checkout = "/Users/dev/seorak/packages/collector";
    expect(collectorRuntimeOrigin(checkout, join(checkout, "bin"))).toBe("source");

    const global = "/usr/local/lib/node_modules/seorak";
    expect(collectorRuntimeOrigin(global, join(global, "dist"))).toBe("durable");

    const npx = join(
      "/Users/dev/.npm/_cacache/../_npx/9f2/node_modules/seorak",
    );
    expect(collectorRuntimeOrigin(npx, join(npx, "dist"))).toBe("ephemeral");

    const relocated = "/var/cache/npm/_npx/aa1/node_modules/seorak";
    expect(
      collectorRuntimeOrigin(relocated, join(relocated, "dist"), {
        npm_config_cache: "/var/cache/npm",
      }),
    ).toBe("ephemeral");
  });

  // As pnpm 8, 9, 10 and 11 and bun 1.5 name them. The folder goes with the cache
  // or after a day, and hooks that name a script in it stop.
  it.each([
    ["pnpm 8", "/home/dev/.local/share/pnpm/store/v3/tmp/dlx-11286/node_modules/.pnpm/seorak@1.2.3/node_modules/seorak"],
    ["pnpm 10", "/home/dev/.cache/pnpm/dlx/0aaf91045d2c/1a2a7144ad0-2a46/node_modules/.pnpm/seorak@1.2.3/node_modules/seorak"],
    ["bunx", "/home/dev/.bun/install/cache/.bunx-501/seorak@latest@124/node_modules/seorak"],
    ["an older bunx", "/tmp/bunx-501-seorak@latest/node_modules/seorak"],
  ])("knows the temporary folder of %s", (_name, packageRoot) => {
    expect(collectorRuntimeOrigin(packageRoot, join(packageRoot, "dist"), {})).toBe("ephemeral");
  });

  it.each([
    "/home/dev/pnpm/store",
    "/mnt/work/.pnpm-store",
  ])("tells `pnpm dlx` from a global install where both run out of the store %s", (store) => {
    const packageRoot = `${store}/v11/links/@/seorak/1.2.3/87d8/node_modules/seorak`;
    const origin = (path: string) =>
      collectorRuntimeOrigin(packageRoot, join(packageRoot, "dist"), { PATH: path });
    expect(origin("/home/dev/.cache/pnpm/dlx/01690e4c/my1a3dv6-8y3/node_modules/.bin:/usr/bin")).toBe("ephemeral");
    expect(origin("/home/dev/pnpm/bin:/usr/bin")).toBe("durable");
  });

  // pnpm 11 and bun name themselves there. Node was given a program that is not
  // JavaScript, or one that does not know npm's options, and setup always failed.
  it.each([
    ["/usr/lib/node_modules/npm/bin/npm-cli.js", true],
    ["/home/dev/node_modules/.bin/pnpm", false],
    ["/home/dev/.bun/bin/bun", false],
  ])("installs with npm, also when npm_execpath is %s", (npm_execpath, isNpm) => {
    const root = temporaryRoot();
    const packageRoot = join(root, ".bunx-501", "seorak@latest", "node_modules", "seorak");
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), '{"name":"seorak","version":"1.2.3"}\n');
    const commands: string[][] = [];
    expect(() =>
      ensureCollectorRuntime(join(root, "state"), {
        packageRoot,
        binDir: join(packageRoot, "dist"),
        env: { npm_execpath },
        runInstall: (executable, args) => {
          commands.push([executable, ...args.slice(0, 2)]);
          return { status: 1 };
        },
      }),
    ).toThrow("could not make Seorak available");
    expect(commands[0]?.slice(0, 2)).toEqual(
      isNpm ? [process.execPath, npm_execpath] : [process.platform === "win32" ? "npm.cmd" : "npm", "install"],
    );
  });

  it("does not take a project folder for a temporary one", () => {
    for (const root of ["/home/dev/dlx/app/node_modules/seorak", "/home/dev/bunx/node_modules/seorak"]) {
      expect(collectorRuntimeOrigin(root, join(root, "dist"), {})).toBe("durable");
    }
  });

  // A global install is already durable. Staging a second copy moved the
  // LaunchAgent onto it while the hooks stayed on the global one, so uninstalling
  // the global silently killed capture while the daemon kept running.
  it("binds a durable install in place instead of staging a second copy", () => {
    const root = temporaryRoot();
    const packageRoot = join(root, "lib", "node_modules", "seorak");
    const binDir = join(packageRoot, "dist");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(packageRoot, "package.json"),
      '{"name":"seorak","version":"1.2.3"}\n',
    );

    const state = join(root, "state");
    const result = ensureCollectorRuntime(state, {
      packageRoot,
      binDir,
      runInstall: () => {
        throw new Error("a durable install must not reach the registry");
      },
    });

    expect(result.origin).toBe("durable");
    expect(result.installed).toBe(false);
    expect(result.binDir).toBe(binDir);
    expect(existsSync(join(state, "runtime"))).toBe(false);
  });

  it("installs the executing package version into durable state", () => {
    const root = temporaryRoot();
    const packageRoot = join(root, "_npx", "9f2", "node_modules", "seorak");
    const binDir = join(packageRoot, "dist");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(packageRoot, "package.json"),
      '{"name":"seorak","version":"1.2.3"}\n',
    );

    const commands: Array<{ executable: string; args: readonly string[] }> = [];
    const state = join(root, "state");
    const result = ensureCollectorRuntime(state, {
      packageRoot,
      binDir,
      runInstall(executable, args) {
        commands.push({ executable, args });
        const layout = collectorRuntimeLayout(state, "1.2.3");
        mkdirSync(layout.binDir, { recursive: true });
        writeFileSync(
          join(layout.packageRoot, "package.json"),
          '{"name":"seorak","version":"1.2.3"}\n',
        );
        for (const file of [
          "seorak.mjs",
          "daemon.mjs",
          "hook-session-start.mjs",
          "hook-tool-use.mjs",
          "hook-session-end.mjs",
          "hook-notification.mjs",
          "hook-user-prompt.mjs",
          "hook-turn-end.mjs",
        ]) {
          writeFileSync(join(layout.binDir, file), "");
        }
        const dashboard = join(layout.prefix, "node_modules", "@seorak", "dashboard");
        mkdirSync(dashboard, { recursive: true });
        writeFileSync(join(dashboard, "package.json"), "{}\n");
        return { status: 0 };
      },
    });

    expect(result.installed).toBe(true);
    expect(result.origin).toBe("ephemeral");
    expect(result.version).toBe("1.2.3");
    expect(commands[0]?.args).toContain("seorak@1.2.3");
    expect(commands[0]?.args).toContain("--ignore-scripts");
    expect(commands[0]?.args).toContain("--no-save");
  });

  // npm unpacks all packages at once, so the entry points can stand there while a
  // package they import is half written. npm itself takes such a package for installed.
  it("stages a copy again that a killed npm left half written, and one that is done never", () => {
    const root = temporaryRoot();
    const packageRoot = join(root, "_npx", "9f2", "node_modules", "seorak");
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), '{"name":"seorak","version":"1.2.3"}\n');
    const state = join(root, "state");
    const folders: string[] = [];
    const stage = (killed: boolean) =>
      ensureCollectorRuntime(state, {
        packageRoot,
        binDir: join(packageRoot, "dist"),
        runInstall(_executable, args) {
          const layout = collectorRuntimeLayout(state, "1.2.3");
          expect(args).toContain(layout.prefix);
          expect(existsSync(join(layout.prefix, "node_modules"))).toBe(false);
          folders.push(basename(layout.prefix));
          writeEntryPoints(layout);
          const dashboard = join(layout.prefix, "node_modules", "@seorak", "dashboard");
          mkdirSync(dashboard, { recursive: true });
          writeFileSync(join(dashboard, "package.json"), "{}\n");
          if (killed) throw new Error("killed");
          return { status: 0 };
        },
      });
    expect(() => stage(true)).toThrow("killed");
    expect(() => stage(true)).toThrow("killed");
    const staged = stage(false);
    expect(staged.installed).toBe(true);
    expect(stage(false)).toEqual({ ...staged, installed: false });
    expect(durableBinDir(state, { packageRoot, binDir: join(packageRoot, "dist") })).toBe(staged.binDir);
    expect(folders).toEqual(["1.2.3", "1.2.3_2", "1.2.3_3"]);
  });

  // Collapsing every cause into "check that npm can reach the registry" told an
  // offline user, a user behind a proxy, a user without write permission, and a
  // user whose npm is missing the same wrong thing. npm's own words are the fix.
  it("surfaces npm's own failure output instead of guessing at the cause", () => {
    const root = temporaryRoot();
    const packageRoot = join(root, "_npx", "9f2", "node_modules", "seorak");
    const binDir = join(packageRoot, "dist");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(packageRoot, "package.json"),
      '{"name":"seorak","version":"1.2.3"}\n',
    );

    expect(() =>
      ensureCollectorRuntime(join(root, "state"), {
        packageRoot,
        binDir,
        runInstall: () => ({
          status: 1,
          stderr: "npm error code E404\nnpm error 404 Not Found - GET .../@seorak%2fcollector",
        }),
      }),
    ).toThrow(/E404[\s\S]*404 Not Found/);
  });

  it("says so plainly when npm itself cannot be started", () => {
    const root = temporaryRoot();
    const packageRoot = join(root, "_npx", "9f2", "node_modules", "seorak");
    const binDir = join(packageRoot, "dist");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(packageRoot, "package.json"),
      '{"name":"seorak","version":"1.2.3"}\n',
    );

    expect(() =>
      ensureCollectorRuntime(join(root, "state"), {
        packageRoot,
        binDir,
        runInstall: () => ({ status: null }),
      }),
    ).toThrow(/npm could not be started/);
  });

  it("never reports a failure as success — existing capture is left alone", () => {
    const root = temporaryRoot();
    const packageRoot = join(root, "_npx", "9f2", "node_modules", "seorak");
    const binDir = join(packageRoot, "dist");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(packageRoot, "package.json"),
      '{"name":"seorak","version":"1.2.3"}\n',
    );

    const state = join(root, "state");
    // npm claims success but stages nothing: the readiness re-check has to catch
    // it, or setup would bind hooks to a directory with no hook scripts in it.
    expect(() =>
      ensureCollectorRuntime(state, {
        packageRoot,
        binDir,
        runInstall: () => ({ status: 0 }),
      }),
    ).toThrow(/could not make Seorak available/);
  });
});
