import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { COLLECTOR_PACKAGE } from "./package-name.ts";

function isCollectorRoot(candidate: string): boolean {
  const manifestPath = join(candidate, "package.json");
  if (!existsSync(manifestPath)) return false;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      name?: unknown;
    };
    return manifest.name === COLLECTOR_PACKAGE;
  } catch {
    return false;
  }
}

/** Locate the package root from either a source module or a bundled dist chunk. */
export function collectorPackageRoot(moduleUrl: string = import.meta.url): string {
  let candidate = dirname(fileURLToPath(moduleUrl));
  for (;;) {
    if (isCollectorRoot(candidate)) return candidate;
    const parent = dirname(candidate);
    if (parent === candidate) {
      throw new Error(`cannot locate the ${COLLECTOR_PACKAGE} package root`);
    }
    candidate = parent;
  }
}

/**
 * Source checkouts execute wrappers from bin/. Published bundles execute every
 * long-lived entry from dist/. The module URL, not the presence of a stale build,
 * decides which layout owns hook and daemon paths.
 */
export function collectorExecutableDirectory(
  moduleUrl: string = import.meta.url,
): string {
  const packageRoot = collectorPackageRoot(moduleUrl);
  const modulePath = relative(packageRoot, fileURLToPath(moduleUrl));
  const bundled =
    modulePath === "dist" || modulePath.startsWith(`dist${sep}`);
  return join(packageRoot, bundled ? "dist" : "bin");
}

/**
 * The running collector version from either source or bundled package layout.
 * Returns "0.0.0" when package.json cannot be read.
 */
export function collectorVersion(moduleUrl: string = import.meta.url): string {
  try {
    const root = collectorPackageRoot(moduleUrl);
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
