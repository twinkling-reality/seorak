/**
 * Every hook event builder under one name: a re-export facade over `./hook-events/`,
 * for the passive adapters and the tests. A hook executable imports the module that
 * builds its own event instead, because each one is a new process that would
 * otherwise load all of them.
 */
export { parseAnyHookInput } from "./adapters/detect.ts";
export { readRawHookInput } from "./hook-events/input.ts";
export {
  toSessionDelta,
  toSessionEnd,
  toSessionIntegrity,
} from "./hook-events/session-end.ts";
export {
  recordSessionStartGit,
  registerSessionStartRepo,
  toRepoToolchain,
  toSessionStart,
} from "./hook-events/session-start.ts";
export {
  toSessionCompact,
  toSessionNotification,
  toSessionPrompt,
  toSessionTokens,
  toSessionTurn,
} from "./hook-events/simple.ts";
export { classifyUndo, toToolCall } from "./hook-events/tool-call.ts";
