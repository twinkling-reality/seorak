/**
 * Tool adapters and discovery (ADR 011 decisions 2 and 5). Adapters are data:
 * the roots each tool fills, the kinds it makes, and the evidence a folder
 * name carries. Discovery turns them into candidates by reading directory
 * listings, file existence, and git's own worktree and ignored lists. It never
 * opens a file, never follows a symlink, never lists a privacy-protected
 * folder or one a symlink or another spelling leads into (the one guard in
 * ../privacy.ts decides), and never walks a tree: measuring is the platform
 * adapter's job.
 *
 * Locations stay local. Every candidate carries a `label` that names it
 * relative to its repository or the home folder, which is what reads show.
 */
import { lstatSync, readdirSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { ResourceKind, ResourceScope, ResourceTool } from "@seorak/types";
import { enabledRules, expandBraces, isGlob, segmentMatcher, type CatalogPlatform } from "../catalog.ts";
import { isWithin } from "../platform/types.ts";
import { AGENT_ADAPTERS, claudeProjectFolderName, geminiProjectFolderName } from "./agents.ts";
import { CHROME } from "./chrome.ts";
import { PACKAGE_ADAPTERS, classifyRepoOutput } from "./packages.ts";
import { TEST_HARNESS, listTemp, tempMembers, tempPatterns, type TempListing, type TempMemberFound } from "./test-harness.ts";
import type {
  DiscoveryContext,
  DiscoveryGit,
  MachineRoot,
  ProjectData,
  RegisteredRepo,
  ToolFinder,
} from "./types.ts";

export { claudeProjectFolderName, geminiProjectFolderName, listTemp, tempMembers, tempPatterns, classifyRepoOutput };
export type {
  DiscoveryContext,
  DiscoveryGit,
  MachineRoot,
  ProjectData,
  RegisteredRepo,
  TempListing,
  TempMemberFound,
  ToolFinder,
};

/** One thing discovery found, before attribution, measurement, or classification. */
export interface Candidate {
  kind: ResourceKind;
  tool: ResourceTool;
  scope: ResourceScope;
  repoId: string | null;
  repoLabel: string | null;
  /** Absolute location. Local only. */
  path: string;
  /** The declared root it came from: a checkout, a tool root, or the temp dir. */
  root: string;
  ruleId: string | null;
  /** The root pattern that matched. */
  pattern: string;
  /** What reads show instead of the location. At most 160 characters. */
  label: string;
}

export const TOOL_ADAPTERS: readonly ToolFinder[] = [...AGENT_ADAPTERS, ...PACKAGE_ADAPTERS, CHROME, TEST_HARNESS];

const LABEL_CHARACTERS = 160;

/** The folder a root token names, or null where the platform has none. */
function tokenBase(token: string, context: DiscoveryContext, toplevel?: string): string | null {
  if (token === "~") return context.home;
  if (token === "$TMP") return context.tempDir;
  if (token === "$CACHE") return context.cacheDir;
  if (token === "$X") return context.xDir;
  if (token === "<repo>") return toplevel ?? null;
  return null;
}

function isRealDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Expand a root pattern (catalog grammar) into the folders and files it names
 * now, sorted. Globs match one directory listing per segment; symlinks are
 * never followed; protected folders are never listed or returned; `**` and
 * `<repo>` patterns expand to nothing here (discoverRepo handles them).
 */
export function expandRoot(pattern: string, context: DiscoveryContext): string[] {
  const out = new Set<string>();
  for (const one of expandBraces(pattern)) {
    const [token, ...segments] = one.split("/");
    if (token === "<repo>" || segments.includes("**")) continue;
    const base = tokenBase(token ?? "", context);
    if (base === null) continue;
    let current = [base];
    for (const segment of segments) {
      const next: string[] = [];
      for (const dir of current) {
        if (context.isProtected(dir) || !isRealDirectory(dir)) continue;
        if (!isGlob(segment)) {
          next.push(join(dir, segment));
          continue;
        }
        let names: string[];
        try {
          names = readdirSync(dir);
        } catch {
          continue;
        }
        const matches = segmentMatcher(segment);
        for (const name of names) if (matches(name)) next.push(join(dir, name));
      }
      current = next;
    }
    for (const path of current) {
      if (context.isProtected(path)) continue;
      try {
        const stat = lstatSync(path);
        if (stat.isDirectory() || stat.isFile()) out.add(path);
      } catch {
        // Not there.
      }
    }
  }
  return [...out].sort();
}

/** `-Users-name-...` in a folder name an agent derived from a path: the user's name stays out of a label. */
function withoutUserNames(text: string): string {
  return text.replace(/-(?:Users|home)-[^-/]+/g, "-~");
}

/** What reads show for a location: relative to its repository, else to home or the token it came from. */
export function labelFor(path: string, context: DiscoveryContext, repo?: RegisteredRepo): string {
  let label: string;
  if (repo !== undefined && isWithin(path, repo.toplevel)) {
    const rel = relative(repo.toplevel, path);
    label = rel === "" ? repo.repoLabel : `${repo.repoLabel}/${rel}`;
  } else if (context.tempDir !== null && isWithin(path, context.tempDir)) {
    label = `$TMP/${relative(context.tempDir, path)}`;
  } else if (context.cacheDir !== null && isWithin(path, context.cacheDir)) {
    label = `$CACHE/${relative(context.cacheDir, path)}`;
  } else if (context.xDir !== null && isWithin(path, context.xDir)) {
    label = `$X/${relative(context.xDir, path)}`;
  } else if (isWithin(path, context.home)) {
    // A placeholder, never `~/`: the store refuses any label that names a home.
    label = `<home>/${relative(context.home, path)}`;
  } else {
    label = repo === undefined ? basename(path) : `${repo.repoLabel} ${basename(path)}`;
  }
  return withoutUserNames(label).slice(0, LABEL_CHARACTERS);
}

function worktreeTool(path: string, toplevel: string, context: DiscoveryContext): ResourceTool {
  for (const adapter of TOOL_ADAPTERS) {
    for (const pattern of adapter.worktreeBases ?? []) {
      const [token, ...rest] = pattern.split("/");
      const base = tokenBase(token ?? "", context, toplevel);
      if (base === null) continue;
      const root = join(base, ...rest);
      if (path !== root && isWithin(path, root)) return adapter.tool;
    }
  }
  return "unknown";
}

function projectDataFolders(
  adapter: ToolFinder,
  repo: RegisteredRepo,
  context: DiscoveryContext,
): Array<{ path: string; parent: string; detail: string | null }> {
  const data = adapter.projectData;
  if (data === undefined) return [];
  const out: Array<{ path: string; parent: string; detail: string | null }> = [];
  for (const parent of expandRoot(data.parent, context)) {
    if (!isRealDirectory(parent)) continue;
    let names: string[];
    try {
      names = readdirSync(parent).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const claim = data.claims(repo.toplevel, name);
      const path = join(parent, name);
      if (claim.claimed && !context.isProtected(path) && isRealDirectory(path)) {
        out.push({ path, parent, detail: claim.detail });
      }
    }
  }
  return out;
}

/**
 * One registered repository: its linked worktrees, the dependencies and build
 * outputs git ignores in each checkout, and the per-project folders agents
 * keep for it. The main checkout is bedrock and never a candidate. Empty for a
 * repository inside a privacy-protected folder (nothing is read); null when
 * git cannot list its worktrees, so the scanner keeps what it had.
 */
export async function discoverRepo(repo: RegisteredRepo, context: DiscoveryContext): Promise<Candidate[] | null> {
  if (context.isProtected(repo.toplevel)) return [];
  const worktrees = await context.git.listWorktrees(repo.toplevel);
  if (worktrees === null) return null;
  const rules = enabledRules(context.platform);
  const repoRules = rules.flatMap((rule) =>
    rule.entries.flatMap((entry) =>
      entry.roots
        .filter((root) => root.startsWith("<repo>/**/"))
        .map((root) => ({ id: rule.id, tool: entry.tool, root, suffix: root.slice("<repo>/**/".length) })),
    ),
  );
  const base = { scope: "project" as const, repoId: repo.repoId, repoLabel: repo.repoLabel };
  const out: Candidate[] = [];
  for (const worktree of worktrees) {
    if (worktree.bare || worktree.prunable) continue;
    if (context.isProtected(worktree.path) || !isRealDirectory(worktree.path)) continue;
    const checkoutLabel = labelFor(worktree.path, context, repo);
    if (!worktree.main) {
      out.push({
        ...base,
        kind: "worktree",
        tool: worktreeTool(worktree.path, repo.toplevel, context),
        path: worktree.path,
        root: repo.toplevel,
        ruleId: null,
        pattern: "<repo>/worktree",
        label: checkoutLabel,
      });
    }
    const ignored = await context.git.ignoredDirectories(worktree.path);
    for (const rel of ignored ?? []) {
      const path = join(worktree.path, rel);
      if (context.isProtected(path)) continue;
      const output = classifyRepoOutput(worktree.path, rel);
      if (output === null) continue;
      const rule = repoRules.find(
        (entry) => entry.tool === output.tool && (rel === entry.suffix || rel.endsWith(`/${entry.suffix}`)),
      );
      out.push({
        ...base,
        kind: output.kind,
        tool: output.tool,
        path,
        root: worktree.path,
        ruleId: rule?.id ?? null,
        pattern: rule?.root ?? `<repo>/**/${basename(rel)}`,
        label: `${checkoutLabel}/${rel}`.slice(0, LABEL_CHARACTERS),
      });
    }
  }
  for (const adapter of TOOL_ADAPTERS) {
    for (const folder of projectDataFolders(adapter, repo, context)) {
      out.push({
        ...base,
        kind: "agent_data",
        tool: adapter.tool,
        path: folder.path,
        root: folder.parent,
        ruleId: null,
        pattern: `${adapter.projectData!.parent}/*`,
        label: `${repo.repoLabel}: ${adapter.projectData!.label}${folder.detail === null ? "" : `, ${folder.detail}`}`.slice(
          0,
          LABEL_CHARACTERS,
        ),
      });
    }
  }
  return out;
}

/**
 * Machine-scope candidates: every enabled catalog rule's roots (outside the
 * temp dir and repositories), then each tool's own machine roots. A folder a
 * registered project claims is left to discoverRepo. Nothing is found twice;
 * a catalog rule wins over a plain tool root.
 */
export function discoverMachine(context: DiscoveryContext): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const add = (candidate: Omit<Candidate, "scope" | "repoId" | "repoLabel" | "label">) => {
    if (seen.has(candidate.path)) return;
    seen.add(candidate.path);
    out.push({ ...candidate, scope: "machine", repoId: null, repoLabel: null, label: labelFor(candidate.path, context) });
  };
  for (const rule of enabledRules(context.platform)) {
    for (const entry of rule.entries) {
      for (const root of entry.roots) {
        if (root.startsWith("<repo>") || root.startsWith("$TMP")) continue;
        for (const path of expandRoot(root, context)) {
          add({ kind: rule.kind, tool: entry.tool, path, root: path, ruleId: rule.id, pattern: root });
        }
      }
    }
  }
  for (const adapter of TOOL_ADAPTERS) {
    for (const machineRoot of adapter.machineRoots ?? []) {
      if (!machineRoot.platforms.includes(context.platform)) continue;
      for (const path of expandRoot(machineRoot.pattern, context)) {
        if (
          machineRoot.unclaimedOnly === true &&
          adapter.projectData !== undefined &&
          context.repos.some((repo) => adapter.projectData!.claims(repo.toplevel, basename(path)).claimed)
        ) {
          continue;
        }
        add({ kind: machineRoot.kind, tool: adapter.tool, path, root: path, ruleId: null, pattern: machineRoot.pattern });
      }
    }
  }
  return out;
}
