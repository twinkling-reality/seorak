import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, sep } from "node:path";
import {
  collectorExecutableDirectory,
  collectorPackageRoot,
} from "./package-layout.ts";
import { COLLECTOR_PACKAGE } from "./package-name.ts";

const REQUIRED_RUNTIME_FILES = [
  "seorak.mjs",
  "daemon.mjs",
  "hook-session-start.mjs",
  "hook-tool-use.mjs",
  "hook-session-end.mjs",
  "hook-notification.mjs",
  "hook-user-prompt.mjs",
  "hook-turn-end.mjs",
] as const;

export interface CollectorRuntimeLayout {
  version: string;
  prefix: string;
  packageRoot: string;
  binDir: string;
}

/**
 * Where the running collector lives, which is what decides whether setup may
 * bind hooks and the LaunchAgent straight to it.
 *
 *   source   : a checkout's bin/. Durable, and never asks the registry for
 *               work that may not be published yet.
 *   durable  : a global install, a repo's own dist/, or a runtime this command
 *               already staged. Safe to bind to directly.
 *   ephemeral: the cache of npx, `pnpm dlx` or bunx. Nothing here survives a cache
 *               clean, so a runtime must be staged before anything points at it.
 */
export type CollectorRuntimeOrigin = "source" | "durable" | "ephemeral";

export interface CollectorRuntimeResult extends CollectorRuntimeLayout {
  installed: boolean;
  origin: CollectorRuntimeOrigin;
}

export interface CollectorRuntimeInstallOptions {
  packageRoot?: string;
  binDir?: string;
  env?: NodeJS.ProcessEnv;
  runInstall?: (
    executable: string,
    args: readonly string[],
  ) => { status: number | null; stdout?: string; stderr?: string };
}

/**
 * `pnpm dlx` runs out of `<cache>/dlx/<hash>/<time>-<pid>/`, pnpm 8 out of
 * `<store>/tmp/dlx-<pid>/`, and bunx out of `.bunx-<uid>/` in its cache, once
 * `bunx-<uid>-<package>/` in the temp dir. pnpm 11 links the package into its
 * store, where a global install can live as well, so there the folder that it
 * puts first on PATH decides.
 */
const ONE_RUN_FOLDER = new RegExp(
  [
    String.raw`[\\/]dlx[\\/][^\\/]+[\\/][0-9a-z]+-[0-9a-z]+[\\/]node_modules[\\/]`,
    String.raw`[\\/]dlx-\d+[\\/]node_modules[\\/]`,
    String.raw`[\\/]\.?bunx-\d+[^\\/]*[\\/]`,
  ].join("|"),
);
const PNPM_STORE_LINKS = /[\\/]v\d+[\\/]links[\\/]/;

/**
 * npm runs `npx <pkg>` out of `<cache>/_npx/<hash>/`, which goes with
 * `npm cache npx rm` and with anything that empties the cache folder. The
 * `_npx` path segment is the stable marker across npm 7–11; the configured cache
 * dir is checked too, for a relocated cache.
 *
 * Deliberately NOT "anything under /tmp": a CI job or a throwaway clone that
 * checks out into a temp directory and runs its own build is durable enough for
 * the length of that job, and calling it ephemeral would send it to the registry
 * for a version it built locally and may never have published.
 */
export function isEphemeralRuntimePath(
  packageRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (packageRoot.split(sep).includes("_npx")) return true;
  if (ONE_RUN_FOLDER.test(packageRoot)) return true;
  if (PNPM_STORE_LINKS.test(packageRoot)) {
    return ONE_RUN_FOLDER.test((env.PATH ?? "").split(delimiter)[0] ?? "");
  }
  const cache = env.npm_config_cache;
  return Boolean(
    cache && packageRoot.startsWith(cache.endsWith(sep) ? cache : cache + sep),
  );
}

/**
 * Classify by LOCATION, never by which command name the user typed. Deciding
 * this from the subcommand meant `setup` staged a second copy for someone who
 * already had a durable global install — moving the LaunchAgent to the staged
 * copy while the hooks stayed on the global one — and `init`, the compatibility
 * alias, wrote hooks and the LaunchAgent into the disposable npx cache, which is
 * the exact failure the staged runtime exists to prevent.
 */
export function collectorRuntimeOrigin(
  packageRoot: string,
  binDir: string,
  env: NodeJS.ProcessEnv = process.env,
): CollectorRuntimeOrigin {
  if (basename(binDir) === "bin") return "source";
  return isEphemeralRuntimePath(packageRoot, env) ? "ephemeral" : "durable";
}

function packageVersion(packageRoot: string): string {
  const manifest = JSON.parse(
    readFileSync(join(packageRoot, "package.json"), "utf8"),
  ) as { name?: unknown; version?: unknown };
  if (
    manifest.name !== COLLECTOR_PACKAGE ||
    typeof manifest.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)
  ) {
    throw new Error("the collector package does not declare a usable version");
  }
  return manifest.version;
}

/**
 * Written into the prefix when npm is done. npm unpacks all packages at once, so a
 * killed one can leave every entry point beside a package that is half there, which
 * it takes for installed the next time. The next copy gets a folder of its own.
 */
const COMPLETE = "complete";

