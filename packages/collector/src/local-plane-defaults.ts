/**
 * Default loopback bind settings for the local data plane server.
 * Kept in a zero-dependency leaf module so CLI, status, and MCP setup
 * can reference the default port without importing `local-plane.ts`.
 */
export const DEFAULT_LOCAL_PLANE_PORT = 4317;

/** Event rows one routable replay read may scan before refusal. */
export const SESSION_REPLAY_MAX_ROWS = 10_000;
