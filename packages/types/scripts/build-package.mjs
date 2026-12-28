import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

import { writeBuildStamp } from "./build-stamp.mjs";

const DEFAULT_PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const STAGING_PREFIX = ".dist-staging-";
export const BACKUP_PREFIX = ".dist-backup-";

export const ENTRIES = [
  "index",
  "mobile",
  "api",
  "event-protocol",
  "events",
  "event-validation",
  // Declared in package.json `exports`. An entry missing here builds no file,
  // so the subpath resolves to nothing in the published artifact.
  "entitlements",
  "compact-sync",
  "data-plane",
  "push",
  "session",
  "intervention",
  "summary",
  "projections",
  "widgets",
];

async function defaultRunEsbuild({ packageRoot, entries, outdir }) {
  await build({
    absWorkingDir: packageRoot,
    entryPoints: Object.fromEntries(
      entries.map((entry) => [entry, `src/${entry}.ts`]),
    ),
    outdir,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    packages: "external",
    sourcemap: false,
  });
}

function defaultRunTsc({ packageRoot, outdir, stdio }) {
  execFileSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--project",
      join(packageRoot, "tsconfig.publish.json"),
      "--outDir",
      outdir,
    ],
    { cwd: packageRoot, stdio },
  );
}

/**
 * Build `@seorak/types` completely inside a unique sibling staging folder on
 * the same filesystem (esbuild + tsc declarations + `.d.ts` specifier rewrite
 * + `.build-stamp.json`), then swap it into `dist/` so a failed build never
 * removes or corrupts the live `dist/` and leaves zero staging folders behind.
 */
export async function buildTypesPackage(options = {}) {
  const packageRoot = options.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const entries = options.entries ?? ENTRIES;
  const runEsbuild = options.runEsbuild ?? defaultRunEsbuild;
  const runTsc = options.runTsc ?? defaultRunTsc;
  const tscStdio = options.tscStdio ?? "inherit";
  const renameDir = options.renameSync ?? renameSync;
  const writeStamp = options.writeStamp ?? writeBuildStamp;

  const outdir = join(packageRoot, "dist");
  const stagingDir = mkdtempSync(join(packageRoot, STAGING_PREFIX));
  if (process.platform !== "win32") {
    chmodSync(stagingDir, 0o755);
  }
  const backupDir = join(
    packageRoot,
    `${BACKUP_PREFIX}${process.pid}-${randomUUID()}`,
  );

  let movedExisting = false;
  let swapped = false;
  try {
    await runEsbuild({ packageRoot, entries, outdir: stagingDir });
    runTsc({ packageRoot, outdir: stagingDir, stdio: tscStdio });

    for (const entry of readdirSync(stagingDir, { recursive: true })) {
      if (typeof entry !== "string" || !entry.endsWith(".d.ts")) continue;
      const path = join(stagingDir, entry);
      const declaration = readFileSync(path, "utf8");
      const rewritten = declaration.replace(
        /(["'])(\.\.?\/[^"']+)\.ts\1/g,
        (_match, quote, specifier) => `${quote}${specifier}.js${quote}`,
      );
      if (rewritten !== declaration) writeFileSync(path, rewritten, "utf8");
    }

    // Written inside staging BEFORE swap so `dist/` is never live without a
    // matching `.build-stamp.json`. `types-dist:check` compares `src/` against
    // this stamp; `build-stamp.mjs` says why it is a content hash, not mtime.
    const stamp = writeStamp(packageRoot, stagingDir);

    // Move any existing `dist/` aside first (POSIX rename cannot replace a
    // non-empty directory in place).
    try {
      renameDir(outdir, backupDir);
      movedExisting = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }

    try {
      renameDir(stagingDir, outdir);
      swapped = true;
    } catch (error) {
      if (movedExisting) {
        try {
          renameDir(backupDir, outdir);
          movedExisting = false;
        } catch {
          // Rollback also failed; preserve backupDir and rethrow original error.
        }
      }
      throw error;
    }

    return { outdir, stamp };
  } finally {
    if (!swapped) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
    if (swapped && movedExisting) {
      rmSync(backupDir, { recursive: true, force: true });
    }
  }
}

function isMain() {
  return (
    process.argv[1] !== undefined &&
    pathToFileURL(resolve(process.argv[1])).href === import.meta.url
  );
}

if (isMain()) {
  await buildTypesPackage();
}
