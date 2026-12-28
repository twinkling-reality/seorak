/**
 * Tool adapters for package managers and build tools (ADR 011 decision 5):
 * which ignored folder inside a checkout is dependencies or build output, and
 * which tool made it, judged by name and by the lockfile or manifest beside
 * it. Plus the machine caches these tools fill that no catalog rule covers
 * yet (shown and sized, never offered as safe).
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ResourceTool } from "@seorak/types";
import type { ToolFinder } from "./types.ts";

export interface RepoOutput {
  kind: "dependencies" | "build_output";
  tool: ResourceTool;
}

/** Lockfiles that name the Node package manager, strongest first. */
const NODE_LOCKFILES: ReadonlyArray<readonly [string, ResourceTool]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
];

/** Build output folder names no catalog rule covers, with the tool when the name says it. */
const BUILD_NAMES: ReadonlyMap<string, ResourceTool> = new Map<string, ResourceTool>([
  ["dist", "unknown"],
  ["build", "unknown"],
  ["out", "unknown"],
  ["coverage", "unknown"],
  ["test-results", "playwright"],
  ["playwright-report", "playwright"],
  [".turbo", "turbo"],
  [".parcel-cache", "parcel"],
  [".svelte-kit", "sveltekit"],
  [".nuxt", "nuxt"],
  [".output", "unknown"],
  [".angular", "angular"],
  [".pytest_cache", "pytest"],
  [".ruff_cache", "ruff"],
  [".mypy_cache", "mypy"],
  [".tox", "tox"],
  ["DerivedData", "xcode"],
]);

/**
 * The nearest folder from `dir` up to `stop` (inclusive) that holds one of
 * the files, and which. Only file existence is checked.
 */
function nearest(dir: string, stop: string, files: ReadonlyArray<readonly [string, ResourceTool]>): ResourceTool | null {
  let current = dir;
  for (;;) {
    for (const [file, tool] of files) if (existsSync(join(current, file))) return tool;
    if (current === stop || current.length <= stop.length) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * What an ignored folder inside a checkout is, from its name and what sits
 * beside it; null when it is no known kind (an ignored `data/` may be the
 * developer's own and is never a candidate).
 */
export function classifyRepoOutput(checkout: string, relative: string): RepoOutput | null {
  const path = join(checkout, relative);
  const name = relative.slice(relative.lastIndexOf("/") + 1);
  const parent = dirname(path);
  if (name === "node_modules") {
    return { kind: "dependencies", tool: nearest(parent, checkout, NODE_LOCKFILES) ?? "npm" };
  }
  if (name === ".pnpm-store") return { kind: "dependencies", tool: "pnpm" };
  if (name === ".venv" || name === "venv") {
    if (existsSync(join(parent, "uv.lock"))) return { kind: "dependencies", tool: "uv" };
    if (existsSync(join(parent, "poetry.lock"))) return { kind: "dependencies", tool: "poetry" };
    return { kind: "dependencies", tool: "pip" };
  }
  if (name === "target") {
    if (existsSync(join(parent, "Cargo.toml"))) return { kind: "build_output", tool: "cargo" };
    if (existsSync(join(parent, "pom.xml"))) return { kind: "build_output", tool: "maven" };
    return { kind: "build_output", tool: "unknown" };
  }
  if (name === ".build") {
    return { kind: "build_output", tool: existsSync(join(parent, "Package.swift")) ? "swiftpm" : "unknown" };
  }
  if (name === ".next") return { kind: "build_output", tool: "nextjs" };
  if (name === "Pods" && relative.endsWith("ios/Pods")) return { kind: "build_output", tool: "cocoapods" };
  const tool = BUILD_NAMES.get(name);
  return tool === undefined ? null : { kind: "build_output", tool };
}

export const PLAYWRIGHT: ToolFinder = {
  tool: "playwright",
  machineRoots: [
    { pattern: "~/Library/Caches/ms-playwright", kind: "cache", platforms: ["darwin"] },
    { pattern: "~/.cache/ms-playwright", kind: "cache", platforms: ["linux"] },
  ],
};

export const XCODE: ToolFinder = {
  tool: "xcode",
  machineRoots: [{ pattern: "~/Library/Developer/Xcode/DerivedData", kind: "cache", platforms: ["darwin"] }],
  appProcesses: ["xcode"],
};

export const NPM: ToolFinder = {
  tool: "npm",
  machineRoots: [{ pattern: "~/.npm/_cacache", kind: "cache", platforms: ["darwin", "linux"] }],
};

/** pnpm, uv and cargo caches are covered by catalog rule S6. */
export const PNPM: ToolFinder = { tool: "pnpm" };
export const UV: ToolFinder = { tool: "uv" };
export const CARGO: ToolFinder = { tool: "cargo" };

export const PACKAGE_ADAPTERS: readonly ToolFinder[] = [PNPM, NPM, CARGO, UV, XCODE, PLAYWRIGHT];
