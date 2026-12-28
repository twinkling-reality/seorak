/**
 * Pure type contracts for resource tool adapters and discovery.
 * Kept separate from `./index.ts` so individual adapters never cycle back
 * into the discovery barrel.
 */
import type { ResourceKind, ResourceTool } from "@seorak/types";
import type { CatalogPlatform } from "../catalog.ts";
import type { WorktreeEntry } from "../git.ts";
import type { PrivacyGuard } from "../privacy.ts";

export interface RegisteredRepo {
  repoId: string;
  repoLabel: string;
  /** Absolute toplevel of the main checkout. Local only. */
  toplevel: string;
}

export interface MachineRoot {
  pattern: string;
  kind: Extract<ResourceKind, "cache" | "agent_data">;
  platforms: readonly CatalogPlatform[];
  /** Skip folders a registered project claims (found by discoverRepo instead). */
  unclaimedOnly?: boolean;
}

export interface ProjectData {
  /** The folder holding one subfolder per project, as a root pattern. */
  parent: string;
  label: string;
  /** Whether the subfolder `name` belongs to the project at `toplevel`. */
  claims(toplevel: string, name: string): { claimed: boolean; detail: string | null };
}

export interface ToolFinder {
  tool: ResourceTool;
  /** Folders under which this tool creates worktrees (`<repo>` is the checkout). */
  worktreeBases?: readonly string[];
  /** Per-project folders the tool's own files name. */
  projectData?: ProjectData;
  /** Machine folders the tool fills. */
  machineRoots?: readonly MachineRoot[];
  /** Command descriptors of the owning app, for `app_not_running`. */
  appProcesses?: readonly string[];
}

export interface DiscoveryGit {
  listWorktrees(toplevel: string): Promise<WorktreeEntry[] | null>;
  ignoredDirectories(worktree: string): Promise<string[] | null>;
  /** Whether git is too old for any of these reads. */
  refusesAttrSource?(toplevel: string): Promise<boolean>;
}

export interface DiscoveryContext {
  platform: CatalogPlatform;
  home: string;
  tempDir: string | null;
  cacheDir: string | null;
  xDir: string | null;
  /** Only temp entries this user owns are read; null skips the check. */
  uid: number | null;
  repos: readonly RegisteredRepo[];
  /** Temp patterns leak findings learned (decision 10), beside the seed list. */
  learnedTempPatterns?: readonly string[];
  /**
   * A folder never listed, returned, or handed to git: the one privacy guard's
   * answer (../privacy.ts, through the platform adapter's isPrivacyProtected),
   * which also catches a symlink or another spelling that leads into one.
   */
  isProtected: PrivacyGuard["isProtected"];
  git: DiscoveryGit;
}
