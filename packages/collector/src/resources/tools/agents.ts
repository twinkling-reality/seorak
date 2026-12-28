/**
 * Tool adapters for the coding agents (ADR 011 decision 5): where each keeps
 * its worktrees, the per-project folders its own files name (`recorded`
 * evidence, decision 3), and the machine folders it fills. Data plus the two
 * folder-naming schemes the agents use; nothing here opens a file.
 */
import { createHash } from "node:crypto";
import { CURSOR_PROCESSES } from "../catalog.ts";
import type { ToolFinder } from "./types.ts";

/** The folder name Claude Code gives a project under `~/.claude/projects`. */
export function claudeProjectFolderName(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, "-");
}

/** The folder name Gemini CLI gives a project under `~/.gemini/tmp`. */
export function geminiProjectFolderName(path: string): string {
  return createHash("sha256").update(path).digest("hex");
}

export const CLAUDE_CODE: ToolFinder = {
  tool: "claude-code",
  worktreeBases: ["<repo>/.claude/worktrees"],
  projectData: {
    parent: "~/.claude/projects",
    label: "claude-code transcripts",
    // A worktree's transcripts outlive the worktree, so they still belong to the project.
    claims: (toplevel, name) => {
      const own = claudeProjectFolderName(toplevel);
      if (name === own) return { claimed: true, detail: null };
      const prefix = `${own}--claude-worktrees-`;
      if (name.startsWith(prefix)) return { claimed: true, detail: `worktree ${name.slice(prefix.length)}` };
      return { claimed: false, detail: null };
    },
  },
  machineRoots: [{ pattern: "~/.claude/projects/*", kind: "agent_data", platforms: ["darwin", "linux"], unclaimedOnly: true }],
};

export const CODEX: ToolFinder = {
  tool: "codex",
  worktreeBases: ["~/.codex/worktrees"],
  machineRoots: [
    { pattern: "~/.codex/sessions", kind: "agent_data", platforms: ["darwin", "linux"] },
    { pattern: "~/.codex/archived_sessions", kind: "agent_data", platforms: ["darwin", "linux"] },
  ],
  appProcesses: ["codex"],
};

export const CURSOR: ToolFinder = {
  tool: "cursor",
  worktreeBases: ["~/.cursor/worktrees"],
  machineRoots: [{ pattern: "~/.cursor/projects/*", kind: "agent_data", platforms: ["darwin", "linux"] }],
  // The catalog's own list: the app_not_running checks and this adapter name the same processes.
  appProcesses: CURSOR_PROCESSES,
};

export const ANTIGRAVITY: ToolFinder = {
  tool: "antigravity",
  worktreeBases: ["~/.gemini/antigravity/worktrees"],
  machineRoots: [
    { pattern: "~/.gemini/antigravity/brain/*", kind: "agent_data", platforms: ["darwin", "linux"] },
    { pattern: "~/.gemini/antigravity/conversations", kind: "agent_data", platforms: ["darwin", "linux"] },
  ],
  appProcesses: ["antigravity"],
};

export const GEMINI_CLI: ToolFinder = {
  tool: "gemini-cli",
  projectData: {
    parent: "~/.gemini/tmp",
    label: "gemini-cli project data",
    claims: (toplevel, name) => ({ claimed: name === geminiProjectFolderName(toplevel), detail: null }),
  },
  machineRoots: [{ pattern: "~/.gemini/tmp/*", kind: "agent_data", platforms: ["darwin", "linux"], unclaimedOnly: true }],
};

export const OPENCODE: ToolFinder = {
  tool: "opencode",
  machineRoots: [{ pattern: "~/.local/share/opencode/storage", kind: "agent_data", platforms: ["darwin", "linux"] }],
};

export const AGENT_ADAPTERS: readonly ToolFinder[] = [CLAUDE_CODE, CODEX, CURSOR, ANTIGRAVITY, GEMINI_CLI, OPENCODE];