export function collectorRuntimeLayout(
  stateDir: string,
  version: string,
): CollectorRuntimeLayout {
  const first = join(stateDir, "runtime", version);
  let prefix = first;
  for (let copy = 2; isHalfWritten(prefix); copy++) prefix = `${first}_${copy}`;
  const packageRoot = join(prefix, "node_modules", COLLECTOR_PACKAGE);
  return {
    version,
    prefix,
    packageRoot,
    binDir: join(packageRoot, "dist"),
  };
}

const isHalfWritten = (prefix: string): boolean =>
  existsSync(join(prefix, "node_modules")) && !existsSync(join(prefix, COMPLETE));

export function collectorRuntimeReady(layout: CollectorRuntimeLayout): boolean {
  return existsSync(join(layout.prefix, COMPLETE)) && holdsRuntime(layout);
}

function holdsRuntime(layout: CollectorRuntimeLayout): boolean {
  try {
    if (packageVersion(layout.packageRoot) !== layout.version) return false;
    if (!existsSync(join(layout.prefix, "node_modules", "@seorak", "dashboard", "package.json"))) {
      return false;
    }
    return REQUIRED_RUNTIME_FILES.every((file) => existsSync(join(layout.binDir, file)));
  } catch {
    return false;
  }
}

/**
 * Keep the long-lived daemon and hook paths off anything disposable.
 *
 * Only an EPHEMERAL origin needs a staged copy, and an ephemeral origin is by
 * definition a version npm just resolved from the registry — so the pinned
 * `seorak@<version>` install below always names a version that
 * exists. A durable origin binds in place, which is also why a locally built
 * `dist/` in a checkout no longer tries to fetch its own unpublished version.
 */
export function ensureCollectorRuntime(
  stateDir: string,
  options: CollectorRuntimeInstallOptions = {},
): CollectorRuntimeResult {
  const currentRoot = options.packageRoot ?? collectorPackageRoot();
  const currentBin = options.binDir ?? collectorExecutableDirectory();
  const env = options.env ?? process.env;
  const version = packageVersion(currentRoot);
  const origin = collectorRuntimeOrigin(currentRoot, currentBin, env);

  if (origin !== "ephemeral") {
    return {
      version,
      prefix: currentRoot,
      packageRoot: currentRoot,
      binDir: currentBin,
      installed: false,
      origin,
    };
  }

  const layout = collectorRuntimeLayout(stateDir, version);
  if (collectorRuntimeReady(layout)) {
    return { ...layout, installed: false, origin };
  }

  mkdirSync(layout.prefix, { recursive: true });
  // pnpm and bun set this too, to themselves, and neither takes the arguments below.
  const npmCli = /[\\/]npm-cli\.js$/.test(env.npm_execpath ?? "") ? env.npm_execpath : undefined;
  const executable = npmCli ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";
  const args = [
    ...(npmCli ? [npmCli] : []),
    "install",
    "--prefix",
    layout.prefix,
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--omit=dev",
    "--no-package-lock",
    "--no-save",
    `${COLLECTOR_PACKAGE}@${version}`,
  ];
  const install = options.runInstall
    ? options.runInstall(executable, args)
    : spawnSync(executable, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
  if (install.status !== 0 || !holdsRuntime(layout)) {
    throw new Error(
      `could not make Seorak available for background capture; existing capture was not changed.\n${installFailureDetail(install)}`,
    );
  }
  writeFileSync(join(layout.prefix, COMPLETE), "");
  return { ...layout, installed: true, origin };
}

/**
 * The folder whose hook scripts a settings file may name: this build's own, or
 * its staged copy when this build runs out of such a cache. It never stages one,
 * because the daemon asks too and an npm install would hold it up.
 */
export function durableBinDir(
  stateDir: string,
  options: Pick<CollectorRuntimeInstallOptions, "packageRoot" | "binDir" | "env"> = {},
): string {
  const currentRoot = options.packageRoot ?? collectorPackageRoot();
  const currentBin = options.binDir ?? collectorExecutableDirectory();
  if (collectorRuntimeOrigin(currentRoot, currentBin, options.env) !== "ephemeral") return currentBin;
  const layout = collectorRuntimeLayout(stateDir, packageVersion(currentRoot));
  if (collectorRuntimeReady(layout)) return layout.binDir;
  throw new Error(
    `hooks cannot be bound to a temporary copy of Seorak. Run \`npx ${COLLECTOR_PACKAGE} setup\` first.`,
  );
}

/**
 * npm's own words, not a guess about them. Collapsing every cause into "check
 * that npm can reach the registry" told an offline user, a user behind a proxy,
 * a user without write permission, and a user whose npm is missing the same
 * wrong thing.
 */
function installFailureDetail(install: {
  status: number | null;
  stdout?: string;
  stderr?: string;
}): string {
  if (install.status === null) {
    return "  npm could not be started. Check that npm is installed and on PATH.";
  }
  const output = `${install.stderr ?? ""}\n${install.stdout ?? ""}`;
  const lines = output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return `  npm exited ${install.status} without output. Re-run setup to see it.`;
  }
  return lines
    .slice(-8)
    .map((line) => `  ${line}`)
    .join("\n");
}
