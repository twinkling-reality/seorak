/**
 * adapters/detect.ts — multi-agent hook stdin dispatcher.
 *
 * Auto-detects whether an incoming hook stdin JSON object came from:
 *   1. Cursor 1.7+ (`~/.cursor/hooks.json`)
 *   2. Gemini CLI (`~/.gemini/settings.json`)
 *   3. Claude Code (`~/.claude/settings.json` — default, 100% backward-compatible)
 */
import { parseClaudeCodeHook } from "./claude-code.ts";
import { isCursorHookPayload, parseCursorHook } from "./cursor.ts";
import { isGeminiCliHookPayload, parseGeminiCliHook } from "./gemini-cli.ts";
import type { CanonicalInput, CanonicalPhase } from "./types.ts";

export function parseAnyHookInput(
  raw: unknown,
  fallbackPhase?: CanonicalPhase,
): CanonicalInput | undefined {
  if (isCursorHookPayload(raw)) {
    return parseCursorHook(raw, fallbackPhase);
  }
  if (isGeminiCliHookPayload(raw)) {
    return parseGeminiCliHook(raw, fallbackPhase);
  }
  return parseClaudeCodeHook(raw);
}
